// The changes a session can make to the mailbox, as the kit's action set: what each one records
// when it is submitted, how it is described to the approver, how it is applied, and how a pending
// one changes what reads show (`foldEmail`, `foldFolders`).
//
// Every message change names the messages it changes when it is submitted, so mail that arrives
// later is never swept in. Every apply is idempotent (a keyword set, a folder added or removed),
// except creating a folder, which looks for a folder it made on an earlier attempt first.

import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionApplyError, defineActions, type ActionPresentation, type JournalEntry, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import type { JmapConnection } from "./connection.js";
import { readFolders, type Folder } from "./folders.js";

/** What every action is applied through: the connection's token and created folders' IDs. */
export type ActionHost = { connection: JmapConnection; folders: ProvisionalIds<string> };

/** The ID a folder created by a pending action has until Fastmail gives it one. */
const PROVISIONAL_FOLDER = /^new-folder-\d+$/;

/** Whether `id` names a folder a pending action creates (resolved or not), not one of Fastmail's. */
export function isProvisionalFolder(id: string): boolean {
  return PROVISIONAL_FOLDER.test(id);
}

/** Formats the provisional ID of a created folder. */
export function provisionalFolderId(sequence: number): string {
  return `new-folder-${sequence}`;
}

/** The messages a change applies to, fixed when it was submitted, and what the approver sees of them. */
type EmailTargets = {
  emailIds: string[];
  /** Each message's subject and sender, in `emailIds` order, for the description. */
  summaries: string[];
};

/**
 * A change of which folders messages are in: `add` the one folder they join, or null, and
 * `remove` the folders they leave, or `"all"` for every folder but `add`.
 */
export type FolderChange = EmailTargets & {
  operation: "archive" | "trash" | "move" | "add" | "remove";
  add: string | null;
  remove: string[] | "all";
  /** The folders' names when submitted, by ID, for the description. */
  folderNames: Record<string, string>;
};

/** Setting or clearing one keyword on messages. */
export type KeywordChange = EmailTargets & { set: boolean };

export type FolderCreate = { ref: string; name: string; parentId: string | null; parentPath: string | null };
export type FolderRename = { folderId: string; name: string; oldName: string };
export type FolderDelete = { folderId: string; name: string };

/** Every action, by the name its definition is declared under. Stored records resolve by it. */
export type Actions = {
  archive: FolderChange;
  trash: FolderChange;
  file: FolderChange;
  markRead: KeywordChange;
  flag: KeywordChange;
  folderCreate: FolderCreate;
  folderRename: FolderRename;
  folderDelete: FolderDelete;
};

export type PendingAction = JournalEntry<TaggedAction<Actions>>;

const KEYWORD = { markRead: "$seen", flag: "$flagged" } as const;

const FOLDER_VERBS: Record<FolderChange["operation"], string> = {
  archive: "Archive",
  trash: "Move to Trash",
  move: "Move",
  add: "Add to a folder",
  remove: "Remove from a folder",
};

function messages(count: number): string {
  return count === 1 ? "1 Fastmail message" : `${count} Fastmail messages`;
}

function describeFolderChange(change: FolderChange): ActionPresentation {
  const name = (id: string) => change.folderNames[id] ?? id;
  const builder = buildDescription(change.operation === "trash"
    ? "Moves messages to the Trash folder, out of every other folder."
    : change.operation === "archive"
      ? "Moves messages to the Archive folder."
      : change.operation === "move"
        ? "Moves messages into one folder, out of every other."
        : change.operation === "add"
          ? "Puts messages in one more folder, keeping the folders they are in."
          : "Takes messages out of one folder.");
  if (change.add !== null) builder.inline(change.operation === "add" ? "Folder" : "To", name(change.add));
  if (Array.isArray(change.remove) && change.remove.length > 0) {
    builder.inline(change.operation === "remove" ? "Folder" : "From", change.remove.map(name).join(", "));
  }
  return {
    title: `${FOLDER_VERBS[change.operation]}: ${messages(change.emailIds.length)}`,
    ...builder.list("Messages", change.summaries).finish(),
    implementsRevert: false,
  };
}

function describeKeywordChange(kind: keyof typeof KEYWORD, change: KeywordChange): ActionPresentation {
  const verb = kind === "markRead" ? (change.set ? "Mark read" : "Mark unread") : (change.set ? "Flag" : "Unflag");
  return {
    title: `${verb}: ${messages(change.emailIds.length)}`,
    ...buildDescription(`${verb} these messages.`).list("Messages", change.summaries).finish(),
    implementsRevert: false,
  };
}

/** A JSON pointer segment (RFC 6901), as a JMAP patch key names one (RFC 8620 §5.3). */
function segment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * Applies one `Email/set` update to every message of a change. A message deleted since is left
 * alone; any other refusal fails the action for good, since applying it again changes nothing.
 */
