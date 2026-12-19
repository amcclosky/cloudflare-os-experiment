// The changes a session can make to the mailbox, as the kit's action set: what each one records
// when it is submitted, how it is described to the approver, how it is applied, and how a pending
// one changes what reads show (`foldEmail`, `foldFolders`).
//
// Every message change names the messages it changes when it is submitted, so mail that arrives
// later is never swept in. Every apply is idempotent (a keyword set, a folder added or removed),
// except creating a folder or a draft's message, which looks first for what an earlier attempt
// made, and sending, which is claimed before it goes out and so never sent twice.

import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import {
  ActionApplyError, ActionOutcomeUnknownError, defineActions, type ActionPresentation, type JournalEntry,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { emailObject, type Letter, type LetterAddress } from "./compose.js";
import type { JmapConnection } from "./connection.js";
import { readFolders, type Folder } from "./folders.js";
import { SUBMISSION_CAPABILITY, jmapRequest, jmapUpload } from "./jmap.js";
import { isProvisionalDraft, type Outbox } from "./outbox.js";

/** What every action is applied through. */
export type ActionHost = {
  connection: JmapConnection;
  /** Created folders' provisional IDs, and Fastmail's once they exist. */
  folders: ProvisionalIds<string>;
  /** The drafts and sent mail this binding composed. */
  outbox: Outbox;
  /** Files the caller attached, kept until their letter is created. */
  files: ActionFileStore;
  /** Every file handle a pending action still names, on any branch. */
  referencedFiles(): Set<string>;
};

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

/** Sending a letter, made new or from a draft (`draftId`), which sending then removes. */
export type Send = { letter: Letter; sendAt: string | null; draftId: string | null };
/** Making a draft's message: its first, or its next once the draft changes. */
export type DraftWrite = { draftId: string; letter: Letter };
export type DraftDelete = { draftId: string; subject: string };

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
  send: Send;
  draftCreate: DraftWrite;
  draftUpdate: DraftWrite;
  draftDelete: DraftDelete;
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

// -- Letters ----------------------------------------------------------------------------------

function formatAddress(address: LetterAddress): string {
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

function describeLetter(letter: Letter, intro: string, title: string, sendAt: string | null): ActionPresentation {
  const builder = buildDescription(intro)
    .inline("From", formatAddress(letter.from))
    .list("To", letter.to.map(formatAddress));
  if (letter.cc.length > 0) builder.list("Cc", letter.cc.map(formatAddress));
  if (letter.bcc.length > 0) builder.list("Bcc", letter.bcc.map(formatAddress));
  if (letter.replyTo.length > 0) builder.list("Reply-To", letter.replyTo.map(formatAddress));
  builder.inline("Subject", letter.subject || "(no subject)");
  if (sendAt !== null) builder.inline("Send at", sendAt);
  builder.verbatim("Body", letter.text);
  if (letter.html !== null) builder.verbatim("HTML body", letter.html, "html");
  for (const part of letter.parts) {
    builder.file(part.disposition === "inline" ? "Inline image" : "Attachment", {
      name: part.name ?? "(unnamed)", mediaType: part.type, size: part.size,
      ...("file" in part ? { sha256: part.file.digest, origin: "agent" as const } : { origin: "provider" as const }),
    });
  }
  return { title: sanitizeTitle(title), ...builder.finish(), implementsRevert: false };
}

/** One `Email/set` call, its response. */
async function setEmails(host: ActionHost, args: Record<string, unknown>) {
  const results = await host.connection.request(accountId => [["Email/set", { accountId, ...args }, "s"]]);
  return results.get("s") as {
    created?: Record<string, { id: string }> | null;
    notCreated?: Record<string, { type?: string; description?: string }> | null;
    notDestroyed?: Record<string, { type?: string }> | null;
  };
}

/** The folder with `role`, or a refusal saying there is none. */
async function roleFolder(host: ActionHost, role: string): Promise<string> {
  const folder = (await readFolders(host.connection)).find(each => each.role === role);
  if (folder === undefined) throw new ActionApplyError(`This Fastmail account has no ${role} folder.`);
  return folder.id;
}

/** Uploads a letter's files, returning each file part's blob by its key. */
async function uploadFiles(host: ActionHost, letter: Letter): Promise<Map<string, string>> {
  const blobs = new Map<string, string>();
  for (const part of letter.parts) {
    if (!("file" in part)) continue;
    const bytes = await host.files.read(part.file);
    blobs.set(part.key, await host.connection.run(endpoint => jmapUpload(endpoint, bytes, part.type)));
  }
  return blobs;
}

/** The message carrying `messageId`, if Fastmail has one: an earlier attempt's, whose reply was lost. */
async function findByMessageId(host: ActionHost, messageId: string): Promise<string | undefined> {
  const results = await host.connection.request(accountId => [
    ["Email/query", { accountId, filter: { header: ["Message-ID", `<${messageId}>`] } }, "q"],
  ]);
  return (results.get("q") as { ids: string[] }).ids[0];
}

/** Makes a draft's message from its letter and drops the one it replaces. */
async function writeDraft(host: ActionHost, write: DraftWrite): Promise<void> {
  const previous = host.outbox.current(write.draftId);
  let emailId = await findByMessageId(host, write.letter.messageId);
  let blobs: Map<string, string> | undefined;
  if (emailId === undefined) {
    const drafts = await roleFolder(host, "drafts");
    blobs = await uploadFiles(host, write.letter);
    const result = await setEmails(host, {
      create: { d: emailObject(write.letter, { [drafts]: true }, { $draft: true, $seen: true }, blobs) },
    });
    emailId = result.created?.d?.id;
    if (emailId === undefined) {
      const error = result.notCreated?.d;
      throw new ActionApplyError(`Fastmail refused to save the draft (${error?.type ?? "serverFail"}${error?.description ? `: ${error.description}` : ""}).`);
    }
  }
  // Fastmail stores a blob once by its content, so an attachment keeps its blob in the new message.
  const keys = Object.fromEntries(write.letter.parts.map(part => ["file" in part ? blobs?.get(part.key) : part.blobId, part.key])
    .filter((entry): entry is [string, string] => entry[0] !== undefined));
  host.outbox.moveDraft(write.draftId, emailId, {
    source: write.letter.source, note: write.letter.note, keys,
    forwarded: write.letter.parts.flatMap(part => "blobId" in part && part.forwarded ? [part.blobId] : []),
  });
  // The draft may have been deleted in Fastmail meanwhile, which leaves nothing to drop.
  if (previous !== null && previous !== emailId) await setEmails(host, { destroy: [previous] });
}

/**
 * Sends a letter: creates its message in Drafts, submits it, which moves it to Sent, and drops the
 * draft it was sent from. Any failure once Fastmail was asked to send is an unknown outcome.
 */
async function sendLetter(host: ActionHost, send: Send): Promise<void> {
  const { letter } = send;
  const [drafts, sent] = [await roleFolder(host, "drafts"), await roleFolder(host, "sent")];
  const blobs = await uploadFiles(host, letter);
  const previous = send.draftId === null ? null : host.outbox.current(send.draftId);
  const recipients = [...letter.to, ...letter.cc, ...letter.bcc]
    .filter((address, index, all) => all.findIndex(each => each.email.toLowerCase() === address.email.toLowerCase()) === index);
  // A send due within the next minute goes now.
  const hold = send.sendAt !== null && Date.parse(send.sendAt) > Date.now() + 60_000;
  let results: Map<string, Record<string, unknown>>;
  try {
    results = await host.connection.run(endpoint => jmapRequest(endpoint, [
      ["Email/set", {
        accountId: endpoint.accountId,
        create: { m: emailObject(letter, { [drafts]: true }, { $draft: true, $seen: true }, blobs) },
      }, "c"],
      ["EmailSubmission/set", {
        accountId: endpoint.accountId,
        create: { s: {
          identityId: letter.identityId, emailId: "#m",
          envelope: {
            mailFrom: { email: letter.from.email, parameters: hold ? { HOLDUNTIL: send.sendAt } : null },
            rcptTo: recipients.map(address => ({ email: address.email, parameters: null })),
          },
        } },
        onSuccessUpdateEmail: { "#s": {
          [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, "keywords/$draft": null,
        } },
      }, "s"],
      ...(previous === null ? [] : [["Email/set", { accountId: endpoint.accountId, destroy: [previous] }, "d"] as const]),
    ] as [string, Record<string, unknown>, string][], [SUBMISSION_CAPABILITY]));
  } catch (error) {
    throw new ActionOutcomeUnknownError("Fastmail was asked to send this email, and its answer was lost, "
      + "so it may have been sent. Check Sent before sending it again.", { cause: error });
  }
  const created = results.get("c") as { created?: Record<string, { id: string }> | null; notCreated?: Record<string, { type?: string; description?: string }> | null };
  const submitted = results.get("s") as { created?: Record<string, unknown> | null; notCreated?: Record<string, { type?: string; description?: string }> | null };
  const emailId = created.created?.m?.id;
  if (emailId === undefined) {
    const error = created.notCreated?.m;
    throw new ActionApplyError(`Fastmail refused the email, so nothing was sent (${error?.type ?? "serverFail"}${error?.description ? `: ${error.description}` : ""}).`);
  }
  if (!submitted.created?.s) {
    const error = submitted.notCreated?.s;
    // Not sent: the message Fastmail kept for it is dropped again.
    await setEmails(host, { destroy: [emailId] }).catch(() => undefined);
    throw new ActionApplyError(`Fastmail refused to send the email (${error?.type ?? "serverFail"}${error?.description ? `: ${error.description}` : ""}).`);
  }
  host.outbox.delivered(letter.messageId, emailId);
  if (send.draftId !== null) host.outbox.forgetDraft(send.draftId);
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
  send: {
    kind: { tag: "send", label: "Send mail" },
    // Rule 2: sends mail as the user to people outside the bound mailbox.
    autoApprovable: false,
    delivery: "continue-with-simulation",
    // Never sent twice: a crash mid-send is reported as possibly sent, not retried.
    claimBeforeApply: true,
    describe: send => describeLetter(send.letter, send.draftId === null ? "Sends this email." : "Sends this draft.",
      `Send email: ${send.letter.subject || "(no subject)"}`, send.sendAt),
    dependsOn: send => send.draftId !== null && isProvisionalDraft(send.draftId) ? [send.draftId] : [],
    apply: async (send, host) => await sendLetter(host, send),
  },
  draftCreate: {
    kind: { tag: "draftCreate", label: "Create drafts" },
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: write => describeLetter(write.letter, "Saves this draft in Drafts.", "Create a Fastmail draft", null),
    provides: write => [write.draftId],
    apply: async (write, host) => await writeDraft(host, write),
  },
  draftUpdate: {
    kind: { tag: "draftUpdate", label: "Edit drafts" },
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: write => describeLetter(write.letter, "Replaces the draft with this version.", "Edit a Fastmail draft", null),
    dependsOn: write => isProvisionalDraft(write.draftId) ? [write.draftId] : [],
    apply: async (write, host) => await writeDraft(host, write),
  },
  draftDelete: {
    kind: { tag: "draftDelete", label: "Delete drafts" },
    // Rule 1, kept true by the repository maintainer's decision, as upstream keeps Gmail's draft
    // delete: a draft was never sent, and deleting one is routine upkeep.
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: remove => ({
      title: "Delete a Fastmail draft",
      ...buildDescription("Deletes a draft without sending it.").inline("Subject", remove.subject || "(no subject)").finish(),
      implementsRevert: false,
    }),
    dependsOn: remove => isProvisionalDraft(remove.draftId) ? [remove.draftId] : [],
    apply: async (remove, host) => {
      const current = host.outbox.current(remove.draftId);
      if (current !== null) {
        const error = (await setEmails(host, { destroy: [current] })).notDestroyed?.[current];
        if (error && error.type !== "notFound") {
          throw new ActionApplyError(`Fastmail refused to delete the draft (${error.type ?? "serverFail"}).`);
        }
      }
      host.outbox.forgetDraft(remove.draftId);
    },
  },
}, {
  // Fenced to the JMAP account pinned at connect, which a reconnect must keep (see
  // `FastmailAccount.submitToken`), so pending changes survive a reconnect to the same mailbox.
  fence: "authority",
  isResolvedReference: (host, ref) => isProvisionalDraft(ref) ? host.outbox.current(ref) !== null : host.folders.isResolved(ref),
  // A file nothing pending names any more is dropped, a capture still being submitted spared.
  afterResolve: host => host.files.pruneUnreferenced(host.referencedFiles(), Date.now() - 10 * 60 * 1000),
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
