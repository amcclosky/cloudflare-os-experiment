// A mailbox's folders (JMAP Mailbox objects, RFC 8621 §2), and finding one by the path of names a
// resource URL gives.

import type { JmapConnection } from "./connection.js";

/**
 * The roles of folders whose mail no new-mail hook delivers: drafts, the mailbox's own sent mail,
 * junk and trash, even on a connection to one of those folders.
 */
export const UNDELIVERED_ROLES: readonly string[] = ["drafts", "sent", "junk", "trash"];

/** One folder, as Fastmail's Mailbox/get returns it. */
export type Folder = {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  totalEmails: number;
  unreadEmails: number;
};

/** Every folder of the connection's mailbox. */
export async function readFolders(connection: JmapConnection): Promise<Folder[]> {
  const results = await connection.request(accountId => [
    ["Mailbox/get", {
      accountId, ids: null, properties: ["id", "name", "parentId", "role", "totalEmails", "unreadEmails"],
    }, "m"],
  ]);
  return ((results.get("m") as { list: Partial<Folder>[] }).list).map(folder => ({
    id: folder.id!,
    name: folder.name ?? "",
    parentId: folder.parentId ?? null,
    role: folder.role ?? null,
    totalEmails: folder.totalEmails ?? 0,
    unreadEmails: folder.unreadEmails ?? 0,
  }));
}

/** The names from the top level down to `folder`, itself last. Stops at a missing or looping parent. */
export function folderNames(folders: readonly Folder[], folder: Folder): string[] {
  const byId = new Map(folders.map(each => [each.id, each]));
  const names = [folder.name];
  const visited = new Set([folder.id]);
  for (let parent = folder.parentId; parent !== null;) {
    const next = byId.get(parent);
    if (next === undefined || visited.has(next.id)) break;
    visited.add(next.id);
    names.unshift(next.name);
    parent = next.parentId;
  }
  return names;
}

/**
 * The folder at `path`, its names from the top level down. The top-level Inbox is matched by its
 * role whatever the name's case, as Fastmail's URLs do; every other name must match exactly, or as
 * Fastmail's address bar writes it, each space as `_` (`Outliers_Inbox` for "Outliers Inbox").
 * @returns The folder, or why there isn't one: no folder has that path, or the first `depth + 1`
 * names name more than one.
 */
export function findFolder(
  folders: readonly Folder[], path: readonly string[],
): { folder: Folder } | { missing: true } | { ambiguousAt: number } {
  let parentId: string | null = null;
  let found: Folder | undefined;
  for (const [depth, name] of path.entries()) {
    const siblings = folders.filter(folder => folder.parentId === parentId);
    const exact = siblings.filter(folder => folder.name === name
      || (depth === 0 && folder.role === "inbox" && name.toLowerCase() === "inbox"));
    const matches = exact.length > 0 ? exact : siblings.filter(folder => urlName(folder.name) === name);
    if (matches.length === 0) return { missing: true };
    if (matches.length > 1) return { ambiguousAt: depth };
    found = matches[0];
    parentId = found.id;
  }
  return found === undefined ? { missing: true } : { folder: found };
}

/** A folder name as Fastmail's address bar writes it: each space as `_`. */
export function urlName(name: string): string {
  return name.replace(/ /g, "_");
}