async function updateEmails(host: ActionHost, emailIds: string[], patch: Record<string, unknown>): Promise<void> {
  const results = await host.connection.request(accountId => [
    ["Email/set", { accountId, update: Object.fromEntries(emailIds.map(id => [id, patch])) }, "s"],
  ]);
  const notUpdated = (results.get("s") as { notUpdated?: Record<string, { type?: string }> | null }).notUpdated ?? {};
  const refused = Object.values(notUpdated).map(error => error.type ?? "serverFail")
    .filter(type => type !== "notFound");
  if (refused.length > 0) {
    throw new ActionApplyError(
      `Fastmail refused to change ${refused.length} of the messages (${[...new Set(refused)].join(", ")}).`);
  }
}

/** The patch that moves one message as `change` says, with every folder ID resolved. */
function folderPatch(host: ActionHost, change: FolderChange): Record<string, unknown> {
  const add = change.add === null ? null : host.folders.requireResolved(change.add);
  if (change.remove === "all") return { mailboxIds: { [add!]: true } };
  const patch: Record<string, unknown> = {};
  for (const id of change.remove) patch[`mailboxIds/${segment(host.folders.requireResolved(id))}`] = null;
  if (add !== null) patch[`mailboxIds/${segment(add)}`] = true;
  return patch;
}

function folderRefs(change: FolderChange): string[] {
  return [...(change.add === null ? [] : [change.add]), ...(change.remove === "all" ? [] : change.remove)]
    .filter(isProvisionalFolder);
}

function folderChange(kind: "archive" | "trash" | "file", label: string) {
  return {
    kind: { tag: kind, label },
    // Every folder change is undone by another in Fastmail. Trash is rule 1 (it removes content),
    // kept true by the repository maintainer's decision, as upstream keeps Gmail's trash.
    autoApprovable: true,
    delivery: "continue-with-simulation" as const,
    describe: describeFolderChange,
    dependsOn: folderRefs,
    apply: async (change: FolderChange, host: ActionHost) =>
      await updateEmails(host, change.emailIds, folderPatch(host, change)),
  };
}

function keywordChange(kind: keyof typeof KEYWORD, label: string) {
  return {
    kind: { tag: kind, label },
    autoApprovable: true,
    delivery: "continue-with-simulation" as const,
    describe: (change: KeywordChange) => describeKeywordChange(kind, change),
    apply: async (change: KeywordChange, host: ActionHost) =>
      await updateEmails(host, change.emailIds, { [`keywords/${KEYWORD[kind]}`]: change.set ? true : null }),
  };
}

/** One `Mailbox/set` call; returns its response. */
async function setMailbox(host: ActionHost, args: Record<string, unknown>) {
  const results = await host.connection.request(accountId => [["Mailbox/set", { accountId, ...args }, "s"]]);
  return results.get("s") as {
    created?: Record<string, { id: string }> | null;
    notCreated?: Record<string, { type?: string }> | null;
    notUpdated?: Record<string, { type?: string }> | null;
    notDestroyed?: Record<string, { type?: string }> | null;
  };
}

/** The folder named `name` directly inside `parentId`, if there is one. */
function sibling(folders: readonly Folder[], parentId: string | null, name: string): Folder | undefined {
  return folders.find(folder => folder.parentId === parentId && folder.name === name);
}

