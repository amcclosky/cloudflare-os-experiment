// The read-only mailbox session an agent or Gadget holds, and the conversation, message and
// attachment capabilities it hands out.
//
// Every read is one JMAP request with the connection's token (see `JmapConnection`). Every read that returns data reports the account it came from (`account/<id>`), and
// nothing is cached: a read always shows Fastmail's current state.

import { RpcTarget, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { OffsetCursor } from "@gadgets/gatekeeper-kit/cursors";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type { ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { JmapConnection } from "./connection.js";
import { findFolder, folderNames, readFolders } from "./folders.js";
import {
  SUBMISSION_CAPABILITY, jmapDownload, jmapOpenDownload, jmapRequest, type JmapCall, type JmapEndpoint,
  type JmapMailbox,
} from "./jmap.js";
import {
  FASTMAIL_PDF, TranscriptionRefusal, forwardRangeReader, isPdf, pdfUpload, readOrStall, releasedAtEnd,
  type PdfConverter, type PdfOpener, type PdfRangeReader, type PdfRead,
} from "./pdf.js";
import { accountSubresourceId } from "./resources.js";
import type {
  Cursor, EmailAddress, EmailContent, FastmailAttachment, FastmailAttachmentEntry,
  FastmailAttachmentInfo, FastmailEmail, FastmailEmailEntry, FastmailEmailInfo, FastmailFolder,
  FastmailHeader, FastmailMailboxSession, FastmailPdfText, FastmailScopedSession, FastmailSearch,
  FastmailSendAsAddress, FastmailThread, FastmailThreadEntry, FastmailThreadInfo,
} from "./types.js";

/** The largest attachment `getContent()` returns, as the agent API documents. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const EMAIL_PAGE_SIZE = 50;
const THREAD_PAGE_SIZE = 25;

/** The message properties every summary reads (RFC 8621 §4.1). */
const SUMMARY_PROPERTIES = [
  "id", "threadId", "mailboxIds", "from", "to", "cc", "replyTo", "subject", "receivedAt", "sentAt",
  "preview", "size", "keywords", "hasAttachment",
];

// -- JMAP shapes, as far as this module reads them --------------------------------------------

type JmapAddress = { name?: string | null; email?: string | null };

type JmapEmail = {
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  from?: JmapAddress[] | null;
  to?: JmapAddress[] | null;
  cc?: JmapAddress[] | null;
  replyTo?: JmapAddress[] | null;
  subject?: string | null;
  receivedAt: string;
  sentAt?: string | null;
  preview?: string;
  size: number;
  keywords?: Record<string, boolean>;
  hasAttachment?: boolean;
};

type JmapBodyPart = {
  partId?: string | null;
  blobId?: string | null;
  size?: number;
  name?: string | null;
  type?: string;
  disposition?: string | null;
};

type GetResponse<T> = { list: T[]; notFound?: string[] };

/** A back-reference to an earlier call's result (RFC 8620 §3.7). */
function ref(resultOf: string, name: string, path: string) {
  return { resultOf, name, path };
}

// -- The connection a session reads through ---------------------------------------------------

/** What a session needs from the binding that opened it. */
export type SessionOptions = {
  /** The connection's token. */
  connection: JmapConnection;
  /** The session's approval queue, owned by the session. */
  queue: RpcStub<ApprovalQueue>;
  /** The folder a folder connection is bound to, by ID; null for a whole-mailbox connection. */
  folderId(context: MailboxContext): Promise<string | null>;
  /** What reads a PDF attachment's text; absent on a Worker without the Workers AI binding. */
  convertPdf?: PdfConverter;
};

/** A read the shared type allows without `subresources`; every read here must name them. */
type Observation = ObservationDescription & { subresources: string[] };

/**
 * What every capability of one session shares: the token, the bound folder, and the approval
 * queue. Not an `RpcTarget`, so it never crosses to the caller.
 */
export class MailboxContext {
  readonly queue: RpcStub<ApprovalQueue>;
  readonly connection: JmapConnection;
  readonly convertPdf?: PdfConverter;
  readonly #folderId: () => Promise<string | null>;
  #folder?: Promise<string | null>;
  #roles?: Promise<Map<string, string>>;

  constructor(options: SessionOptions) {
    this.queue = options.queue;
    this.connection = options.connection;
    this.convertPdf = options.convertPdf;
    this.#folderId = () => options.folderId(this);
  }

  /** See `JmapConnection.run`. */
  run<T>(operation: (endpoint: JmapEndpoint, mailbox: JmapMailbox) => Promise<T>): Promise<T> {
    return this.connection.run(operation);
  }

  /** One JMAP request against the connection's account. */
  request(calls: (accountId: string) => JmapCall[], using?: string[]) {
    return this.connection.request(calls, using);
  }

  /** The account every read reports: the one pinned at connect, which a reconnect keeps. */
  async subresources(): Promise<string[]> {
    return [accountSubresourceId(await this.connection.accountId())];
  }

  /** Authorizes a read with the account it came from, through `queue` (the session's by default). */
  async observe(
    description: Omit<Observation, "subresources">, queue: Pick<RpcStub<ApprovalQueue>, "authorizeObservation"> = this.queue,
  ): Promise<void> {
    const observation: Observation = { ...description, subresources: await this.subresources() };
    await queue.authorizeObservation(observation);
  }

  /** The bound folder's ID, or null for a whole mailbox. */
  folderId(): Promise<string | null> {
    this.#folder ??= this.#folderId();
    this.#folder.catch(() => { this.#folder = undefined; });
    return this.#folder;
  }

  /** The mailbox's folders by role (`inbox`, `junk`, `trash`, …), read once per session. */
  roles(): Promise<Map<string, string>> {
    this.#roles ??= readFolders(this.connection).then(folders => new Map(folders
      .filter(folder => folder.role !== null).map(folder => [folder.role!, folder.id])));
    this.#roles.catch(() => { this.#roles = undefined; });
    return this.#roles;
  }

  /** Whether the connection may see a message in `mailboxIds`. */
  async canSee(email: Pick<JmapEmail, "mailboxIds">): Promise<boolean> {
    const folderId = await this.folderId();
    return folderId === null || email.mailboxIds[folderId] === true;
  }
}

