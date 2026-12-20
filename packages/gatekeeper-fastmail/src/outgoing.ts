// Sending and drafts as a session offers them: composing a letter from what the caller gave
// (`compose.ts` works out its parts), submitting it, and reading drafts and sent mail as the
// session's pending changes leave them.
//
// A draft is read from the pending action that last wrote it, or, once that applied, from the
// Fastmail message that holds it, with what the binding kept of it (`Outbox.extras`). A message
// sent and not yet delivered is read from its pending send.

import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ArrayCursor } from "@gadgets/gatekeeper-kit/cursors";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type { PendingAction } from "./actions.js";
import {
  MAX_FILE_BYTES, MAX_LETTER_ATTACHMENT_BYTES, attachmentBytes, dedupe, forwardBody, newMessageId, parseRecipient,
  parseRecipients, prefixed, replyRecipients, replyThreading, type Letter, type LetterAddress, type LetterPart,
  type SourceMessage,
} from "./compose.js";
import { SUBMISSION_CAPABILITY, jmapDownload, jmapRequest } from "./jmap.js";
import { EmailImpl, ThreadImpl, addresses, type JmapAddress, type MailboxContext } from "./session.js";
import type {
  Cursor, EmailAddress, EmailContent, FastmailAttachment, FastmailAttachmentEntry, FastmailAttachmentInfo,
  FastmailAttachmentInput, FastmailComposeOptions, FastmailDraft, FastmailDraftAttachment,
  FastmailDraftAttachmentEntry, FastmailDraftEntry, FastmailDraftInfo, FastmailDraftInput, FastmailDraftPatch,
  FastmailEmail, FastmailEmailInfo, FastmailHeader, FastmailPdfText, FastmailReplyOptions, FastmailSendOptions,
  FastmailSentEmailId, FastmailThread,
} from "./types.js";

/** Drafts a whole-mailbox listing reads from the Drafts folder, newest first. */
const MAX_LISTED_DRAFTS = 500;

// -- Identities -------------------------------------------------------------------------------

/** A Fastmail identity (RFC 8621 §6): an address the mailbox sends as. */
type Identity = { id: string; email: string; name?: string; replyTo?: JmapAddress[] | null; bcc?: JmapAddress[] | null };

/** What sending as the mailbox can use: its identities, empty without the submission scope. */
type Sender = { username: string; canSend: boolean; maxDelayedSend: number; identities: Identity[] };

async function sender(context: MailboxContext): Promise<Sender> {
  return await context.run(async (endpoint, mailbox) => {
    const canSend = mailbox.capabilities.includes(SUBMISSION_CAPABILITY);
    const identities = canSend
      ? ((await jmapRequest(endpoint, [["Identity/get", { accountId: endpoint.accountId, ids: null }, "i"]],
        [SUBMISSION_CAPABILITY])).get("i") as { list: Identity[] }).list
      : [];
    return { username: mailbox.username, canSend, maxDelayedSend: mailbox.maxDelayedSend, identities };
  });
}

function cannotSend(): Error {
  return new Error("This Fastmail connection can't send mail: its token has no permission to send. "
    + "Reconnect Fastmail with a token that can send mail.");
}

/** The mailbox's own addresses, lowercased: its login and every identity that names one address. */
function ownAddresses(sending: Sender): Set<string> {
  return new Set([sending.username, ...sending.identities.map(identity => identity.email)]
    .filter(address => !address.includes("*")).map(address => address.toLowerCase()));
}

/**
 * The identity to send from `from` as, and the address it sends from: an identity of that
 * address, or a wildcard one (`*@example.com`) of its domain. Without `from`, the mailbox's own.
 * Without the submission scope, `from` must be the mailbox's own address.
 */
function identityFor(sending: Sender, from: string | undefined): { identity: Identity; address: LetterAddress } {
  const wanted = (from === undefined ? sending.username : parseRecipient(from).email).toLowerCase();
  if (!sending.canSend) {
    if (wanted !== sending.username.toLowerCase()) throw cannotSend();
    return { identity: { id: "", email: sending.username }, address: { email: sending.username } };
  }
  const domain = wanted.split("@")[1];
  const identity = sending.identities.find(each => each.email.toLowerCase() === wanted)
    ?? sending.identities.find(each => each.email.toLowerCase() === `*@${domain}`)
    ?? (from === undefined ? sending.identities[0] : undefined);
  if (identity === undefined) {
    throw new Error(`This Fastmail mailbox can't send as ${from}: use an address listSendAsAddresses() returns.`);
  }
  const email = identity.email.includes("*") ? wanted : identity.email;
  return { identity, address: identity.name ? { email, name: identity.name } : { email } };
}

function letterAddresses(list: JmapAddress[] | null | undefined): LetterAddress[] {
  return addresses(list).map(entry => entry.name ? { email: entry.address, name: entry.name } : { email: entry.address });
}

