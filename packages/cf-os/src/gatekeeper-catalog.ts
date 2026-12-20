// The optional Gatekeepers a deployment can add: the submodule's, read the way upstream's release
// tooling reads them (cloudflare-os/scripts/release/manifest-lib.ts), so `cf-os init` offers what
// the hosted deploy service offers, and this repository's own `packages/gatekeeper-*` Workers, read
// by the same rules. Beside cf-client.ts rather than in core/ because it reads the disk: the pure
// half is core/gatekeepers.ts.
//
// Every filter fails closed. A package upstream's own rules reject, or one needing something this
// deploy does not provide, is listed in `excluded` with the reason, never offered: an offered
// Gatekeeper has to deploy from nothing but a Worker name, vars and its secrets.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import type { ProdWranglerConfig } from "./core/deployment-config.ts";
import { PDF_RENDERER_SERVICE, type CatalogGatekeeper, type ExcludedGatekeeper, type GatekeeperCatalog } from "./core/gatekeepers.ts";
import { BUILT_IN_GATEKEEPER_SLUGS } from "./core/naming.ts";

/** Why a package's own config rules it out, or undefined when nothing does. */
function unsupported(config: ProdWranglerConfig): string | undefined {
  // Wrangler would provision each of these empty on the first deploy, or, for a service binding,
  // needs a Worker this deploy knows nothing about. The hosted service resolves them from instance
  // state; deployment.jsonc has no place for them.
  if (config.kv_namespaces?.length) return "it declares KV namespaces, which the starter would provision empty";
  if (config.r2_buckets?.length) return "it declares R2 buckets, which the starter would provision empty";
  // Upstream's PDF renderer is the exception: the deploy deploys it too (`deploysPdfRenderer`).
  if (config.services?.some((service) => service.service !== PDF_RENDERER_SERVICE)) {
    return "it declares service bindings to other Workers";
  }
  // An Artifacts binding is let through: `gatekeepers.<slug>.artifacts.namespace` names the
  // namespace it is bound to. One per Gatekeeper, since there is one namespace to name.
  if ((config.artifacts?.length ?? 0) > 1) return "it declares more than one Artifacts binding";
  return undefined;
}

type ManifestLib = typeof import("@gadgets/scripts/release/manifest-lib");

/**
 * The catalog for the project at `root`. Upstream's module is imported dynamically: it resolves
 * through the submodule's own install, and without one the catalog is `unavailable` rather than the
 * command crashing. A deployment that selects no optional Gatekeeper never needs it.
 *
 * This repository's own Gatekeepers come after the submodule's, and one whose slug the submodule
 * already offers is excluded rather than offered in its place: a slug names the binding, the route
 * and the Workshop's vendor id, so a pin move must never silently swap which code answers to it.
 */
export async function loadCatalog(root: string): Promise<GatekeeperCatalog> {
  let lib: ManifestLib;
  try {
    lib = await import("@gadgets/scripts/release/manifest-lib");
  } catch (error) {
    return { offered: [], excluded: [], unavailable: `upstream's release tooling did not load: ${(error as Error).message}` };
  }
  const offered: CatalogGatekeeper[] = [];
  const excluded: ExcludedGatekeeper[] = [];
  // A project with no packages directory of its own has none of its own to offer.
  for (const [dir, own] of [["cloudflare-os/packages", false], ["packages", true]] as const) {
    if (own && !existsSync(join(root, dir))) continue;
    try {
      scan(lib, root, dir, own, offered, excluded);
    } catch (error) {
      return { offered: [], excluded: [], unavailable: `${dir} could not be read: ${(error as Error).message}` };
    }
  }
  return { offered, excluded };
}

/**
 * Adds the Gatekeeper Workers under `root`/`packagesDir` to `offered` or `excluded`.
 * @param own Whether they are this repository's own, built in its workspace rather than the submodule's.
 * @throws When the directory can't be read.
 */
function scan(
  lib: ManifestLib, root: string, packagesDir: string, own: boolean,
  offered: CatalogGatekeeper[], excluded: ExcludedGatekeeper[],
): void {
  const upstream = new Set(offered.map((gatekeeper) => gatekeeper.slug));
  const packages = lib.readDeployablePackages(join(root, packagesDir))
    .filter((pkg) => lib.isGatekeeperPackage(pkg.name));
  for (const pkg of packages) {
    let slug: string | undefined;
    try {
      slug = lib.releaseShortName(pkg.name);
    } catch {
      // buildWorkerEntry below throws the same error, with the reason.
    }
    const exclude = (reason: string) => excluded.push({ package: pkg.name, ...(slug ? { slug } : {}), reason });
    try {
      // Re-read strictly: upstream's scan parses best-effort, and a config the deploy cannot parse
      // is one it cannot deploy.
      const errors: ParseError[] = [];
      const config = parse(readFileSync(join(pkg.dir, "wrangler.jsonc"), "utf8"), errors,
        { allowTrailingComma: true }) as ProdWranglerConfig;
      if (errors.length) {
        exclude(`its wrangler.jsonc does not parse: ${printParseErrorCode(errors[0].error)} at offset ${errors[0].offset}`);
        continue;
      }
      // With no modules, what upstream's release would say about it: installable, preinstall,
      // singleton and its inputs. It throws on a config key or input upstream has not decided about.
      // Without its Artifacts binding, which upstream's release refuses outside the Context
      // Gatekeeper because the hosted deploy has no namespace to give it; deployment.jsonc does.
      const { artifacts: _artifacts, ...releaseConfig } = pkg.config;
      const entry = lib.buildWorkerEntry({
        pkgName: pkg.name,
        config: releaseConfig,
        mainModule: pkg.config.main ?? "",
        modules: [],
        deployInputs: lib.readDeployInputs(pkg.dir),
      });
      slug = entry.shortName!;
      const inputs = entry.inputs ?? [];
      const problem = !entry.installable ? "upstream marks it not installable"
        : BUILT_IN_GATEKEEPER_SLUGS.includes(slug) ? "the starter always deploys it"
        : upstream.has(slug) ? "cloudflare-os/packages already offers a Gatekeeper with its slug"
        : unsupported(config)
          ?? (inputs.some((input) => input.kind === "workerName")
            ? "it takes another Worker's name as an input" : undefined);
      if (problem) {
        exclude(problem);
        continue;
      }
      const manifest = JSON.parse(readFileSync(join(pkg.dir, "package.json"), "utf8")) as { name?: unknown };
      if (typeof manifest.name !== "string") {
        exclude("its package.json has no name to build it by");
        continue;
      }
      const packageDir = `${packagesDir}/${pkg.name}`;
      offered.push({
        slug,
        packageDir,
        packageName: manifest.name,
        ...(own ? { own: true } : {}),
        preinstall: entry.preinstall === true,
        singleton: entry.singleton === true,
        secrets: inputs.filter((input) => input.kind === "secret"),
        vars: inputs.filter((input) => input.kind === "var"),
        ...(existsSync(join(pkg.dir, "README.md")) ? { readme: `${packageDir}/README.md` } : {}),
        config,
      });
    } catch (error) {
      exclude((error as Error).message);
    }
  }
}
