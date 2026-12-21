// The Projects Gatekeeper: each user's own Git repositories, kept in Cloudflare Artifacts.
//
// - `GatekeeperVendor` auto-provisions one `ProjectsAccount` per user, under the mode the
//   deployment's admin picks, as Scheduled Tasks does. Nothing is connected with credentials: the
//   Worker's Artifacts binding reaches the namespace, and the account's prefix scopes it.
// - `ProjectsAccount.startAppUi()` is the Projects page in the sidebar (`app.ts`).
// - A project is a resource a workspace connects, `<BASE_URL>/<project>`: `ProjectGatekeeper` is
//   its facet, and its session (`ProjectSessionImpl`) is the `Project` of `types.d.ts`: reads, and
//   pushes and branch deletes submitted for approval (`actions.ts`).

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  ActionKind,
  AgentCatalog,
  AppUiContext,
  ApplyActionsResult,
  ApprovalQueue,
  BranchView,
  Gatekeeper,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUiFrame,
  GatekeeperUser,
  GatekeeperUserVerifier,
  GitCache,
  GitOid,
  GitPullHints,
  GitPullTransfer,
  ResourceConfiguratorFrame,
  ResourceDescription,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { resourceTypeUrlPattern, workerVersionTag } from "@gadgets/workshop-shared/gatekeeper";
import { ActionJournal, type ActionSession, type BoundActionSet } from "@gadgets/gatekeeper-kit/actions";
import { advertiseCommits, isCommitOid, type ParsedGitCommit } from "@gadgets/gatekeeper-kit/git-objects";
import { ZERO_OID, simulateBranchHead, validateBranchName } from "@gadgets/gatekeeper-kit/git-transport";
import { startGitPull } from "@gadgets/gatekeeper-kit/git-pull-transfer";
import type { ArtifactCommit } from "@cloudflare/artifacts";
import { actions, type ProjectAction, type ProjectActionHost, type ProjectActions } from "./actions.js";
import { ProjectsAppApi } from "./app.js";
import type { ProjectsConfiguratorRpc } from "./configurator/projects-configurator-types.js";
import { parseProjectUrl, projectSubresource, projectUrl, projectUrlPattern } from "./names.js";
import { cachedCommit, diffTrees, entryAt, listFolder, patchOf, projectCommit, readBlob } from "./simulation.js";
import { ProjectStore } from "./store.js";
import type {
  Project,
  ProjectCommit,
  ProjectCommitFilter,
  ProjectComparison,
  ProjectFileEntry,
  ProjectMetadata,
  ProjectRef,
} from "./types.js";
import TYPES_CODE from "./types.txt";
import APP_HTML from "./generated/app.txt";
import CONFIGURATOR_HTML from "./generated/projects-configurator-ui.txt";

const ICON = {
  url: "data:image/svg+xml," + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 256' fill='none' stroke='currentColor' " +
    "stroke-width='16' stroke-linecap='round' stroke-linejoin='round'>" +
    "<circle cx='68' cy='60' r='24'/><circle cx='68' cy='196' r='24'/><circle cx='188' cy='92' r='24'/>" +
    "<line x1='68' y1='84' x2='68' y2='172'/><path d='M188 116v8a32 32 0 0 1-32 32H100a32 32 0 0 0-32 32'/></svg>"),
};

/** Where this Worker answers, `<origin>/gatekeeper/projects`; the deploy sets `BASE_URL`. */
function baseUrl(env: Cloudflare.Env): string {
  return (env.BASE_URL || "http://localhost:8787/gatekeeper/projects").replace(/\/+$/, "");
}

function projectResource(env: Cloudflare.Env): SupportedResource {
  return {
    id: "project",
    urlPattern: projectUrlPattern(baseUrl(env)),
    title: "Project",
    description: "One of your Git projects: its branches, history and files.",
    icon: ICON,
    // Projects belong to the account that made them; no collaborator's account owns them.
    ownerOnly: true,
  };
}