// -- Letters ----------------------------------------------------------------------------------

/** What a letter holds that the caller chooses. */
type LetterFields = {
  from: string | undefined;
  to: LetterAddress[];
  cc: LetterAddress[];
  bcc: LetterAddress[];
  subject: string;
  text: string;
  html: string | null;
  parts: LetterPart[];
  threading: Pick<Letter, "inReplyTo" | "references">;
  source: Letter["source"];
  note: Letter["note"];
};

function subjectLine(subject: string): string {
  if (/[\r\n]/.test(subject)) throw new Error("A subject can't hold a line break.");
  return subject;
}

/** A letter from the sender's identity and `fields`, with a new Message-ID. */
function letterFrom(sending: Sender, fields: LetterFields): Letter {
  const { identity, address } = identityFor(sending, fields.from);
  const bcc = dedupe([...fields.bcc, ...letterAddresses(identity.bcc)]);
  return {
    messageId: newMessageId(address),
    identityId: identity.id,
    from: address,
    replyTo: letterAddresses(identity.replyTo),
    to: fields.to, cc: fields.cc, bcc,
    subject: subjectLine(fields.subject),
    text: fields.text,
    html: fields.html,
    ...fields.threading,
    parts: fields.parts,
    source: fields.source,
    note: fields.note,
    updatedAt: new Date().toISOString(),
  };
}

function requireRecipient(letter: Pick<Letter, "to" | "cc" | "bcc">): void {
  if (letter.to.length + letter.cc.length + letter.bcc.length === 0) {
    throw new Error("An email needs at least one recipient in to, cc or bcc.");
  }
}

/**
 * Keeps the caller's files until their letter is created, checked against the limits first.
 * @param existing The bytes the letter's other attachments already hold.
 */
async function captureFiles(
  context: MailboxContext, inputs: readonly FastmailAttachmentInput[] | undefined, existing: number,
): Promise<LetterPart[]> {
  const files = inputs ?? [];
  let total = existing;
  for (const input of files) {
    if (input.filename.trim() === "" || [...input.filename].some(char => "/\\".includes(char) || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
      throw new Error(`An attachment's filename can't be empty or hold a path separator or control character: ${JSON.stringify(input.filename)}.`);
    }
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(input.mimeType) || /^multipart\//i.test(input.mimeType)) {
      throw new Error(`An attachment needs a single media type, such as application/pdf, not ${JSON.stringify(input.mimeType)}.`);
    }
    if (input.content.byteLength > MAX_FILE_BYTES) {
      throw new Error(`${input.filename} is ${input.content.byteLength} bytes; an attachment may hold up to 10 MiB.`);
    }
    total += input.content.byteLength;
  }
  if (total > MAX_LETTER_ATTACHMENT_BYTES) {
    throw new Error(`The attachments add up to ${total} bytes; Fastmail sends up to 50 MB of them in one email.`);
  }
  const parts: LetterPart[] = [];
  for (const input of files) {
    const file = await context.files.capture(new Uint8Array(input.content));
    parts.push({
      key: crypto.randomUUID(), name: input.filename, type: input.mimeType.toLowerCase(), size: file.size,
      disposition: "attachment", cid: null, file,
    });
  }
  return parts;
}

/**
 * The time a send is held until, as JMAP's UTCDate, or null to send it now: a time within the
 * next minute sends it now.
 * @throws For a time in the past, or further ahead than Fastmail allows.
 */
function sendTime(sending: Sender, sendAt: string | undefined): string | null {
  if (sendAt === undefined) return null;
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(sendAt) ? Date.parse(sendAt) : Number.NaN;
  if (Number.isNaN(ms)) {
    throw new Error(`sendAt must be an ISO 8601 timestamp with a time zone, such as 2026-12-24T09:00:00-05:00, not ${JSON.stringify(sendAt)}.`);
  }
  const now = Date.now();
  if (ms < now - 60_000) throw new Error("sendAt is in the past.");
  if (ms <= now + 60_000) return null;
  if (ms > now + sending.maxDelayedSend * 1000) {
    throw new Error(sending.maxDelayedSend === 0
      ? "This Fastmail account doesn't offer sending later."
      : `Fastmail sends at most ${Math.floor(sending.maxDelayedSend / 86_400)} days ahead.`);
  }
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
}

/** Submits a send, and returns the ID it is read by. */
async function submitSend(
  context: MailboxContext, sending: Sender, letter: Letter, options: FastmailSendOptions | undefined,
  draftId: string | null,
): Promise<FastmailSentEmailId> {
  if (!sending.canSend) throw cannotSend();
  requireRecipient(letter);
  const sendAt = sendTime(sending, options?.sendAt);
  // Recorded first: an approval may apply the send before `submit` returns.
  context.outbox.sending(letter.messageId);
  await context.submit("send", { letter, sendAt, draftId });
  return letter.messageId;
}

