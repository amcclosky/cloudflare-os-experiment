import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { kCurrentWorker } from "miniflare";
import capnwebValidate from "capnweb-validate/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// The agent types are delivered from `types.txt`, which must stay a symlink to `types.d.ts` so the
// two can never drift. A copy would still pass every test, so refuse it here.
if (!lstatSync(path.join(import.meta.dirname, "src/types.txt")).isSymbolicLink()) {
  throw new Error("src/types.txt must be a symlink to types.d.ts, not a copy.");
}

/**
 * Wrangler bundles `*.txt` imports as text. Vite would follow `types.txt`, a symlink to
 * `types.d.ts`, into the TypeScript pipeline and import nothing, so resolve it by its own path and
 * load it as a string, as upstream's `gatekeeper-google/vitest.text-modules.ts` does.
 */
const textModules: Plugin = {
  name: "text-modules",
  enforce: "pre",
  resolveId(source, importer) {
    if (source.endsWith(".txt") && importer !== undefined) {
      // A module already loaded is asked for again by its path from the package's root.
      return source.startsWith("/") && !existsSync(source)
        ? path.join(import.meta.dirname, source)
        : path.resolve(path.dirname(importer), source);
    }
  },
  load(id) {
    if (id.endsWith(".txt")) return `export default ${JSON.stringify(readFileSync(id, "utf-8"))};`;
  },
};

export default defineConfig({
  plugins: [
    textModules,
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate: "2026-09-04",
        compatibilityFlags: ["allow_irrevocable_stub_storage", "nodejs_compat"],
        // A class reaches `ctx.exports` as a Durable Object class only when declared here.
        durableObjects: {
          FASTMAIL_ACCOUNT: { className: "FastmailAccount", useSQLite: true },
          FASTMAIL_HOOK_DRIVER: { className: "FastmailHookDriver", useSQLite: true },
          TEST_GATEKEEPER: { className: "TestGatekeeper", useSQLite: true },
          TEST_CONTACTS_GATEKEEPER: { className: "TestContactsGatekeeper", useSQLite: true },
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
        bindings: { BASE_URL: "http://localhost:8787/gatekeeper/fastmail" },
        // The PDF renderer's PDFium build is imported as a compiled WebAssembly module, and the
        // pool takes its module rules from here, not from wrangler.jsonc.
        modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }],
        serviceBindings: {
          PDF_RENDERER: { name: kCurrentWorker, entrypoint: "PdfRenderer" },
          // Workers AI can't run in the pool: `FakeAi` answers the fetches PDF reading makes of it.
          AI: { name: kCurrentWorker, entrypoint: "FakeAi" },
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/*.test.ts"],
    // Vitest's module cache hands `.txt` modules (the renderer's NOTICES.txt among them) back under
    // ids `textModules` cannot read, so every run after the first would fail, as upstream's
    // gatekeeper-google/vitest.worker.config.ts notes.
    fsModuleCache: false,
  },
});