export const DECLARED_ACTIONS = defineActions<ActionHost, Actions>({
  archive: folderChange("archive", "Archive mail"),
  trash: folderChange("trash", "Move mail to Trash"),
  file: folderChange("file", "Move mail between folders"),
  markRead: keywordChange("markRead", "Mark mail read or unread"),
  flag: keywordChange("flag", "Flag mail"),
  folderCreate: {
    kind: { tag: "folderCreate", label: "Create folders" },
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: create => ({
      title: "Create a Fastmail folder",
      ...buildDescription("Creates a folder.")
        .inline("Name", create.name)
        .inline("Inside", create.parentPath ?? "(top level)")
        .finish(),
      implementsRevert: false,
    }),
    provides: create => [create.ref],
    dependsOn: create => create.parentId !== null && isProvisionalFolder(create.parentId) ? [create.parentId] : [],
    apply: async (create, host) => {
      const parentId = create.parentId === null ? null : host.folders.requireResolved(create.parentId);
      // An earlier attempt whose reply was lost may have made it already.
      const made = sibling(await readFolders(host.connection), parentId, create.name);
      if (made !== undefined) {
        host.folders.bind(create.ref, made.id);
        return;
      }
      const result = await setMailbox(host, { create: { c: { name: create.name, parentId } } });
      const id = result.created?.c?.id;
      if (id === undefined) {
        throw new ActionApplyError(`Fastmail refused to create the folder (${result.notCreated?.c?.type ?? "serverFail"}).`);
      }
      host.folders.bind(create.ref, id);
    },
  },
  folderRename: {
    kind: { tag: "folderRename", label: "Rename folders" },
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: rename => ({
      title: "Rename a Fastmail folder",
      ...buildDescription("Renames a folder.").inline("Current name", rename.oldName).inline("New name", rename.name).finish(),
      implementsRevert: false,
    }),
    dependsOn: rename => isProvisionalFolder(rename.folderId) ? [rename.folderId] : [],
    apply: async (rename, host) => {
      const id = host.folders.requireResolved(rename.folderId);
      const error = (await setMailbox(host, { update: { [id]: { name: rename.name } } })).notUpdated?.[id];
      if (error) throw new ActionApplyError(`Fastmail refused to rename the folder (${error.type ?? "serverFail"}).`);
    },
  },
  folderDelete: {
    kind: { tag: "folderDelete", label: "Delete folders" },
    // Rule 1, kept true by the repository maintainer's decision, as upstream keeps Gmail's label
    // delete: only an empty folder is deleted, so no message goes with it.
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: remove => ({
      title: "Delete a Fastmail folder",
      ...buildDescription("Deletes an empty folder.").inline("Folder", remove.name).finish(),
      implementsRevert: false,
    }),
    dependsOn: remove => isProvisionalFolder(remove.folderId) ? [remove.folderId] : [],
    apply: async (remove, host) => {
      const id = host.folders.requireResolved(remove.folderId);
      // Never takes messages with it: Fastmail refuses to delete a folder that still holds some.
      const error = (await setMailbox(host, { destroy: [id], onDestroyRemoveEmails: false })).notDestroyed?.[id];
      if (error && error.type !== "notFound") {
        throw new ActionApplyError(error.type === "mailboxHasEmail" || error.type === "mailboxHasChild"
          ? "The folder is no longer empty, so Fastmail kept it."
          : `Fastmail refused to delete the folder (${error.type ?? "serverFail"}).`);
      }
    },
  },
}, {
  // Fenced to the JMAP account pinned at connect, which a reconnect must keep (see
  // `FastmailAccount.submitToken`), so pending changes survive a reconnect to the same mailbox.
  fence: "authority",
  isResolvedReference: (host, ref) => host.folders.isResolved(ref),
  vendorId: "fastmail",
});

// -- Simulation -------------------------------------------------------------------------------

/** What a message change reads and writes of a message. */
export type FoldableEmail = { id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean> };

/**
 * `email` as the pending changes leave it, in their order. Returns `email` itself when none
 * touches it. `resolve` maps a created folder's provisional ID to Fastmail's once it has one.
 */
export function foldEmail<E extends FoldableEmail>(
  email: E, pending: readonly PendingAction[], resolve: (id: string) => string,
): E {
  let folded = email;
  for (const { action } of pending) {
    const { kind, payload } = action;
    if (!("emailIds" in payload) || !payload.emailIds.includes(email.id)) continue;
    if (kind === "markRead" || kind === "flag") {
      const keywords = { ...folded.keywords };
      if ((payload as KeywordChange).set) keywords[KEYWORD[kind]] = true;
      else delete keywords[KEYWORD[kind]];
      folded = { ...folded, keywords };
    } else {
      const change = payload as FolderChange;
      const mailboxIds: Record<string, boolean> = change.remove === "all" ? {} : { ...folded.mailboxIds };
      if (change.remove !== "all") for (const id of change.remove) delete mailboxIds[resolve(id)];
      if (change.add !== null) mailboxIds[resolve(change.add)] = true;
      folded = { ...folded, mailboxIds };
    }
  }
  return folded;
}

/** Every message a pending change touches. */
export function pendingEmailIds(pending: readonly PendingAction[]): string[] {
  return [...new Set(pending.flatMap(({ action }) => "emailIds" in action.payload ? action.payload.emailIds : []))];
}

/**
 * The folders as the pending folder changes leave them: created ones under their provisional ID
 * until Fastmail has them, renamed ones renamed, deleted ones gone. Counts are Fastmail's.
 */
export function foldFolders(
  folders: readonly Folder[], pending: readonly PendingAction[], resolve: (id: string) => string,
): Folder[] {
  let folded = [...folders];
  for (const { action } of pending) {
    if (action.kind === "folderCreate") {
      const create = action.payload;
      // Once applied, Fastmail lists it under its own ID.
      if (folded.some(folder => folder.id === resolve(create.ref))) continue;
      folded.push({
        id: create.ref, name: create.name,
        parentId: create.parentId === null ? null : resolve(create.parentId),
        role: null, totalEmails: 0, unreadEmails: 0,
      });
    } else if (action.kind === "folderRename") {
      const id = resolve(action.payload.folderId);
      const name = action.payload.name;
      folded = folded.map(folder => folder.id === id ? { ...folder, name } : folder);
    } else if (action.kind === "folderDelete") {
      const id = resolve(action.payload.folderId);
      folded = folded.filter(folder => folder.id !== id);
    }
  }
  return folded;
}