// -- Replies and forwards ---------------------------------------------------------------------

const SOURCE_PROPERTIES = [
  "id", "threadId", "messageId", "references", "from", "replyTo", "to", "cc", "subject", "sentAt", "receivedAt",
  "textBody", "htmlBody", "bodyValues", "attachments",
];

/** What a reply or forward needs of `email`, which the connection must see. */
async function readSource(email: EmailImpl): Promise<SourceMessage> {
  const found = await email.read(SOURCE_PROPERTIES, {
    fetchTextBodyValues: true, fetchHTMLBodyValues: true,
    bodyProperties: ["partId", "blobId", "size", "name", "type", "disposition", "cid"],
  });
  const values = (found.bodyValues ?? {}) as Record<string, { value: string }>;
  const join = (parts: unknown, type: string) => {
    const texts = ((parts ?? []) as { partId?: string; type?: string }[])
      .filter(part => part.type === type && part.partId).flatMap(part => values[part.partId!]?.value ?? []);
    return texts.length > 0 ? texts.join("\n") : null;
  };
  type Part = { blobId?: string | null; name?: string | null; type?: string; size?: number; disposition?: string | null; cid?: string | null };
  return {
    emailId: found.id,
    threadId: found.threadId,
    messageId: (found.messageId as string[] | null | undefined)?.[0] ?? null,
    references: (found.references as string[] | null | undefined) ?? [],
    from: letterAddresses(found.from),
    replyTo: letterAddresses(found.replyTo),
    to: letterAddresses(found.to),
    cc: letterAddresses(found.cc),
    subject: found.subject ?? "",
    sentAt: found.sentAt ?? null,
    receivedAt: found.receivedAt,
    text: join(found.textBody, "text/plain"),
    html: join(found.htmlBody, "text/html"),
    parts: ((found.attachments ?? []) as Part[]).flatMap(part => part.blobId ? [{
      blobId: part.blobId, name: part.name ?? null, type: part.type ?? "application/octet-stream",
      size: part.size ?? 0, disposition: part.disposition ?? null, cid: part.cid ?? null,
    }] : []),
  };
}

/** The letter of a reply to `email`. */
async function replyLetter(
  context: MailboxContext, sending: Sender, email: EmailImpl, all: boolean, body: string,
  options: FastmailReplyOptions | undefined,
): Promise<Letter> {
  const source = await readSource(email);
  const given = options?.to !== undefined || options?.cc !== undefined || options?.bcc !== undefined;
  const worked = given
    ? { to: parseRecipients(options?.to), cc: parseRecipients(options?.cc) }
    : replyRecipients(source, all, ownAddresses(sending));
  const bcc = given ? parseRecipients(options?.bcc) : [];
  requireRecipient({ ...worked, bcc });
  return letterFrom(sending, {
    from: options?.from, ...worked, bcc,
    subject: prefixed("Re:", source.subject), text: body, html: options?.html ?? null,
    parts: await captureFiles(context, options?.attachments, 0),
    threading: replyThreading(source),
    source: { kind: "reply", emailId: source.emailId, threadId: source.threadId },
    note: null,
  });
}

/** A forwarded original's attachments, as parts of the forward. */
function forwardedParts(source: SourceMessage): LetterPart[] {
  return source.parts.map(part => ({
    key: part.blobId, name: part.name, type: part.type, size: part.size,
    disposition: part.disposition === "inline" ? "inline" : "attachment", cid: part.cid,
    blobId: part.blobId, forwarded: true,
  }));
}

/** The letter of a forward of `email`. */
async function forwardLetter(
  context: MailboxContext, sending: Sender, email: EmailImpl, to: string[], body: string | undefined,
  options: FastmailComposeOptions | undefined,
): Promise<Letter> {
  const source = await readSource(email);
  const recipients = { to: parseRecipients(to), cc: parseRecipients(options?.cc), bcc: parseRecipients(options?.bcc) };
  requireRecipient(recipients);
  const note = { text: body ?? "", html: options?.html ?? null };
  const forwarded = forwardedParts(source);
  return letterFrom(sending, {
    from: options?.from, ...recipients,
    subject: prefixed("Fwd:", source.subject),
    ...forwardBody(note.text, note.html ?? undefined, source),
    parts: [...forwarded, ...await captureFiles(context, options?.attachments, attachmentBytes(forwarded))],
    threading: { inReplyTo: null, references: null },
    source: { kind: "forward", emailId: source.emailId, threadId: source.threadId },
    note,
  });
}

/** Starts a draft from `letter`, filed under the connection's `draftScope()` (null for the whole mailbox). */
async function startDraft(context: MailboxContext, letter: Letter): Promise<FastmailDraft> {
  const folderId = await context.draftScope();
  const draftId = context.outbox.startDraft(folderId);
  await context.submit("draftCreate", { draftId, letter });
  return new DraftImpl(context, draftId);
}

