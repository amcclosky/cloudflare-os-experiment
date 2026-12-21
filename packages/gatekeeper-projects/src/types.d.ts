/**
 * One of the user's projects: a Git repository they keep in Projects.
 *
 * Use `listBranches()`, `listTags()`, `listCommits()`, `resolveRef()` or `getCommit()` to find
 * commit ids, then mount a commit as a worktree (see the `createWorktree` tool) to work with its
 * files. `listFiles()` and `readFile()` read a few files without mounting one. Commit in the
 * worktree, then `push()` the commit to a branch.
 *
 * A `ref` is a branch name, a tag name, or a full 40-character commit id. Leaving it out means
 * the default branch.
 */
export interface Project {
  /** Returns the project's name, default branch and clone URL. */
  getMetadata(): Promise<ProjectMetadata>;

  /** Lists every branch, sorted by name. Empty for a project nothing has been pushed to. */
  listBranches(): Promise<ProjectRef[]>;

  /** Lists every tag, sorted by name, each with the commit it points at. */
  listTags(): Promise<ProjectRef[]>;

  /** Resolves a ref to its full commit id. Throws when the project has no such ref. */
  resolveRef(ref?: string): Promise<string>;

  /** Looks up one commit by ref. Throws when the project has no such ref. */
  getCommit(ref?: string): Promise<ProjectCommit>;

  /**
   * Lists commits newest first, following first parents from `options.ref`. Returns at most
   * `options.limit` (default 30, at most 100), after skipping `options.offset`; fewer than
   * `limit` means the history ended.
   */
  listCommits(options?: ProjectCommitFilter): Promise<ProjectCommit[]>;

  /**
   * Compares two refs the way a pull request does: the commits on `head` that `base` lacks, and
   * each file changed since their merge base, with a unified diff patch.
   */
  compare(base: string, head: string): Promise<ProjectComparison>;

  /**
   * Lists the entries of one folder at `ref`. `path` is from the repository root; leave it out
   * for the root. Throws when `path` is not a folder.
   */
  listFiles(path?: string, ref?: string): Promise<ProjectFileEntry[]>;

  /**
   * Reads one text file at `ref`. Throws for a path that is not a file, for a binary file, and
   * for a file over 1 MiB; mount a worktree for those.
   */
  readFile(path: string, ref?: string): Promise<string>;

  /**
   * Asks the user to approve setting `branch` to `commitId`, a full commit id from a worktree's
   * commit, creating the branch if the project lacks it. Returns once the push is queued, and every
   * read from then on shows the branch at `commitId`, so keep working; it lands once the user
   * approves it. The user may have pushes to branches other than the default one approved
   * automatically. If the user rejects it, the branch reads as it was.
   *
   * A push must keep every commit the branch has: `commitId` must descend from the branch's head
   * (read it again and rebase onto it if not). `options.force` replaces the branch's commits instead,
   * which, like a push to the default branch, a person always reviews. Does nothing when the branch
   * is already at `commitId`. The push fails if the branch moves before it is approved.
   */
  push(branch: string, commitId: string, options?: { force?: boolean }): Promise<void>;

  /**
   * Asks the user to approve deleting `branch`, which a person always reviews. Reads leave the
   * branch out from then on. Throws for the default branch, or a branch the project doesn't have.
   * Fails if the branch moves before the delete is approved.
   */
  deleteBranch(branch: string): Promise<void>;
}

export type ProjectMetadata = {
  /** The project's name, as the user sees it. */
  name: string;
  description: string | null;
  /** The branch Git's `HEAD` names, or null before anything has been pushed. */
  defaultBranch: string | null;
  /** The HTTPS Git remote. Cloning it needs a token the user creates on the Projects page. */
  remote: string;
  /** Where it was imported or forked from, such as `https://github.com/owner/repo`, or null. */
  source: string | null;
  createdAt: Date;
  /** When something was last pushed, or null if nothing has been. */
  lastPushAt: Date | null;
};

/** A branch or tag. */
export type ProjectRef = {
  name: string;
  /** The commit it points at. */
  commit: string;
};

export type ProjectPerson = {
  name: string;
  email: string;
  date: Date;
};

export type ProjectCommit = {
  /** The full 40-character commit id. */
  id: string;
  /** The full commit message. */
  message: string;
  author: ProjectPerson;
  committer: ProjectPerson;
  /** Parent commit ids: empty for a root commit, two or more for a merge. */
  parents: string[];
};

export type ProjectCommitFilter = {
  ref?: string;
  limit?: number;
  offset?: number;
};

export type ProjectComparison = {
  /** The newest commit both refs contain. */
  mergeBase: ProjectCommit;
  /** The commit `head` names. */
  head: ProjectCommit;
  /** The commits on `head` that `base` lacks, oldest first. */
  commits: ProjectCommit[];
  files: ProjectFileChange[];
  /** True when more files changed than `files` lists. */
  truncated: boolean;
};

export type ProjectFileChange = {
  path: string;
  /** The path before a rename. */
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  /** A unified diff patch. Empty for a binary file or one too large to diff. */
  patch: string;
};

export type ProjectFileEntry = {
  name: string;
  /** `folder`, `file`, `executable` file, `symlink`, or `submodule`. */
  type: "folder" | "file" | "executable" | "symlink" | "submodule";
};
