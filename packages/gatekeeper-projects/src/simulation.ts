// Reads of commits that are queued to be pushed but not in Artifacts yet. A session shows a branch
// at the head its queued pushes and deletes will leave it at, and reads such a commit, its files
// and its diffs from the workspace's Git cache, which holds every object a queued push sends.

import type { GitOid } from "@gadgets/workshop-shared/gatekeeper";
import {
  bufferedGitObject, gitObjectBytes, parseGitCommitPayload, type GitCacheObject, type ParsedGitCommit,
} from "@gadgets/gatekeeper-kit/git-objects";
import {
  diffGitTrees, parseGitTreePayload, treeEntryKind, type GitTreeEntry, type TreeDiffFile,
} from "@gadgets/gatekeeper-kit/git-diff";
import type { ProjectCommit, ProjectFileEntry } from "./types.js";

/** The part of `GitCache` these reads use: structural, so a test's fake serves too. */
export type ObjectReader = { get(id: GitOid): Promise<GitCacheObject> };

/** The commit `id` as the cache holds it, or null when it holds no such commit. */
export async function cachedCommit(cache: ObjectReader, id: GitOid): Promise<ParsedGitCommit | null> {
  const bytes = await gitObjectBytes(await cache.get(id), "commit");
  return bytes && parseGitCommitPayload(bytes, id);
}

/** A commit read from the cache, as the session returns commits. */
export function projectCommit(id: GitOid, commit: ParsedGitCommit): ProjectCommit {
  const person = ({ name, email, date }: ParsedGitCommit["author"]) =>
    ({ name: name ?? "", email: email ?? "", date: date ?? new Date(0) });
  return {
    id,
    // Artifacts reports a message without the newline git stores after it.
    message: commit.message.replace(/\n$/, ""),
    author: person(commit.author),
    committer: person(commit.committer),
    parents: commit.parents,
  };
}

async function treeOf(cache: ObjectReader, id: GitOid): Promise<GitTreeEntry[] | null> {
  const bytes = await gitObjectBytes(await cache.get(id), "tree");
  return bytes && parseGitTreePayload(bytes, id);
}

/** The entry at `path` from the root tree `root` (`""` is the root itself), or null. */
export async function entryAt(cache: ObjectReader, root: GitOid, path: string): Promise<GitTreeEntry | null> {
  let entry: GitTreeEntry = { mode: "40000", name: "", oid: root };
  for (const name of path.split("/").filter(Boolean)) {
    if (treeEntryKind(entry.mode) !== "dir") return null;
    const next = (await treeOf(cache, entry.oid))?.find(child => child.name === name);
    if (!next) return null;
    entry = next;
  }
  return entry;
}

/** A folder's entries, folders first and then by name, as Artifacts lists them. */
export async function listFolder(cache: ObjectReader, folder: GitOid): Promise<ProjectFileEntry[]> {
  const entries = await treeOf(cache, folder);
  if (!entries) throw new Error(`Folder ${folder} isn't in the workspace's Git cache.`);
  return entries.map(entry => ({ name: entry.name, type: entryType(entry.mode) }))
    .toSorted((a, b) => Number(b.type === "folder") - Number(a.type === "folder") || a.name.localeCompare(b.name));
}

function entryType(mode: string): ProjectFileEntry["type"] {
  switch (treeEntryKind(mode)) {
    case "dir": return "folder";
    case "symlink": return "symlink";
    case "gitlink": return "submodule";
    default: return mode === "100755" ? "executable" : "file";
  }
}

/** A file's bytes, `"large"` for one over the cache's buffered size (1 MiB), or null if absent. */
export async function readBlob(cache: ObjectReader, id: GitOid): Promise<Uint8Array | "large" | null> {
  const bytes = bufferedGitObject(await cache.get(id), "blob");
  return bytes === "streamed" ? "large" : bytes;
}

/** The files that differ between two root trees, with their hunks. */
export function diffTrees(cache: ObjectReader, oldTree: GitOid, newTree: GitOid): Promise<TreeDiffFile[]> {
  return diffGitTrees({
    getTree: id => treeOf(cache, id),
    getBlob: async id => {
      const bytes = bufferedGitObject(await cache.get(id), "blob");
      return bytes instanceof Uint8Array ? bytes : "unavailable";
    },
  }, oldTree, newTree);
}

/** A file's hunks as a unified patch, in the shape Artifacts' own comparisons give. */
export function patchOf(file: TreeDiffFile): string {
  return file.hunks.map(({ header, lines }) => [header, ...lines.map(line =>
    // git's "\ No newline at end of file" marker is a numberless context line, written as is.
    line.oldLineNumber === undefined && line.newLineNumber === undefined ? line.text
      : `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}${line.text}`)].join("\n") + "\n").join("");
}