/** What `EmailImpl` offers to send and draft. */
export const compose = {
  async reply(context: MailboxContext, email: EmailImpl, all: boolean, body: string, options?: FastmailReplyOptions) {
    const sending = await sender(context);
    if (!sending.canSend) throw cannotSend();
    return await submitSend(context, sending, await replyLetter(context, sending, email, all, body, options), options, null);
  },
  async forward(context: MailboxContext, email: EmailImpl, to: string[], body?: string, options?: FastmailComposeOptions) {
    const sending = await sender(context);
    if (!sending.canSend) throw cannotSend();
    return await submitSend(context, sending, await forwardLetter(context, sending, email, to, body, options), options, null);
  },
  async replyDraft(context: MailboxContext, email: EmailImpl, all: boolean, body: string, options?: FastmailReplyOptions) {
    return await startDraft(context, await replyLetter(context, await sender(context), email, all, body, options));
  },
  async forwardDraft(context: MailboxContext, email: EmailImpl, to: string[], body?: string, options?: FastmailComposeOptions) {
    return await startDraft(context, await forwardLetter(context, await sender(context), email, to, body, options));
  },
  async send(context: MailboxContext, to: string[], subject: string, body: string, options?: FastmailComposeOptions) {
    const sending = await sender(context);
    if (!sending.canSend) throw cannotSend();
    const letter = letterFrom(sending, {
      from: options?.from, to: parseRecipients(to), cc: parseRecipients(options?.cc), bcc: parseRecipients(options?.bcc),
      subject, text: body, html: options?.html ?? null,
      parts: await captureFiles(context, options?.attachments, 0),
      threading: { inReplyTo: null, references: null }, source: null, note: null,
    });
    return await submitSend(context, sending, letter, options, null);
  },
  async draft(context: MailboxContext, input: FastmailDraftInput) {
    const sending = await sender(context);
    return await startDraft(context, letterFrom(sending, {
      from: input.from, to: parseRecipients(input.to), cc: parseRecipients(input.cc), bcc: parseRecipients(input.bcc),
      subject: input.subject ?? "", text: input.text ?? "", html: input.html ?? null,
      parts: await captureFiles(context, input.attachments, 0),
      threading: { inReplyTo: null, references: null }, source: null, note: null,
    }));
  },
};

// -- Drafts -----------------------------------------------------------------------------------

/** A draft as the session sees it: the letter it holds now. */
type DraftState = { draftId: string; letter: Letter };

const DRAFT_PROPERTIES = [
  "id", "mailboxIds", "keywords", "messageId", "inReplyTo", "references", "from", "to", "cc", "bcc", "replyTo",
  "subject", "receivedAt", "attachments",
];

type DraftEmail = {
  id: string; mailboxIds: Record<string, boolean>; keywords?: Record<string, boolean>;
  messageId?: string[] | null; inReplyTo?: string[] | null; references?: string[] | null;
  from?: JmapAddress[] | null; to?: JmapAddress[] | null; cc?: JmapAddress[] | null; bcc?: JmapAddress[] | null;
  replyTo?: JmapAddress[] | null; subject?: string | null; receivedAt: string;
  attachments?: { blobId?: string | null; name?: string | null; type?: string; size?: number; disposition?: string | null; cid?: string | null }[];
  textBody?: { partId?: string; type?: string }[]; htmlBody?: { partId?: string; type?: string }[];
  bodyValues?: Record<string, { value: string }>;
};

/** The letter a Fastmail draft holds, with what this binding kept of it. */
function draftLetter(context: MailboxContext, draftId: string, email: DraftEmail): Letter {
  const extras = context.outbox.extras(draftId);
  const join = (parts: DraftEmail["textBody"], type: string) => {
    const texts = (parts ?? []).filter(part => part.type === type && part.partId)
      .flatMap(part => email.bodyValues?.[part.partId!]?.value ?? []);
    return texts.length > 0 ? texts.join("\n") : null;
  };
  const from = letterAddresses(email.from)[0] ?? { email: "" };
  return {
    messageId: email.messageId?.[0] ?? newMessageId(from),
    identityId: "",
    from,
    replyTo: letterAddresses(email.replyTo),
    to: letterAddresses(email.to), cc: letterAddresses(email.cc), bcc: letterAddresses(email.bcc),
    subject: email.subject ?? "",
    text: join(email.textBody, "text/plain") ?? "",
    html: join(email.htmlBody, "text/html"),
    inReplyTo: email.inReplyTo ?? null,
    references: email.references ?? null,
    parts: (email.attachments ?? []).flatMap(part => part.blobId ? [{
      key: extras?.keys[part.blobId] ?? part.blobId, name: part.name ?? null,
      type: part.type ?? "application/octet-stream", size: part.size ?? 0,
      disposition: part.disposition === "inline" ? "inline" as const : "attachment" as const, cid: part.cid ?? null,
      blobId: part.blobId, forwarded: extras?.forwarded.includes(part.blobId) ?? false,
    }] : []),
    source: extras?.source ?? null,
    note: extras?.note ?? null,
    updatedAt: email.receivedAt,
  };
}

