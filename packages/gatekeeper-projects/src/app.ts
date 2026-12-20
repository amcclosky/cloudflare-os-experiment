// The server side of the Projects page. It is the user's own page about their own projects, like a
// configurator, so nothing here is an observation: no agent or gadget learns anything through it.

import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type { ProjectNewToken, ProjectSummary, ProjectToken, ProjectsAppApi as ProjectsAppApiShape } from "./app-api.js";
import type { ProjectStore } from "./store.js";

/** How long a token made for `git` on the Projects page lasts. */
const GIT_TOKEN_TTL_SECONDS = 24 * 60 * 60;

@validateRpc()
export class ProjectsAppApi extends RpcTarget implements ProjectsAppApiShape {
  readonly #store: ProjectStore;

  constructor(store: ProjectStore) {
    super();
    this.#store = store;
  }

  listProjects(query: string): Promise<ProjectSummary[]> {
    return this.#store.list(query);
  }

  getProject(project: string): Promise<ProjectSummary> {
    return this.#store.get(project);
  }

  refs(project: string) {
    return this.#store.loaders.refs(this.#store.target(project));
  }

  tree(project: string, ref: string, path: string) {
    return this.#store.loaders.tree({ ...this.#store.target(project), ref, path });
  }

  file(project: string, ref: string, path: string) {
    return this.#store.loaders.file({ ...this.#store.target(project), ref, path });
  }

  paths(project: string, ref: string) {
    return this.#store.loaders.paths({ ...this.#store.target(project), ref });
  }

  commits(project: string, ref: string, offset: number) {
    return this.#store.loaders.commits({ ...this.#store.target(project), ref, offset });
  }

  commit(project: string, hash: string) {
    return this.#store.loaders.commit({ ...this.#store.target(project), hash });
  }

  commitDiff(project: string, hash: string) {
    return this.#store.loaders.commitDiff({ ...this.#store.target(project), hash });
  }

  compare(project: string, base: string, head: string, mode: "branch" | "commit") {
    return this.#store.loaders.compare({ ...this.#store.target(project), base, head, mode });
  }

  createProject(name: string, description: string): Promise<void> {
    return this.#store.create(name, description || undefined);
  }

  importProject(name: string, url: string, branch: string, description: string): Promise<void> {
    return this.#store.import(name, url, branch || undefined, description || undefined);
  }

  forkProject(source: string, name: string): Promise<void> {
    return this.#store.fork(source, name);
  }

  deleteProject(project: string): Promise<void> {
    return this.#store.delete(project);
  }

  async listTokens(project: string): Promise<ProjectToken[]> {
    using repo = await this.#store.repo(project);
    // Agent sessions make their own short read tokens to fetch; only write tokens are people's.
    return (await repo.listTokens()).tokens
      .filter(token => token.scope === "write" && token.state === "active")
      .map(token => ({
        id: token.id, scope: token.scope, state: token.state,
        created_at: token.createdAt, expires_at: token.expiresAt,
      }));
  }

  async createToken(project: string): Promise<ProjectNewToken> {
    using repo = await this.#store.repo(project);
    const token = await repo.createToken("write", GIT_TOKEN_TTL_SECONDS);
    return { plaintext: token.plaintext, scope: token.scope, expires_at: token.expiresAt };
  }

  async revokeToken(project: string, id: string): Promise<void> {
    using repo = await this.#store.repo(project);
    await repo.revokeToken(id);
  }
}
