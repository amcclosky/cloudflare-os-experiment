// The interface of the Projects page's `ui`, the capability getGatekeeperApp("projects") returns.
// Its reads are named and shaped as the Kumo Artifacts block's loaders take them, addressed by
// project name: the page never sees another account's repos, or how Artifacts names this one's.

import type { ArtifactsLoaders } from "@cloudflare/artifacts";

/** One of the user's projects, as the page lists it. */
export type ProjectSummary = {
  name: string;
  description: string | null;
  default_branch: string;
  last_push_at: string | null;
  source: string | null;
  created_at: string;
  /** Present when read one at a time: the namespace listing leaves it out. */
  remote?: string;
};

type Loaded<K extends keyof ArtifactsLoaders> = Awaited<ReturnType<ArtifactsLoaders[K]>>;

/** A repository token, as the block lists it. Only write tokens people made for `git` are listed. */
export type ProjectToken = {
  id: string;
  scope: "read" | "write";
  state: "active" | "expired" | "revoked";
  created_at: string;
  expires_at: string;
};

/** A token just made. Its plaintext is shown once, in the clone command the page copies. */
export type ProjectNewToken = {
  plaintext: string;
  scope: "read" | "write";
  expires_at: string;
};

/** The Projects page's capability: the signed-in user's own projects, and nobody else's. */
export interface ProjectsAppApi {
  /** The user's projects whose name or description contains `query`, newest first. */
  listProjects(query: string): Promise<ProjectSummary[]>;
  /** One project, with its HTTPS remote. */
  getProject(project: string): Promise<ProjectSummary>;
  /** Branches, tags and the real default branch. */
  refs(project: string): Promise<Loaded<"refs">>;
  /** One folder's entries at `ref` (`""` for the default branch); `path` `""` is the root. */
  tree(project: string, ref: string, path: string): Promise<Loaded<"tree">>;
  /** One file's text at `ref`. */
  file(project: string, ref: string, path: string): Promise<Loaded<"file">>;
  /** Every file path at `ref`, for the file finder. */
  paths(project: string, ref: string): Promise<Loaded<"paths">>;
  /** One page of history, newest first, after `offset` commits. */
  commits(project: string, ref: string, offset: number): Promise<Loaded<"commits">>;
  /** One commit and the files it changed. */
  commit(project: string, hash: string): Promise<Loaded<"commit">>;
  /** One commit's diff against its first parent. */
  commitDiff(project: string, hash: string): Promise<Loaded<"commitDiff">>;
  /** Compares two refs: from their merge base (`branch`) or tree to tree (`commit`). */
  compare(project: string, base: string, head: string, mode: "branch" | "commit"): Promise<Loaded<"compare">>;

  /** Creates an empty project. */
  createProject(name: string, description: string): Promise<void>;
  /** Creates a project from a public HTTPS Git remote, at `branch` or the remote's default. */
  importProject(name: string, url: string, branch: string, description: string): Promise<void>;
  /** Copies the user's project `source` to a new project `name`. */
  forkProject(source: string, name: string): Promise<void>;
  /** Deletes a project and every token on it. */
  deleteProject(project: string): Promise<void>;

  /** The active write tokens people made for `git` on `project`. */
  listTokens(project: string): Promise<ProjectToken[]>;
  /** Makes a write token for `git`, good for a day. */
  createToken(project: string): Promise<ProjectNewToken>;
  /** Revokes one of `project`'s tokens. */
  revokeToken(project: string, id: string): Promise<void>;
}

export type { ProjectsAppApi as AppApi };