/** What the pending actions leave of each draft they name: its letter, or null once deleted or sent. */
function pendingDrafts(pending: readonly PendingAction[]): Map<string, Letter | null> {
  const drafts = new Map<string, Letter | null>();
  for (const { action } of pending) {
    if (action.kind === "draftCreate" || action.kind === "draftUpdate") {
      drafts.set(action.payload.draftId, action.payload.letter);
    } else if (action.kind === "draftDelete") {
      drafts.set(action.payload.draftId, null);
    } else if (action.kind === "send" && action.payload.draftId !== null) {
      drafts.set(action.payload.draftId, null);
    }
  }
  return drafts;
}

/**
 * Each draft as the session sees it, in the order asked, left out when it is gone or this
 * connection can't see it. With `bodies`, each letter's text and HTML are read too.
 */
async function draftStates(context: MailboxContext, draftIds: readonly string[], bodies: boolean): Promise<DraftState[]> {
  const folderId = await context.draftScope();
  const pending = pendingDrafts(context.pending());
  const visible = draftIds.filter(id => folderId === null || context.outbox.folderOf(id) === folderId);
  const unread = visible.filter(id => !pending.has(id)).flatMap(id => {
    const emailId = context.outbox.current(id);
    return emailId === null ? [] : [[id, emailId] as const];
  });
  const emails = new Map<string, DraftEmail>();
  if (unread.length > 0) {
    const results = await context.request(accountId => [
      ["Email/get", {
        accountId, ids: unread.map(([, emailId]) => emailId),
        properties: [...DRAFT_PROPERTIES, ...bodies ? ["textBody", "htmlBody", "bodyValues"] : []],
        bodyProperties: ["partId", "blobId", "size", "name", "type", "disposition", "cid"],
        ...bodies ? { fetchTextBodyValues: true, fetchHTMLBodyValues: true } : {},
      }, "e"],
    ]);
    const drafts = (await context.roles()).get("drafts");
    for (const email of (results.get("e") as { list: DraftEmail[] }).list) {
      // A draft the user sent or moved out of Drafts in Fastmail is no longer one.
      if (email.keywords?.$draft === true && (drafts === undefined || email.mailboxIds[drafts] === true)) {
        emails.set(email.id, email);
      }
    }
  }
  return visible.flatMap(draftId => {
    if (pending.has(draftId)) {
      const letter = pending.get(draftId)!;
      return letter === null ? [] : [{ draftId, letter }];
    }
    const email = emails.get(context.outbox.current(draftId) ?? "");
    return email === undefined ? [] : [{ draftId, letter: draftLetter(context, draftId, email) }];
  });
}

function draftInfo(state: DraftState): FastmailDraftInfo {
  const { letter } = state;
  return {
    id: state.draftId,
    from: plain(letter.from),
    to: letter.to.map(plain), cc: letter.cc.map(plain), bcc: letter.bcc.map(plain),
    subject: letter.subject,
    updatedAt: letter.updatedAt,
    ...letter.source === null ? {} : { source: { kind: letter.source.kind, emailId: letter.source.emailId } },
  };
}

/** An address as the agent API gives it. */
function plain(address: LetterAddress): EmailAddress {
  return address.name ? { address: address.email, name: address.name } : { address: address.email };
}

/** Addresses as a header line holds them. */
function format(list: readonly LetterAddress[]): string {
  return list.map(each => each.name ? `${each.name} <${each.email}>` : each.email).join(", ");
}

function partInfo(part: LetterPart): FastmailAttachmentInfo {
  return { name: part.name, type: part.type, size: part.size, isInline: part.disposition === "inline" };
}

/** Every draft the connection can see, newest first. */
export async function listDrafts(context: MailboxContext): Promise<Cursor<FastmailDraftEntry>> {
  const folderId = await context.draftScope();
  let ids: string[];
  if (folderId === null) {
    const drafts = (await context.roles()).get("drafts");
    const found = drafts === undefined ? [] : ((await context.request(accountId => [
      ["Email/query", {
        accountId, filter: { inMailbox: drafts }, sort: [{ property: "receivedAt", isAscending: false }],
        limit: MAX_LISTED_DRAFTS,
      }, "q"],
    ])).get("q") as { ids: string[] }).ids;
    const started = context.pending().flatMap(({ action }) => action.kind === "draftCreate" ? [action.payload.draftId] : []);
    ids = [...new Set([...found.map(id => context.outbox.draftOf(id)), ...started])];
  } else {
    ids = context.outbox.draftsOf(folderId);
  }
  const entries = (await draftStates(context, ids, false))
    .toSorted((a, b) => b.letter.updatedAt.localeCompare(a.letter.updatedAt))
    .map(state => ({ info: draftInfo(state), draft: new DraftImpl(context, state.draftId) }));
  await context.observe({
    title: "List Fastmail drafts",
    description: `Read the ${entries.length} drafts this connection can see.`,
  });
  return new ArrayCursor(entries, 50);
}