/**
 * Resolves a folder path to the folder's stable ID. The top-level Inbox is matched by its role
 * whatever its name's case, as Fastmail's URLs do; every other name must match exactly.
 * @throws When no folder, or more than one, has that path.
 */
export async function resolveFolderPath(context: MailboxContext, path: readonly string[]): Promise<string> {
  const found = findFolder(await readFolders(context.connection), path);
  if ("folder" in found) return found.folder.id;
  throw new Error("missing" in found
    ? `This Fastmail account has no folder ${path.join("/")}.`
    : `More than one Fastmail folder is named ${path.slice(0, found.ambiguousAt + 1).join("/")}.`);
}

// -- Plain data -------------------------------------------------------------------------------

function addresses(list: JmapAddress[] | null | undefined): EmailAddress[] {
  return (list ?? []).filter(entry => typeof entry.email === "string" && entry.email !== "")
    .map(entry => entry.name ? { address: entry.email!, name: entry.name } : { address: entry.email! });
}

async function emailInfo(context: MailboxContext, email: JmapEmail): Promise<FastmailEmailInfo> {
  const folderId = await context.folderId();
  const keywords = email.keywords ?? {};
  return {
    id: email.id,
    threadId: email.threadId,
    folderIds: folderId === null
      ? Object.keys(email.mailboxIds).filter(id => email.mailboxIds[id])
      : [folderId],
    from: addresses(email.from),
    to: addresses(email.to),
    cc: addresses(email.cc),
    replyTo: addresses(email.replyTo),
    subject: email.subject ?? "",
    receivedAt: email.receivedAt,
    sentAt: email.sentAt ?? null,
    preview: email.preview ?? "",
    size: email.size,
    isUnread: keywords.$seen !== true,
    isFlagged: keywords.$flagged === true,
    isDraft: keywords.$draft === true,
    hasAttachment: email.hasAttachment === true,
  };
}