/** The most a session's `listCommits()` returns at once. */
const MAX_COMMIT_PAGE = 100;
/** The largest file `readFile()` returns. */
const MAX_READ_BYTES = 1024 * 1024;
/** How long a read token for fetching lasts; one is made for each pull. */
const PULL_TOKEN_TTL_SECONDS = 600;
/** How far back `compare()` looks for a merge base when a side is a queued push. */
const MAX_COMPARE_WALK = 250;
/** How long the write token an approved push or delete makes lasts. It is revoked once it is used. */
const PUSH_TOKEN_TTL_SECONDS = 600;

// -----------------------------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Projects",
      url: "https://developers.cloudflare.com/artifacts/",
      logo: ICON,
      tagline: "Your own Git projects, kept in Cloudflare Artifacts",
      description:
        "Create, import and browse Git projects in the Projects page, and connect one to a workspace " +
        "so agents can read its history and work on it in a worktree.",
      autoProvisionsAccount: true,
      providesAuth: false,
    };
  }

  /** The version tag of this Worker's running version, for the deployment's admins. */
  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  /** Mints a new account: a random ID, from which its projects' names are derived. */
  @skipRpcValidation()
  async createAccount(): Promise<Fetcher<GatekeeperUser>> {
    return this.ctx.exports.ProjectsAccount({
      props: { accountId: crypto.randomUUID() },
    }) as unknown as Fetcher<GatekeeperUser>;
  }

  connectAccount(
    _callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    throw new Error("Projects is added from Connectors and has no connect flow.");
  }

  async getSupportedResources(_options?: { userId?: string }): Promise<SupportedResource[]> {
    return [projectResource(this.env)];
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }
}

// -----------------------------------------------------------------------------------------------
// Account

type AccountProps = { accountId: string };

@validateRpc()
export class ProjectsAccount extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    return {
      displayName: "Projects",
      avatar: ICON,
      providesUi: { title: "Projects", icon: ICON },
    };
  }

  /** The Projects page: the user's projects, to browse, create, import, fork, delete and clone. */
  async startAppUi(_context: AppUiContext): Promise<GatekeeperUiFrame> {
    const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
    return { iframeHtml: APP_HTML, ui: new RpcStub(new ProjectsAppApi(store)) };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return [projectResource(this.env)];
  }

  /** The facet for one of the account's projects; throws for a project it doesn't have. */
  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<Project>>;
    resource: SupportedResource;
  }> {
    const project = parseProjectUrl(baseUrl(this.env), url);
    if (project === undefined) throw new Error(`Not a project URL: ${url}`);
    const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
    await store.get(project);
    const props: ProjectProps = { accountId: this.ctx.props.accountId, project };
    return { class: this.ctx.exports.ProjectGatekeeper({ props }), resource: projectResource(this.env) };
  }

  async startResourceConfigurator(resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    resourceTypeUrlPattern([projectResource(this.env)], resourceTypeId);
    const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
    return {
      iframeHtml: CONFIGURATOR_HTML,
      ui: new RpcStub(new ProjectsConfiguratorUI(store, baseUrl(this.env))),
    };
  }

  /** Nothing to grant: the account reaches its projects through the Worker's binding. */
  async ensureResources(_resourceTypeIds: string[]): Promise<{ url?: string }> {
    return {};
  }

  /**
   * Removing Projects leaves the projects in Artifacts, under a prefix no later account has:
   * deleting a user's Git history is theirs to do on the Projects page.
   */
  async revoke(): Promise<void> {}

  reconnect(): Promise<{ url: string }> {
    throw new Error("Projects has no credentials to reconnect.");
  }

  commitReconnect(_stageId: string): Promise<void> {
    throw new Error("Projects has no credentials to reconnect.");
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.ProjectsVerifier({ props: this.ctx.props });
  }
}

/** The account's verifier, with the one question `ProjectGatekeeper` asks of it. */
export interface ProjectsVerifierApi extends GatekeeperUserVerifier {
  /** Whether `repo` is one of this account's repos. */
  ownsRepo(repo: string): Promise<boolean>;
}