/** Opens a draft, checking the connection can see it. */
export async function getDraft(context: MailboxContext, id: string): Promise<FastmailDraft> {
  const draft = new DraftImpl(context, id);
  await draft.state(false);
  return draft;
}

/** One draft, read afresh on every call. */
@validateRpc()
class DraftImpl extends RpcTarget implements FastmailDraft {
  readonly #context: MailboxContext;
  readonly #id: string;

  constructor(context: MailboxContext, id: string) {
    super();
    this.#context = context;
    this.#id = id;
  }

  /** @throws When the draft is gone or the connection can't see it. */
  async state(bodies: boolean): Promise<DraftState> {
    const [state] = await draftStates(this.#context, [this.#id], bodies);
    if (state === undefined) throw new Error("This connection can't see that Fastmail draft.");
    return state;
  }

  get context(): MailboxContext {
    return this.#context;
  }

  async getMetadata(): Promise<FastmailDraftInfo> {
    const info = draftInfo(await this.state(false));
    await this.#context.observe({ title: "Read a Fastmail draft", description: "Read the details of a draft." });
    return info;
  }

  async getContent(): Promise<EmailContent> {
    const { letter } = await this.state(true);
    await this.#context.observe({ title: "Read a Fastmail draft", description: "Read the body of a draft." });
    return { text: letter.text, ...letter.html === null ? {} : { html: letter.html } };
  }

  async attachments(): Promise<FastmailDraftAttachmentEntry[]> {
    const { letter } = await this.state(false);
    const entries = letter.parts.map(part => ({ info: partInfo(part), attachment: new DraftAttachmentImpl(this, part.key) }));
    await this.#context.observe({
      title: "Read a Fastmail draft",
      description: `Listed the ${entries.length} attachments of a draft.`,
    });
    return entries;
  }

  /** Submits the draft's next version, made by `change` from the one the session sees now. */
  async write(change: (letter: Letter) => Letter | Promise<Letter>): Promise<void> {
    const { letter } = await this.state(true);
    const next = await change(letter);
    // Each version is a message of its own, so it carries a Message-ID of its own.
    await this.#context.submit("draftUpdate", {
      draftId: this.#id, letter: { ...next, messageId: newMessageId(next.from), updatedAt: new Date().toISOString() },
    });
  }

  async addAttachment(input: FastmailAttachmentInput): Promise<FastmailDraftAttachment> {
    let key = "";
    await this.write(async letter => {
      const [part] = await captureFiles(this.#context, [input], attachmentBytes(letter.parts));
      key = part.key;
      return { ...letter, parts: [...letter.parts, part] };
    });
    return new DraftAttachmentImpl(this, key);
  }

  async update(patch: FastmailDraftPatch): Promise<void> {
    await this.write(async letter => {
      let next = { ...letter };
      if (patch.subject !== undefined && patch.subject !== letter.subject) {
        if (letter.source?.kind === "reply") throw new Error("A reply draft's subject can't change, so it stays in its conversation.");
        next.subject = subjectLine(patch.subject);
      }
      if (patch.to !== undefined) next.to = parseRecipients(patch.to);
      if (patch.cc !== undefined) next.cc = parseRecipients(patch.cc);
      if (patch.bcc !== undefined) next.bcc = parseRecipients(patch.bcc);
      if (patch.from !== undefined) {
        const sending = await sender(this.#context);
        const { identity, address } = identityFor(sending, patch.from);
        next = { ...next, from: address, identityId: identity.id, replyTo: letterAddresses(identity.replyTo) };
      }
      if (patch.text !== undefined || patch.html !== undefined) {
        if (letter.source?.kind === "forward" && letter.note !== null) {
          const note = {
            text: patch.text ?? letter.note.text,
            html: patch.html === undefined ? letter.note.html : patch.html,
          };
          const source = await readSource(this.#source(letter.source.emailId));
          next = { ...next, ...forwardBody(note.text, note.html ?? undefined, source), note };
        } else {
          if (patch.text !== undefined) next.text = patch.text;
          if (patch.html !== undefined) next.html = patch.html;
        }
      }
      return next;
    });
  }

  #source(emailId: string): EmailImpl {
    return new EmailImpl(this.#context, emailId);
  }

  async delete(): Promise<void> {
    const { letter } = await this.state(false);
    await this.#context.submit("draftDelete", { draftId: this.#id, subject: letter.subject });
  }

  async send(options?: FastmailSendOptions): Promise<FastmailSentEmailId> {
    const sending = await sender(this.#context);
    if (!sending.canSend) throw cannotSend();
    const { letter } = await this.state(true);
    // Sent as whichever identity sends from its address now.
    const { identity } = identityFor(sending, letter.from.email);
    return await submitSend(this.#context, sending, {
      ...letter, identityId: identity.id, messageId: newMessageId(letter.from), updatedAt: new Date().toISOString(),
    }, options, this.#id);
  }
}

/** Reads one part's bytes: a kept file, or a blob Fastmail has. */
async function partBytes(context: MailboxContext, part: LetterPart): Promise<ArrayBuffer> {
  if (part.size > MAX_FILE_BYTES) {
    throw new Error(`That attachment is ${part.size} bytes; getContent() returns files up to 10 MiB.`);
  }
  let bytes: Uint8Array;
  if ("file" in part) {
    bytes = await context.files.read(part.file);
  } else {
    try {
      bytes = await context.run(endpoint => jmapDownload(endpoint, {
        blobId: part.blobId, type: part.type, name: part.name ?? "attachment",
      }, MAX_FILE_BYTES));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new Error("That attachment is over 10 MiB; getContent() returns files up to 10 MiB.", { cause: error });
      }
      throw error;
    }
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** One attachment of a draft, found again by its key on every call. */
@validateRpc()
class DraftAttachmentImpl extends RpcTarget implements FastmailDraftAttachment {
  readonly #draft: DraftImpl;
  readonly #key: string;

  constructor(draft: DraftImpl, key: string) {
    super();
    this.#draft = draft;
    this.#key = key;
  }

  async #part(letter: Letter): Promise<LetterPart> {
    const part = letter.parts.find(each => each.key === this.#key);
    if (part === undefined) throw new Error("That Fastmail draft no longer has this attachment.");
    return part;
  }

  async getMetadata(): Promise<FastmailAttachmentInfo> {
    const info = partInfo(await this.#part((await this.#draft.state(false)).letter));
    await this.#draft.context.observe({ title: "Read a Fastmail draft", description: "Read the details of a draft's attachment." });
    return info;
  }

  async getContent(): Promise<ArrayBuffer> {
    const part = await this.#part((await this.#draft.state(false)).letter);
    const bytes = await partBytes(this.#draft.context, part);
    await this.#draft.context.observe({
      title: "Read a Fastmail draft", description: `Read a draft's attachment of ${bytes.byteLength} bytes.`,
    });
    return bytes;
  }

  async remove(): Promise<void> {
    await this.#draft.write(async letter => {
      const part = await this.#part(letter);
      if ("blobId" in part && part.forwarded) {
        throw new Error("A forwarded original's attachment can't be removed from the forward.");
      }
      return { ...letter, parts: letter.parts.filter(each => each.key !== this.#key) };
    });
  }
}

// -- Sent mail not yet delivered --------------------------------------------------------------

/** The pending send of the message `messageId`, if any. */
export function pendingSend(context: MailboxContext, messageId: string): Letter | undefined {
  for (const { action } of context.pending()) {
    if (action.kind === "send" && action.payload.letter.messageId === messageId) return action.payload.letter;
  }
  return undefined;
}

/** The pending sends of replies in conversation `threadId`. */
export function pendingReplies(context: MailboxContext, threadId: string): Letter[] {
  return context.pending().flatMap(({ action }) => action.kind === "send"
    && action.payload.letter.source?.kind === "reply" && action.payload.letter.source.threadId === threadId
    ? [action.payload.letter] : []);
}

function undelivered(): Error {
  return new Error("That message hasn't been delivered yet, so it can't be changed, replied to or forwarded. "
    + "Open it again by the same ID once Fastmail has it.");
}

/** A sent message's metadata, before Fastmail has it. */
export function outgoingInfo(letter: Letter): FastmailEmailInfo {
  return {
    id: letter.messageId,
    threadId: letter.source?.kind === "reply" ? letter.source.threadId : "",
    folderIds: [],
    from: [plain(letter.from)], to: letter.to.map(plain), cc: letter.cc.map(plain), replyTo: letter.replyTo.map(plain),
    subject: letter.subject,
    receivedAt: letter.updatedAt,
    sentAt: null,
    preview: letter.text.replace(/\s+/g, " ").trim().slice(0, 256),
    size: letter.text.length + (letter.html?.length ?? 0) + attachmentBytes(letter.parts),
    isUnread: false, isFlagged: false, isDraft: false,
    hasAttachment: letter.parts.length > 0,
  };
}

/** A message sent and not yet delivered: readable from its pending send, and not changeable. */
@validateRpc()
export class OutgoingEmailImpl extends RpcTarget implements FastmailEmail {
  readonly #context: MailboxContext;
  readonly #letter: Letter;

  constructor(context: MailboxContext, letter: Letter) {
    super();
    this.#context = context;
    this.#letter = letter;
  }

  async #observe(description: string): Promise<void> {
    await this.#context.observe({ title: "Read a Fastmail message", description });
  }

  async getMetadata(): Promise<FastmailEmailInfo> {
    await this.#observe("Read the details of a message being sent.");
    return outgoingInfo(this.#letter);
  }

  async getHeaders(): Promise<FastmailHeader[]> {
    const letter = this.#letter;
    const headers: FastmailHeader[] = [
      { name: "From", value: format([letter.from]) },
      ...letter.to.length > 0 ? [{ name: "To", value: format(letter.to) }] : [],
      ...letter.cc.length > 0 ? [{ name: "Cc", value: format(letter.cc) }] : [],
      ...letter.replyTo.length > 0 ? [{ name: "Reply-To", value: format(letter.replyTo) }] : [],
      { name: "Subject", value: letter.subject },
      { name: "Message-ID", value: `<${letter.messageId}>` },
      ...letter.inReplyTo === null ? [] : [
        { name: "In-Reply-To", value: letter.inReplyTo.map(id => `<${id}>`).join(" ") },
        { name: "References", value: (letter.references ?? []).map(id => `<${id}>`).join(" ") },
      ],
    ];
    await this.#observe(`Read the ${headers.length} header lines of a message being sent.`);
    return headers;
  }

  async getContent(): Promise<EmailContent> {
    await this.#observe("Read the body of a message being sent.");
    return { text: this.#letter.text, ...this.#letter.html === null ? {} : { html: this.#letter.html } };
  }

  async thread(): Promise<FastmailThread> {
    const source = this.#letter.source;
    if (source?.kind !== "reply") {
      throw new Error("That message hasn't been delivered yet, so it has no conversation yet.");
    }
    return new ThreadImpl(this.#context, source.threadId);
  }

  async attachments(): Promise<FastmailAttachmentEntry[]> {
    const entries = this.#letter.parts.map(part => ({
      info: partInfo(part), attachment: new OutgoingAttachmentImpl(this.#context, part),
    }));
    await this.#observe(`Listed the ${entries.length} attachments of a message being sent.`);
    return entries;
  }

  async archive(): Promise<void> { throw undelivered(); }
  async trash(): Promise<void> { throw undelivered(); }
  async markRead(): Promise<void> { throw undelivered(); }
  async markUnread(): Promise<void> { throw undelivered(); }
  async flag(): Promise<void> { throw undelivered(); }
  async unflag(): Promise<void> { throw undelivered(); }
  async moveToFolder(_folderId: string): Promise<void> { throw undelivered(); }
  async addToFolder(_folderId: string): Promise<void> { throw undelivered(); }
  async removeFromFolder(_folderId: string): Promise<void> { throw undelivered(); }
  async reply(_body: string, _options?: FastmailReplyOptions): Promise<FastmailSentEmailId> { throw undelivered(); }
  async replyAll(_body: string, _options?: FastmailReplyOptions): Promise<FastmailSentEmailId> { throw undelivered(); }
  async forward(_to: string[], _body?: string, _options?: FastmailComposeOptions): Promise<FastmailSentEmailId> { throw undelivered(); }
  async createReplyDraft(_body: string, _options?: FastmailReplyOptions): Promise<FastmailDraft> { throw undelivered(); }
  async createReplyAllDraft(_body: string, _options?: FastmailReplyOptions): Promise<FastmailDraft> { throw undelivered(); }
  async createForwardDraft(_to: string[], _body?: string, _options?: FastmailComposeOptions): Promise<FastmailDraft> { throw undelivered(); }
}

/** An attachment of a message being sent. */
@validateRpc()
class OutgoingAttachmentImpl extends RpcTarget implements FastmailAttachment {
  readonly #context: MailboxContext;
  readonly #part: LetterPart;

  constructor(context: MailboxContext, part: LetterPart) {
    super();
    this.#context = context;
    this.#part = part;
  }

  async getMetadata(): Promise<FastmailAttachmentInfo> {
    await this.#context.observe({ title: "Read a Fastmail message", description: "Read the details of an attachment." });
    return partInfo(this.#part);
  }

  async getContent(): Promise<ArrayBuffer> {
    const bytes = await partBytes(this.#context, this.#part);
    await this.#context.observe({
      title: "Read a Fastmail message", description: `Read an attachment of ${bytes.byteLength} bytes.`,
    });
    return bytes;
  }

  async readPdf(): Promise<FastmailPdfText> {
    throw new Error("A message being sent can have its PDFs read once Fastmail has delivered it.");
  }
}
