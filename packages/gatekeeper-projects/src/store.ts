// One account's view of the Projects namespace. Every repo it reads or changes is named through
// `repoName()` with the account's own prefix, which is the whole of Projects' ownership model
// (see names.ts). Reads go through the Artifacts SDK's client over the Worker binding, so the
// Projects page and agent sessions get the SDK's refs, history, file and diff logic.

import { createArtifactsClient, createArtifactsLoaders, type ArtifactsClient, type ArtifactsLoaders } from "@cloudflare/artifacts";
import { createBindingTransport, type ArtifactsWorkerBinding } from "@cloudflare/artifacts/server";
import type { ProjectSummary } from "./app-api.js";
import { checkProjectName, ownerPrefix, projectOf, repoName } from "./names.js";

/**
 * The SDK's name for the binding's namespace. Any label works: the binding is bound to its one
 * namespace, and the SDK only uses the label to pick the binding.
 */
export const NAMESPACE = "projects";

/** Repos read per page while listing the namespace; the binding allows up to 200. */
const LIST_PAGE = 200;

export class ProjectStore {
  readonly #artifacts: Artifacts;
  readonly #prefix: string;
  #client?: ArtifactsClient;
  #loaders?: ArtifactsLoaders;

  private constructor(artifacts: Artifacts, prefix: string) {
    this.#artifacts = artifacts;
    this.#prefix = prefix;
  }

  /** The store of the account whose random ID is `accountId`. */
  static async open(env: Cloudflare.Env, accountId: string): Promise<ProjectStore> {
    return new ProjectStore(env.ARTIFACTS, await ownerPrefix(accountId));
  }

  /** The Artifacts repo name of the account's `project`. */
  repoName(project: string): string {
    return repoName(this.#prefix, project);
  }

  /** Whether `repo` is one of this account's repos. */
  owns(repo: string): boolean {
    return projectOf(this.#prefix, repo) !== undefined;
  }

  /** The SDK's read-only loaders, as the Kumo block takes them. Call them with `target()`. */
  get loaders(): ArtifactsLoaders {
    return this.#loaders ??= createArtifactsLoaders(this.client, { namespace: NAMESPACE });
  }

  /** The SDK client over this Worker's binding. */
  get client(): ArtifactsClient {
    return this.#client ??= createArtifactsClient({
      transport: createBindingTransport({
        namespaces: { [NAMESPACE]: this.#artifacts as unknown as ArtifactsWorkerBinding },
      }),
    });
  }

  /** The SDK's address for the account's `project`. */
  target(project: string): { namespace: string; repo: string } {
    return { namespace: NAMESPACE, repo: this.repoName(project) };
  }

  /** Every project this account owns whose name or description contains `query`, newest first. */
  async list(query = ""): Promise<ProjectSummary[]> {
    const needle = query.trim().toLowerCase();
    const projects: ProjectSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#artifacts.list({ limit: LIST_PAGE, ...(cursor ? { cursor } : {}) });
      for (const repo of page.repos) {
        const name = projectOf(this.#prefix, repo.name);
        if (name === undefined) continue;
        if (needle && !`${name}\n${repo.description ?? ""}`.toLowerCase().includes(needle)) continue;
        projects.push(summary(name, repo));
      }
      cursor = page.cursor;
    } while (cursor);
    return projects.toSorted((a, b) => b.created_at.localeCompare(a.created_at));
  }

  /** One project, with its remote. Throws `NOT_FOUND` when the account has none by that name. */
  async get(project: string): Promise<ProjectSummary> {
    using repo = await this.#artifacts.get(this.repoName(project));
    const info = await repo.info();
    return { ...summary(project, info), remote: info.remote };
  }

  /** A handle on one of the account's repos, for the binding's own git reads and tokens. */
  repo(project: string): Promise<ArtifactsRepo> {
    return this.#artifacts.get(this.repoName(project));
  }

  /** Creates an empty project. */
  async create(project: string, description?: string): Promise<void> {
    const created = await this.#artifacts.create(this.repoName(checkProjectName(project)), {
      setDefaultBranch: "main",
      ...(description ? { description } : {}),
    });
    await this.#revokeInitialToken(project, created.token);
  }

  /** Creates a project from a public HTTPS Git remote. */
  async import(project: string, url: string, branch?: string, description?: string): Promise<void> {
    const source = new URL(url);
    if (source.protocol !== "https:" || source.username || source.password) {
      throw new Error("Import from a public https:// Git URL, without a username or password in it.");
    }
    const created = await this.#artifacts.import({
      source: { url: source.href, ...(branch ? { branch } : {}) },
      target: { name: this.repoName(checkProjectName(project)), ...(description ? { opts: { description } } : {}) },
    });
    await this.#revokeInitialToken(project, created.token);
  }

  /** Copies the account's `source` project to a new project `project`. */
  async fork(source: string, project: string): Promise<void> {
    using repo = await this.repo(source);
    const created = await repo.fork(this.repoName(checkProjectName(project)), { defaultBranchOnly: false });
    await this.#revokeInitialToken(project, created.token);
  }

  /** Deletes the account's `project` and every token on it. */
  async delete(project: string): Promise<void> {
    if (!await this.#artifacts.delete(this.repoName(project))) throw new Error(`No project ${project}.`);
  }

  // Creating, importing and forking each return a day-long write token nobody asked for.
  async #revokeInitialToken(project: string, token: string): Promise<void> {
    using repo = await this.repo(project);
    await repo.revokeToken(token);
  }
}

type RepoInfo = Omit<ArtifactsRepoInfo, "remote">;

function summary(name: string, repo: RepoInfo): ProjectSummary {
  return {
    name,
    description: repo.description,
    default_branch: repo.defaultBranch,
    last_push_at: repo.lastPushAt,
    source: repo.source,
    created_at: repo.createdAt,
  };
}