@validateRpc()
export class ProjectsVerifier extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements ProjectsVerifierApi {
  async ownsRepo(repo: string): Promise<boolean> {
    return (await ProjectStore.open(this.env, this.ctx.props.accountId)).owns(repo);
  }
}

/** The configurator's server side: the user's own projects, shown to the user, so no observation. */
@validateRpc()
export class ProjectsConfiguratorUI extends RpcTarget implements ProjectsConfiguratorRpc {
  readonly #store: ProjectStore;
  readonly #baseUrl: string;

  constructor(store: ProjectStore, base: string) {
    super();
    this.#store = store;
    this.#baseUrl = base;
  }

  async listProjects(query: string): Promise<{ value: string; title: string; subtitle?: string }[]> {
    return (await this.#store.list(query)).slice(0, 50).map(project => ({
      value: project.name,
      title: project.name,
      ...(project.description ? { subtitle: project.description } : {}),
    }));
  }

  async resourceUrl(project: string): Promise<string> {
    await this.#store.get(project);
    return projectUrl(this.#baseUrl, project);
  }
}

// -----------------------------------------------------------------------------------------------
// One connected project

type ProjectProps = { accountId: string; project: string };

@validateRpc()
export class ProjectGatekeeper extends DurableObject<Cloudflare.Env, ProjectProps> implements Gatekeeper<Project> {
  readonly #journal = new ActionJournal<ProjectAction>(this.ctx.storage.kv, { namespace: "actions" });

  // What apply handlers may do. A plain object, not this class: its stub is the overseer's.
  readonly #host: ProjectActionHost = {
    head: async branch => {
      const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
      return (await store.loaders.refs(store.target(this.ctx.props.project))).branches
        .find(ref => ref.name === branch)?.hash ?? null;
    },
    receivePack: async body => {
      const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
      using repo = await store.repo(this.ctx.props.project);
      const [info, token] = await Promise.all([repo.info(), repo.createToken("write", PUSH_TOKEN_TTL_SECONDS)]);
      try {
        return await receivePack(info.remote, token.plaintext, body);
      } finally {
        // A write token left active would be listed on the Projects page as one its owner made.
        await repo.revokeToken(token.id).catch(() => {});
      }
    },
  };

  readonly #actions: BoundActionSet<ProjectActions> = actions.bind(this.#journal, this.#host);

  async describe(): Promise<ResourceDescription> {
    return {
      url: projectUrl(baseUrl(this.env), this.ctx.props.project),
      title: this.ctx.props.project,
      snippet: "A Git project: its branches, history and files.",
      suggestedBindingName: "PROJECT",
      tsType: "Project",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<Project> {
    const queue = approvalQueue.dup();
    try {
      const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
      return new ProjectSessionImpl(queue, store, this.ctx.props.project, await this.#actions.session(queue, branch));
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
  }

  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return null;
  }

  /**
   * Streams the requested commits from the project's Git remote, authenticated with a read token
   * made for this pull. The workspace asks only for commits a read has advertised.
   */
  async gitPull(oids: GitOid[], options: GitPullHints): Promise<GitPullTransfer> {
    const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
    using repo = await store.repo(this.ctx.props.project);
    const [info, token] = await Promise.all([repo.info(), repo.createToken("read", PULL_TOKEN_TTL_SECONDS)]);
    return startGitPull(body => uploadPack(info.remote, token.plaintext, body), oids, artifactsPullHints(options));
  }

  /** Projects are their owner's alone: a collaborator is allowed only if the project is theirs. */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const store = await ProjectStore.open(this.env, this.ctx.props.accountId);
    const repo = store.repoName(this.ctx.props.project);
    if (subresources.some(id => id !== projectSubresource(repo))) {
      throw new Error("This connection was asked about a resource it never reported.");
    }
    const allowed = await Promise.all(observers.map(async ({ id, verifier }) =>
      await (verifier as unknown as Fetcher<ProjectsVerifierApi>).ownsRepo(repo) ? [id] : []));
    return { allowedObserverIds: allowed.flat() };
  }

  /** Required, though the current Gatekeeper interface does not declare it. Nothing was observed before. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility only: access is checked in verifyObserverAccess(), against reported resources. */
  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}

  async applyActions(branch: BranchView, actionIds: number[], cache: RpcStub<GitCache>): Promise<ApplyActionsResult> {
    return await this.#actions.applyList(branch, actionIds, { gitCache: cache });
  }

  stageActions(branch: BranchView, actionIds: number[]): Promise<void> {
    return this.#actions.stageList(branch, actionIds);
  }

  rejectAction(action: number) {
    return this.#actions.rejectAction(action);
  }

  /** No action is described as revertible, so the Workshop never asks. */
  revertAction(action: number): Promise<void> {
    throw new Error(`Project pushes and branch deletes can't be reverted (${action}).`);
  }
}