/** A conversation's summary from its visible messages, oldest first as Fastmail lists them. */
function threadInfo(threadId: string, visible: JmapEmail[]): FastmailThreadInfo {
  const newestFirst = visible.toSorted((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  const latest = newestFirst[0];
  const senders: EmailAddress[] = [];
  const seen = new Set<string>();
  for (const email of newestFirst) {
    for (const sender of addresses(email.from)) {
      const key = sender.address.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        senders.push(sender);
      }
    }
  }
  return {
    id: threadId,
    subject: latest.subject ?? "",
    emailCount: visible.length,
    latestEmailId: latest.id,
    latestReceivedAt: latest.receivedAt,
    senders,
    isUnread: visible.some(email => email.keywords?.$seen !== true),
    preview: latest.preview ?? "",
  };
}

/** A date or timestamp from a search, as JMAP's UTCDate (RFC 8620 §1.4). */
function utcDate(value: string, field: string): string {
  const timestamp = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(timestamp) ? Date.parse(timestamp) : Number.NaN;
  if (Number.isNaN(ms)) {
    throw new Error(`${field} must be a date (2026-12-15) or an ISO 8601 timestamp, not ${JSON.stringify(value)}.`);
  }
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * The JMAP filter for a listing (`search` undefined) or search, or null when nothing on this
 * connection can match it: a folder connection asked about another folder.
 */
async function emailFilter(context: MailboxContext, search?: FastmailSearch): Promise<object | null> {
  const folderId = await context.folderId();
  const conditions: object[] = [];
  if (folderId !== null) {
    if (search?.folderId !== undefined && search.folderId !== folderId) return null;
    conditions.push({ inMailbox: folderId });
  } else if (search === undefined) {
    const inbox = (await context.roles()).get("inbox");
    if (inbox === undefined) throw new Error("This Fastmail account has no Inbox.");
    conditions.push({ inMailbox: inbox });
  } else if (search.folderId !== undefined) {
    conditions.push({ inMailbox: search.folderId });
  } else {
    // Gmail's default: Junk and Trash only when asked for by folder. A message also in another
    // folder is still found, as it is in that folder too.
    const roles = await context.roles();
    const hidden = ["junk", "trash"].flatMap(role => roles.get(role) ?? []);
    if (hidden.length > 0) conditions.push({ inMailboxOtherThan: hidden });
  }
  if (search !== undefined) {
    for (const field of ["text", "from", "to", "cc", "subject", "body"] as const) {
      const words = search[field]?.trim();
      if (words) conditions.push({ [field]: words });
    }
    if (search.after !== undefined) conditions.push({ after: utcDate(search.after, "after") });
    if (search.before !== undefined) conditions.push({ before: utcDate(search.before, "before") });
    if (search.hasAttachment !== undefined) conditions.push({ hasAttachment: search.hasAttachment });
    if (search.isUnread !== undefined) {
      conditions.push(search.isUnread ? { notKeyword: "$seen" } : { hasKeyword: "$seen" });
    }
    if (search.isFlagged !== undefined) {
      conditions.push(search.isFlagged ? { hasKeyword: "$flagged" } : { notKeyword: "$flagged" });
    }
  }
  // One condition per property, so two keyword tests can't overwrite each other.
  return conditions.length === 1 ? conditions[0] : { operator: "AND", conditions };
}

const NEWEST_FIRST = [{ property: "receivedAt", isAscending: false }];

/** What a listing or search was, for the approver. */
function describeQuery(search: FastmailSearch | undefined): string {
  if (search === undefined) return "the newest mail";
  const text = JSON.stringify(search);
  return `mail matching ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
}

// -- Cursors ----------------------------------------------------------------------------------

/** Pages messages newest first, each page one JMAP request. */
function emailCursor(context: MailboxContext, filter: object | null, query: string): Cursor<FastmailEmailEntry> {
  // The walk can outlive the call that made it, so it holds its own approval-queue stub.
  const walk = context.queue.dup();
  return new OffsetCursor<FastmailEmailEntry>({
    pageSize: EMAIL_PAGE_SIZE,
    remotePageSize: EMAIL_PAGE_SIZE,
    dispose: () => walk[Symbol.dispose](),
    fetchPage: async (position, limit) => {
      if (filter === null) return [];
      const results = await context.request(accountId => [
        ["Email/query", { accountId, filter, sort: NEWEST_FIRST, position, limit }, "q"],
        ["Email/get", {
          accountId, "#ids": ref("q", "Email/query", "/ids"), properties: SUMMARY_PROPERTIES,
        }, "e"],
      ]);
      const ids = (results.get("q") as { ids: string[] }).ids;
      const byId = new Map((results.get("e") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
      const emails = ids.flatMap(id => byId.get(id) ?? []);
      return await Promise.all(emails.map(async email => ({
        info: await emailInfo(context, email),
        email: new EmailImpl(context, email.id),
      })));
    },
    authorizePage: (items, { terminal }) => context.observe({
      title: "Read Fastmail messages",
      description: terminal
        ? `Looked for ${query}; there was no more.`
        : `Read ${items.length} messages: ${query}.`,
    }, walk),
  });
}

/**
 * Pages conversations newest first. Fastmail finds the newest matching message of each
 * conversation; each conversation's summary covers the messages of it this connection can see.
 */
function threadCursor(context: MailboxContext, filter: object | null, query: string): Cursor<FastmailThreadEntry> {
  const walk = context.queue.dup();
  return new OffsetCursor<FastmailThreadEntry>({
    pageSize: THREAD_PAGE_SIZE,
    remotePageSize: THREAD_PAGE_SIZE,
    dispose: () => walk[Symbol.dispose](),
    fetchPage: async (position, limit) => {
      if (filter === null) return [];
      const results = await context.request(accountId => [
        ["Email/query", {
          accountId, filter, sort: NEWEST_FIRST, collapseThreads: true, position, limit,
        }, "q"],
        ["Email/get", {
          accountId, "#ids": ref("q", "Email/query", "/ids"), properties: SUMMARY_PROPERTIES,
        }, "m"],
        ["Thread/get", { accountId, "#ids": ref("m", "Email/get", "/list/*/threadId") }, "t"],
        ["Email/get", {
          accountId, "#ids": ref("t", "Thread/get", "/list/*/emailIds"), properties: SUMMARY_PROPERTIES,
        }, "e"],
      ]);
      const ids = (results.get("q") as { ids: string[] }).ids;
      const matched = new Map((results.get("m") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
      const threads = new Map((results.get("t") as GetResponse<{ id: string; emailIds: string[] }>).list
        .map(thread => [thread.id, thread.emailIds]));
      const emails = new Map((results.get("e") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
      const entries: FastmailThreadEntry[] = [];
      for (const id of ids) {
        const match = matched.get(id);
        if (match === undefined) continue;
        const members = (threads.get(match.threadId) ?? []).flatMap(emailId => emails.get(emailId) ?? []);
        const visible: JmapEmail[] = [];
        for (const email of members) if (await context.canSee(email)) visible.push(email);
        // The message Fastmail matched is visible, even when it moved since the query.
        entries.push({
          info: threadInfo(match.threadId, visible.length > 0 ? visible : [match]),
          thread: new ThreadImpl(context, match.threadId),
        });
      }
      return entries;
    },
    authorizePage: (items, { terminal }) => context.observe({
      title: "Read Fastmail conversations",
      description: terminal
        ? `Looked for ${query}; there was no more.`
        : `Read ${items.length} conversations: ${query}.`,
    }, walk),
  });
}

// -- Capabilities -----------------------------------------------------------------------------

/** Read access to the messages a connection can see: the whole mailbox, or one folder. */
@validateRpc()
export class ScopedSessionImpl extends RpcTarget implements FastmailScopedSession {
  protected readonly context: MailboxContext;

  constructor(context: MailboxContext) {
    super();
    this.context = context;
  }

  [Symbol.dispose](): void {
    this.context.queue[Symbol.dispose]();
  }

  async getMailboxAddress(): Promise<EmailAddress> {
    const username = await this.context.run(async (_, mailbox) => mailbox.username);
    await this.context.observe({
      title: "Read Fastmail mailbox address",
      description: "Read the address of the connected Fastmail mailbox.",
    });
    return { address: username };
  }

  async listSendAsAddresses(): Promise<FastmailSendAsAddress[]> {
    const sendAs = await this.context.run(async (endpoint, mailbox) => {
      const own: FastmailSendAsAddress = { address: mailbox.username, isPrimary: true };
      // A token without the submission scope can't read identities, and can't send as any.
      if (!mailbox.capabilities.includes(SUBMISSION_CAPABILITY)) return [own];
      const results = await jmapRequest(endpoint,
        [["Identity/get", { accountId: endpoint.accountId, ids: null }, "i"]], [SUBMISSION_CAPABILITY]);
      const identities = (results.get("i") as GetResponse<{ email: string; name?: string }>).list;
      const list: FastmailSendAsAddress[] = [];
      const seen = new Set<string>();
      for (const identity of identities) {
        const key = identity.email.toLowerCase();
        // A wildcard identity (`*@example.com`) names a domain, not an address.
        if (identity.email.includes("*") || seen.has(key)) continue;
        seen.add(key);
        const isPrimary = key === mailbox.username.toLowerCase();
        list.push({ address: identity.email, ...(identity.name ? { displayName: identity.name } : {}), isPrimary });
      }
      if (!seen.has(mailbox.username.toLowerCase())) list.push(own);
      return list.toSorted((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    });
    await this.context.observe({
      title: "List Fastmail send-as addresses",
      description: `Read the ${sendAs.length} addresses the connected Fastmail mailbox can send mail as.`,
    });
    return sendAs;
  }

  /** Making a cursor discloses nothing; each page authorizes its own read. */
  async listThreads(): Promise<Cursor<FastmailThreadEntry>> {
    return threadCursor(this.context, await emailFilter(this.context), describeQuery(undefined));
  }

  async searchThreads(search: FastmailSearch): Promise<Cursor<FastmailThreadEntry>> {
    return threadCursor(this.context, await emailFilter(this.context, search), describeQuery(search));
  }

  async listEmails(): Promise<Cursor<FastmailEmailEntry>> {
    return emailCursor(this.context, await emailFilter(this.context), describeQuery(undefined));
  }

  async searchEmails(search: FastmailSearch): Promise<Cursor<FastmailEmailEntry>> {
    return emailCursor(this.context, await emailFilter(this.context, search), describeQuery(search));
  }

  /** A message ID is unguessable, so opening one discloses nothing; its reads authorize themselves. */
  async getEmail(id: string): Promise<FastmailEmail> {
    const email = new EmailImpl(this.context, id);
    await email.read(["id"]);
    return email;
  }

  async getThread(id: string): Promise<FastmailThread> {
    const thread = new ThreadImpl(this.context, id);
    await thread.visible();
    return thread;
  }
}

/** A whole mailbox: the scoped session's reads, and its folders. */
@validateRpc()
export class MailboxSessionImpl extends ScopedSessionImpl implements FastmailMailboxSession {
  async listFolders(): Promise<FastmailFolder[]> {
    const all = await readFolders(this.context.connection);
    const folders = all.map(folder => ({ ...folder, path: folderNames(all, folder).join("/") })).toSorted((a, b) => a.path.localeCompare(b.path));
    await this.context.observe({
      title: "List Fastmail folders",
      description: `Read the ${folders.length} folders of the connected Fastmail mailbox.`,
    });
    return folders;
  }
}

/** One conversation: the messages of it the connection can see. */
@validateRpc()
class ThreadImpl extends RpcTarget implements FastmailThread {
  readonly #context: MailboxContext;
  readonly #id: string;

  constructor(context: MailboxContext, id: string) {
    super();
    this.#context = context;
    this.#id = id;
  }

  /**
   * Its visible messages, oldest first.
   * @throws When the connection can see none of them.
   */
  async visible(): Promise<JmapEmail[]> {
    const results = await this.#context.request(accountId => [
      ["Thread/get", { accountId, ids: [this.#id] }, "t"],
      ["Email/get", {
        accountId, "#ids": ref("t", "Thread/get", "/list/*/emailIds"), properties: SUMMARY_PROPERTIES,
      }, "e"],
    ]);
    const thread = (results.get("t") as GetResponse<{ id: string; emailIds: string[] }>).list[0];
    const emails = new Map((results.get("e") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
    const visible: JmapEmail[] = [];
    for (const id of thread?.emailIds ?? []) {
      const email = emails.get(id);
      if (email !== undefined && await this.#context.canSee(email)) visible.push(email);
    }
    if (visible.length === 0) throw new Error("This connection can't see that Fastmail conversation.");
    return visible;
  }

  async getMetadata(): Promise<FastmailThreadInfo> {
    const info = threadInfo(this.#id, await this.visible());
    await this.#context.observe({
      title: "Read a Fastmail conversation",
      description: `Read the summary of a conversation of ${info.emailCount} messages.`,
    });
    return info;
  }

  async emails(): Promise<FastmailEmailEntry[]> {
    const visible = await this.visible();
    const entries = await Promise.all(visible.map(async email => ({
      info: await emailInfo(this.#context, email),
      email: new EmailImpl(this.#context, email.id),
    })));
    await this.#context.observe({
      title: "Read a Fastmail conversation",
      description: `Read the ${entries.length} messages of a conversation.`,
    });
    return entries;
  }
}

/** One message. */
@validateRpc()
class EmailImpl extends RpcTarget implements FastmailEmail {
  readonly #context: MailboxContext;
  readonly #id: string;

  constructor(context: MailboxContext, id: string) {
    super();
    this.#context = context;
    this.#id = id;
  }

  /**
   * Reads the message's `properties`, checking the connection can see it now.
   * @throws When it doesn't exist or the connection can't see it.
   */
  async read(properties: string[], options: Record<string, unknown> = {}): Promise<JmapEmail & Record<string, unknown>> {
    const results = await this.#context.request(accountId => [
      ["Email/get", {
        accountId, ids: [this.#id], properties: [...new Set([...properties, "mailboxIds"])], ...options,
      }, "e"],
    ]);
    const email = (results.get("e") as GetResponse<JmapEmail & Record<string, unknown>>).list[0];
    if (email === undefined || !await this.#context.canSee(email)) {
      throw new Error("This connection can't see that Fastmail message.");
    }
    return email;
  }

  async getMetadata(): Promise<FastmailEmailInfo> {
    const info = await emailInfo(this.#context, await this.read(SUMMARY_PROPERTIES));
    await this.#context.observe({
      title: "Read a Fastmail message",
      description: "Read the details of a message.",
    });
    return info;
  }

  async getHeaders(): Promise<FastmailHeader[]> {
    const email = await this.read(["headers"]);
    const headers = ((email.headers ?? []) as { name: string; value: string }[])
      .map(({ name, value }) => ({ name, value: value.trim() }));
    await this.#context.observe({
      title: "Read a Fastmail message",
      description: `Read the ${headers.length} header lines of a message.`,
    });
    return headers;
  }

  async getContent(): Promise<EmailContent> {
    const email = await this.read(["textBody", "htmlBody", "bodyValues"], {
      fetchTextBodyValues: true, fetchHTMLBodyValues: true,
    });
    const values = (email.bodyValues ?? {}) as Record<string, { value: string }>;
    // JMAP fills each list with the other kind when a message has only one, so take each kind
    // from its own list by type.
    const join = (parts: unknown, type: string) => {
      const texts = ((parts ?? []) as JmapBodyPart[])
        .filter(part => part.type === type && part.partId)
        .flatMap(part => values[part.partId!]?.value ?? []);
      return texts.length > 0 ? texts.join("\n") : undefined;
    };
    const text = join(email.textBody, "text/plain");
    const html = join(email.htmlBody, "text/html");
    await this.#context.observe({
      title: "Read a Fastmail message",
      description: "Read the body of a message.",
    });
    return { ...(text !== undefined ? { text } : {}), ...(html !== undefined ? { html } : {}) };
  }

  // Returns a capability, not data; its reads authorize themselves.
  async thread(): Promise<FastmailThread> {
    const email = await this.read(["threadId"]);
    return new ThreadImpl(this.#context, email.threadId);
  }

  /** The message's attachments as JMAP lists them, in order. */
  async parts(): Promise<JmapBodyPart[]> {
    const email = await this.read(["attachments"], {
      bodyProperties: ["partId", "blobId", "size", "name", "type", "disposition"],
    });
    return (email.attachments ?? []) as JmapBodyPart[];
  }

  async attachments(): Promise<FastmailAttachmentEntry[]> {
    const parts = (await this.parts()).filter(part => part.partId && part.blobId);
    const entries = parts.map(part => ({
      info: attachmentInfo(part),
      attachment: new AttachmentImpl(this, part.partId!),
    }));
    await this.#context.observe({
      title: "Read a Fastmail message",
      description: `Listed the ${entries.length} attachments of a message.`,
    });
    return entries;
  }

  /** For an attachment of this message. */
  get context(): MailboxContext {
    return this.#context;
  }
}

function attachmentInfo(part: JmapBodyPart): FastmailAttachmentInfo {
  return {
    name: part.name ?? null,
    type: part.type ?? "application/octet-stream",
    size: part.size ?? 0,
    isInline: part.disposition === "inline",
  };
}

/** One attachment, found again in its message on every read. */
@validateRpc()
class AttachmentImpl extends RpcTarget implements FastmailAttachment {
  readonly #email: EmailImpl;
  readonly #partId: string;

  constructor(email: EmailImpl, partId: string) {
    super();
    this.#email = email;
    this.#partId = partId;
  }

  async #part(): Promise<JmapBodyPart & { blobId: string }> {
    const part = (await this.#email.parts()).find(candidate => candidate.partId === this.#partId);
    if (part?.blobId === undefined || part.blobId === null) {
      throw new Error("That Fastmail message no longer has this attachment.");
    }
    return part as JmapBodyPart & { blobId: string };
  }

  async getMetadata(): Promise<FastmailAttachmentInfo> {
    const info = attachmentInfo(await this.#part());
    await this.#email.context.observe({
      title: "Read a Fastmail attachment",
      description: "Read the details of an attachment.",
    });
    return info;
  }

  async getContent(): Promise<ArrayBuffer> {
    const part = await this.#part();
    const info = attachmentInfo(part);
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`That attachment is ${info.size} bytes; getContent() returns files up to 10 MiB.`);
    }
    let bytes: Uint8Array;
    try {
      bytes = await this.#email.context.run(endpoint => jmapDownload(endpoint, {
        blobId: part.blobId, type: info.type, name: info.name ?? "attachment",
      }, MAX_ATTACHMENT_BYTES));
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        throw new Error("That attachment is over 10 MiB; getContent() returns files up to 10 MiB.",
          { cause: error });
      }
      throw error;
    }
    await this.#email.context.observe({
      title: "Read a Fastmail attachment",
      description: `Read an attachment of ${bytes.byteLength} bytes.`,
    });
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  async readPdf(): Promise<FastmailPdfText> {
    const part = await this.#part();
    const info = attachmentInfo(part);
    if (!isPdf(info.type, info.name)) throw new Error("This attachment is not a PDF.");
    const context = this.#email.context;
    const convert = context.convertPdf;
    if (!convert) throw new Error("PDF reading is not available on this deployment.");
    const blob = { blobId: part.blobId, type: info.type, name: info.name ?? "attachment.pdf" };
    // A text that reads the attachment again has those reads authorized as it is read, which may
    // be after this session is disposed, so it holds a queue of its own, and the pass its page
    // images are read from, until it ends. Any other text needs neither.
    const queue = context.queue.dup();
    const pages = forwardRangeReader(purpose => this.#openAgain(purpose, blob, queue), FASTMAIL_PDF);
    const release = () => {
      pages.release();
      queue[Symbol.dispose]();
    };
    try {
      const { text, hasText, transcribed, rereads } = await this.#convert(convert, blob, pages.readRange, queue);
      if (rereads) return { text: releasedAtEnd(text, release), hasText, transcribed };
      release();
      return { text, hasText, transcribed };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * The attachment's text as the conversion gives it, once the read has been authorized. Whatever
   * this throws, it has let go of what it opened: the download and the conversion.
   */
  async #convert(
    convert: PdfConverter, blob: { blobId: string; type: string; name: string },
    readRange: PdfRangeReader, queue: RpcStub<ApprovalQueue>,
  ): Promise<PdfRead> {
    const context = this.#email.context;
    const download = (await context.run(endpoint => jmapOpenDownload(endpoint, blob))).getReader();
    // The text must be converted from the whole file, so a conversion that answers before the
    // download has ended is refused. Only a read that is outstanding is timed: the conversion takes
    // the bytes at the pace of its own upload.
    const upload = pdfUpload(download, () => readOrStall(download));
    let converted: PdfRead | undefined;
    try {
      // A refusal to transcribe says what the file is like (scanned, how its pages are stored), so
      // it is authorized as the text is: it rides back as a value and is thrown only after.
      const outcome = await convert(upload.pdf, readRange).catch((error: unknown) => {
        if (error instanceof TranscriptionRefusal) return { refusal: error };
        throw error;
      });
      if (!("refusal" in outcome)) converted = outcome;
      if (!upload.whole()) throw new Error(FASTMAIL_PDF.conversionFailed);
      await context.observe({
        title: "Read a Fastmail attachment",
        description: "Read the text of a PDF attachment.",
      }, queue);
      if ("refusal" in outcome) throw outcome.refusal;
      return outcome;
    } catch (error) {
      await converted?.text.cancel().catch(() => undefined);
      await download.cancel().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Opens the attachment again for a text being read, which may be long after `readPdf()`
   * returned. Each open is a read of its own: the message is read again, so one deleted or moved
   * out of a bound folder stops the text, and the open is authorized before any of it is read.
   */
  async #openAgain(
    { page, again }: Parameters<PdfOpener>[0], blob: { blobId: string; type: string; name: string },
    queue: RpcStub<ApprovalQueue>,
  ): Promise<ReadableStream<Uint8Array>> {
    const part = await this.#part();
    // A blob ID names its bytes, so the same ID is the same file.
    if (part.blobId !== blob.blobId) throw new Error(FASTMAIL_PDF.changed);
    const context = this.#email.context;
    const opened = await context.run(endpoint => jmapOpenDownload(endpoint, blob));
    try {
      await context.observe({
        title: "Read a Fastmail attachment",
        description: page === undefined
          ? "Read a PDF attachment whole, to draw its pages and transcribe them."
          : `Read a PDF attachment's stored page images${again ? " again" : ""}, from page image ${page} on, to transcribe them.`,
      }, queue);
    } catch (error) {
      await opened.cancel().catch(() => undefined);
      throw error;
    }
    return opened;
  }
}