/**
 * `hints` as Artifacts can serve them. Its upload-pack takes only the `blob:none` filter and
 * answers 400 to `tree:0` or `blob:limit=<n>`, which the kit would send for a tree depth or a
 * nonzero blob size. Hints are advisory, so any tree filter becomes no blobs (extra trees, no
 * blobs, as the hint wanted) and a size limit becomes no filter (extra blobs).
 */
export function artifactsPullHints(hints: GitPullHints): GitPullHints {
  const { filterTreeDepth, filterBlobSize, ...rest } = hints;
  const noBlobs = filterTreeDepth !== undefined || filterBlobSize === 0;
  return noBlobs && hints.type !== "blob" ? { ...rest, filterBlobSize: 0 } : rest;
}

/** POSTs a `receive-pack` request to `remote`, refusing anything but a Git answer. */
async function receivePack(remote: string, token: string, body: ReadableStream<Uint8Array>): Promise<Response> {
  const response = await fetch(`${remote}/git-receive-pack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-git-receive-pack-request",
      Accept: "application/x-git-receive-pack-result",
      Authorization: `Bearer ${token}`,
    },
    body,
    redirect: "manual",
  });
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !type.startsWith("application/x-git-receive-pack-result")) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`git push to Artifacts failed: HTTP ${response.status}`);
  }
  return response;
}

/** POSTs a Git protocol v2 `upload-pack` request to `remote`, refusing anything but a Git answer. */
async function uploadPack(remote: string, token: string, body: Uint8Array): Promise<Response> {
  const response = await fetch(`${remote}/git-upload-pack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-git-upload-pack-request",
      Accept: "application/x-git-upload-pack-result",
      "Git-Protocol": "version=2",
      Authorization: `Bearer ${token}`,
    },
    body,
    redirect: "manual",
  });
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !type.startsWith("application/x-git-upload-pack-result")) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`git fetch from Artifacts failed: HTTP ${response.status}`);
  }
  return response;
}

// -----------------------------------------------------------------------------------------------
// Session

@validateRpc()
class ProjectSessionImpl extends RpcTarget implements Project {
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #store: ProjectStore;
  readonly #project: string;
  readonly #repo: string;
  readonly #actions: ActionSession<ProjectActions>;

  constructor(queue: RpcStub<ApprovalQueue>, store: ProjectStore, project: string, actions: ActionSession<ProjectActions>) {
    super();
    this.#queue = queue;
    this.#store = store;
    this.#project = project;
    this.#repo = store.repoName(project);
    this.#actions = actions;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async getMetadata(): Promise<ProjectMetadata> {
    const [project, refs] = await Promise.all([this.#store.get(this.#project), this.#refs()]);
    await this.#observe("Read project details", "Read the project's name, default branch and remote.");
    return {
      name: project.name,
      description: project.description,
      defaultBranch: refs.defaultBranch,
      remote: project.remote ?? "",
      source: project.source,
      createdAt: new Date(project.created_at),
      lastPushAt: project.last_push_at ? new Date(project.last_push_at) : null,
    };
  }

  /** Every branch, at the head its queued pushes and deletes leave it at. */
  async listBranches(): Promise<ProjectRef[]> {
    const real = (await this.#refs()).branches;
    const names = new Set([...real.map(ref => ref.name), ...this.#actions.pending().map(({ action }) => action.payload.branch)]);
    const refs = [...names].flatMap(name => {
      const head = this.#queuedHead(name, real.find(ref => ref.name === name)?.hash ?? null);
      return head === null ? [] : [{ name, commit: head }];
    }).toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    // A queued head isn't Artifacts' to serve yet, so only the heads Artifacts has are advertised.
    await this.#observe("List branches", "Listed the project's branches.",
      refs.filter(ref => real.some(branch => branch.hash === ref.commit && branch.name === ref.name)).map(ref => ref.commit));
    return refs;
  }

  async listTags(): Promise<ProjectRef[]> {
    const refs = (await this.#refs()).tags.map(ref => ({ name: ref.name, commit: ref.hash }));
    await this.#observe("List tags", "Listed the project's tags.", refs.map(ref => ref.commit));
    return refs;
  }

  async resolveRef(ref?: string): Promise<string> {
    const resolved = await this.#resolve(ref);
    await this.#observe("Resolve ref", `Resolved ${ref || "the default branch"} to a commit.`, resolved.local ? [] : [resolved.id]);
    return resolved.id;
  }

  async getCommit(ref?: string): Promise<ProjectCommit> {
    const resolved = await this.#resolve(ref);
    const commit = resolved.local ? projectCommit(resolved.id, resolved.local) : commitFromMetadata(resolved.remote);
    await this.#observe("Read commit", `Read commit ${commit.id}.`, resolved.local ? [] : [commit.id, ...commit.parents]);
    return commit;
  }

  async listCommits(options: ProjectCommitFilter = {}): Promise<ProjectCommit[]> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), MAX_COMMIT_PAGE);
    const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
    const resolved = await this.#resolve(options.ref);
    // The commits only the workspace cache has come first: those a queued push sends.
    const local = resolved.local ? await this.#localChain(resolved, offset + limit) : { commits: [], next: undefined };
    let remote: ProjectCommit[] = [];
    const wanted = offset + limit - Math.max(local.commits.length, offset);
    if (wanted > 0 && (!resolved.local || local.next !== undefined)) {
      using repo = await this.#store.repo(this.#project);
      const from = resolved.local ? local.next : options.ref;
      remote = (await repo.log({ ...(from ? { ref: from } : {}), limit: wanted, offset: Math.max(offset - local.commits.length, 0) }))
        .map(commitFromMetadata);
    }
    const commits = [...local.commits.slice(offset), ...remote].slice(0, limit);
    await this.#observe("List commits", `Listed ${commits.length} commits of ${options.ref || "the default branch"}.`,
      remote.flatMap(commit => [commit.id, ...commit.parents]));
    return commits;
  }

  async compare(base: string, head: string): Promise<ProjectComparison> {
    const [from, to] = await Promise.all([this.#resolve(base), this.#resolve(head)]);
    if (!from.local && !to.local) return await this.#compareInArtifacts(base, head);
    using cache = await this.#queue.getGitCache();
    // Merge base: the newest commit on head's first-parent line that base's line has.
    const [baseLine, headLine] = await Promise.all([this.#firstParentLine(from), this.#firstParentLine(to)]);
    const onBase = new Set(baseLine.commits.map(commit => commit.id));
    const at = headLine.commits.findIndex(commit => onBase.has(commit.id));
    if (at === -1) {
      throw new Error(`${head} and ${base} have no commit in common within their last ${MAX_COMPARE_WALK} commits.`);
    }
    const mergeBase = headLine.commits[at]!;
    // A merge base Artifacts has reaches the cache once it is advertised; a queued one is there already.
    const remoteBase = at >= headLine.local;
    if (remoteBase) await advertiseCommits(cache, [mergeBase.id]);
    const [baseCommit, headCommit] = await Promise.all([mergeBase.id, to.id].map(id => cachedCommit(cache, id)));
    if (!baseCommit || !headCommit) throw new Error(`Couldn't read ${!baseCommit ? mergeBase.id : to.id} from the workspace's Git cache.`);
    const files = await diffTrees(cache, baseCommit.tree, headCommit.tree);
    const result: ProjectComparison = {
      mergeBase,
      head: headLine.commits[0]!,
      commits: headLine.commits.slice(0, at).toReversed(),
      files: files.map(file => ({
        path: file.path, status: file.status === "removed" ? "deleted" : file.status, additions: file.additions, deletions: file.deletions, patch: patchOf(file),
      })),
      truncated: false,
    };
    await this.#observe("Compare refs", `Compared ${head} with ${base}.`, remoteBase ? [mergeBase.id] : []);
    return result;
  }

  async listFiles(path = "", ref = ""): Promise<ProjectFileEntry[]> {
    const resolved = await this.#resolve(ref);
    let entries: ProjectFileEntry[];
    if (resolved.local) {
      using cache = await this.#queue.getGitCache();
      const folder = await entryAt(cache, resolved.local.tree, path);
      if (!folder || folder.mode !== "40000") throw new Error(`${path} isn't a folder at ${ref || "the default branch"}.`);
      entries = await listFolder(cache, folder.oid);
    } else {
      entries = (await this.#store.loaders.tree({ ...this.#store.target(this.#project), ref, path }))
        .map(entry => ({ name: entry.name, type: ENTRY_TYPES[entry.type] }));
    }
    await this.#observe("List files", `Listed ${path || "the root folder"} at ${ref || "the default branch"}.`);
    return entries;
  }

  async readFile(path: string, ref = ""): Promise<string> {
    if (!path) throw new Error("Name the file to read.");
    const resolved = await this.#resolve(ref);
    let contents: string;
    if (resolved.local) {
      using cache = await this.#queue.getGitCache();
      const entry = await entryAt(cache, resolved.local.tree, path);
      if (!entry || entry.mode === "40000") throw new Error(`${path} isn't a file at ${ref || "the default branch"}.`);
      const bytes = await readBlob(cache, entry.oid);
      if (bytes === null) throw new Error(`${path} isn't in the workspace's Git cache.`);
      if (bytes === "large" || bytes.byteLength > MAX_READ_BYTES) throw new Error(`${path} is over 1 MiB; mount a worktree to read it.`);
      if (bytes.subarray(0, 8000).includes(0)) throw new Error(`${path} is a binary file; mount a worktree to read it.`);
      contents = new TextDecoder().decode(bytes);
    } else {
      const file = await this.#store.loaders.file({ ...this.#store.target(this.#project), ref, path });
      if (file.isBinary) throw new Error(`${path} is a binary file; mount a worktree to read it.`);
      if (file.size > MAX_READ_BYTES) throw new Error(`${path} is over 1 MiB; mount a worktree to read it.`);
      contents = file.file.contents;
    }
    await this.#observe("Read file", `Read ${path} at ${ref || "the default branch"}.`);
    return contents;
  }

  async push(branch: string, commitId: string, options: { force?: boolean } = {}): Promise<void> {
    validateBranchName(branch);
    if (!isCommitOid(commitId)) {
      throw new Error(`push() takes a full 40-character commit id, not ${JSON.stringify(commitId)}.`);
    }
    const refs = await this.#refs();
    const head = this.#queuedHead(branch, refs.branches.find(ref => ref.name === branch)?.hash ?? null);
    if (head === commitId) return;
    let review: "default branch" | "overwrite" | undefined;
    if (head !== null) {
      using cache = await this.#queue.getGitCache();
      if (!await cache.isAncestor(head, commitId)) {
        if (!options.force) {
          throw new Error(`Branch ${branch} is at ${head}, which ${commitId} doesn't include, so this push ` +
            `would drop commits from it. Pull the branch's head and rebase onto it, or pass { force: true } ` +
            `to replace the branch.`);
        }
        review = "overwrite";
      }
    }
    // An empty project's first push makes its branch the default one.
    if (!review && (branch === (refs.defaultBranch ?? (await this.#store.get(this.#project)).default_branch))) {
      review = "default branch";
    }
    await this.#actions.submit(review ? "pushReviewed" : "push",
      { branch, expectedOldSha: head ?? ZERO_OID, newSha: commitId, ...(review ? { review } : {}) });
  }

  async deleteBranch(branch: string): Promise<void> {
    validateBranchName(branch);
    const refs = await this.#refs();
    const head = this.#queuedHead(branch, refs.branches.find(ref => ref.name === branch)?.hash ?? null);
    if (head === null) throw new Error(`The project has no branch ${branch}.`);
    if (branch === refs.defaultBranch) throw new Error(`${branch} is the project's default branch, which can't be deleted.`);
    await this.#actions.submit("deleteBranch", { branch, expectedOldSha: head });
  }

  /**
   * `branch`'s head once the pushes and deletes queued on it apply, from `realHead`: where reads
   * show it, and what the next push or delete expects to find there.
   */
  #queuedHead(branch: string, realHead: GitOid | null): GitOid | null {
    const updates = this.#actions.pending().flatMap(({ action }) => action.payload.branch !== branch ? []
      : [{ expectedOldSha: action.payload.expectedOldSha, newSha: "newSha" in action.payload ? action.payload.newSha : ZERO_OID }]);
    return simulateBranchHead(realHead, updates);
  }

  #refs() {
    return this.#store.loaders.refs(this.#store.target(this.#project));
  }

  /**
   * The commit `ref` names as this session shows the project: a branch at its queued head, read
   * from the workspace cache when a queued push or delete moved it; otherwise what Artifacts has;
   * otherwise, for a full commit id, a commit only the cache has, such as one a queued push sends.
   */
  async #resolve(ref?: string): Promise<Resolved> {
    const refs = await this.#refs();
    const name = ref || refs.defaultBranch || (await this.#store.get(this.#project)).default_branch;
    const real = refs.branches.find(branch => branch.name === name)?.hash ?? null;
    const queued = this.#queuedHead(name, real);
    if (queued !== real) {
      if (queued === null) throw new Error(`The project has no ref ${name}: a queued delete removes it.`);
      return await this.#cached(queued);
    }
    const remote = await this.#remoteCommit(name);
    if (remote) return { id: remote.hash, remote };
    if (isCommitOid(name)) {
      using cache = await this.#queue.getGitCache();
      const local = await cachedCommit(cache, name);
      if (local) return { id: name, local };
    }
    throw new Error(ref ? `The project has no ref ${ref}.` : "Nothing has been pushed to the project yet.");
  }

  async #cached(id: GitOid): Promise<Resolved> {
    using cache = await this.#queue.getGitCache();
    const local = await cachedCommit(cache, id);
    if (!local) throw new Error(`Commit ${id} isn't in the workspace's Git cache.`);
    return { id, local };
  }

  /** The commit Artifacts has for `ref`, or null when it has none. */
  async #remoteCommit(ref: string): Promise<ArtifactsCommitMetadata | null> {
    using repo = await this.#store.repo(this.#project);
    try {
      return (await repo.log({ ref, limit: 1 }))[0] ?? null;
    } catch (error) {
      // Artifacts refuses an id it doesn't have rather than finding no commits for it.
      if (isCommitOid(ref)) return null;
      throw error;
    }
  }

  /**
   * The first-parent line from a cached commit back to the first commit Artifacts has (`next`), at
   * most `max` commits. The first is never looked up in Artifacts: a queued head reads from the cache.
   */
  async #localChain(start: Resolved & { local: ParsedGitCommit }, max: number): Promise<{ commits: ProjectCommit[]; next?: GitOid }> {
    using cache = await this.#queue.getGitCache();
    const commits = [projectCommit(start.id, start.local)];
    let next = start.local.parents[0];
    while (next !== undefined && commits.length < max && !await this.#remoteCommit(next)) {
      const commit = await cachedCommit(cache, next);
      if (!commit) throw new Error(`Commit ${next} isn't in Artifacts or the workspace's Git cache.`);
      commits.push(projectCommit(next, commit));
      next = commit.parents[0];
    }
    return { commits, ...(next !== undefined ? { next } : {}) };
  }

  /**
   * `start` and its first parents, newest first: at most `MAX_COMPARE_WALK` commits, the first
   * `local` of them read from the workspace cache and the rest from Artifacts.
   */
  async #firstParentLine(start: Resolved): Promise<{ commits: ProjectCommit[]; local: number }> {
    const local = start.local ? await this.#localChain(start as Resolved & { local: ParsedGitCommit }, MAX_COMPARE_WALK)
      : { commits: [], next: start.id };
    const count = local.commits.length;
    if (local.next === undefined || count >= MAX_COMPARE_WALK) return { commits: local.commits, local: count };
    using repo = await this.#store.repo(this.#project);
    const remote = (await repo.log({ ref: local.next, limit: MAX_COMPARE_WALK - count })).map(commitFromMetadata);
    return { commits: [...local.commits, ...remote], local: count };
  }

  async #compareInArtifacts(base: string, head: string): Promise<ProjectComparison> {
    const diff = await this.#store.loaders.compare({ ...this.#store.target(this.#project), base, head, mode: "branch" });
    const result: ProjectComparison = {
      mergeBase: commitFromSdk(diff.mergeBase ?? diff.base),
      head: commitFromSdk(diff.head),
      commits: (diff.commits ?? []).map(commitFromSdk),
      files: diff.files.map(file => ({
        path: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch,
      })),
      truncated: diff.truncated,
    };
    await this.#observe("Compare refs", `Compared ${head} with ${base}.`,
      [result.mergeBase.id, result.head.id, ...result.commits.map(commit => commit.id)]);
    return result;
  }

  /**
   * Authorizes the observation every read makes, reporting the project, and advertises the commit
   * ids the read returns that Artifacts has, so a workspace that mounts one pulls it from here.
   * A commit read from the cache is never advertised: Artifacts can't serve it until its push lands.
   */
  async #observe(title: string, description: string, commits: string[] = []): Promise<void> {
    await this.#queue.authorizeObservation({ title, description, subresources: [projectSubresource(this.#repo)] });
    if (commits.length === 0) return;
    using cache = await this.#queue.getGitCache();
    await advertiseCommits(cache, commits);
  }
}

/** A commit as a session shows it: one Artifacts has, or one only the workspace cache has. */
type Resolved = { id: GitOid; local: ParsedGitCommit; remote?: undefined } | { id: GitOid; remote: ArtifactsCommitMetadata; local?: undefined };

const ENTRY_TYPES: Record<ArtifactsTreeEntryType, ProjectFileEntry["type"]> = {
  tree: "folder", blob: "file", exec: "executable", symlink: "symlink", gitlink: "submodule",
};

function commitFromMetadata(commit: ArtifactsCommitMetadata): ProjectCommit {
  return {
    id: commit.hash,
    message: commit.message,
    author: { ...commit.author, date: new Date(commit.authoredAt * 1000) },
    committer: { ...commit.committer, date: new Date(commit.committedAt * 1000) },
    parents: commit.parents,
  };
}

function commitFromSdk(commit: ArtifactCommit): ProjectCommit {
  return {
    id: commit.hash,
    message: commit.message,
    author: { name: commit.author.name, email: commit.author.email, date: new Date(commit.authoredAt) },
    committer: { name: commit.committer.name, email: commit.committer.email, date: new Date(commit.committedAt) },
    parents: [...commit.parents],
  };
}
