// The mailbox session an agent or Gadget holds, and the conversation, message and attachment
// capabilities it hands out.
//
// Every read is one JMAP request with the connection's token (see `JmapConnection`). Every read that returns data reports the account it came from (`account/<id>`), and
// nothing is cached: a read shows Fastmail's current state with the session's pending changes
// replayed over it (`foldEmail`, `foldFolders`). Changes go through the kit's action set
// (`actions.ts`), each naming the messages it changes when it is submitted.

import { RpcTarget, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type { ActionSession } from "@gadgets/gatekeeper-kit/actions";
import { OffsetCursor } from "@gadgets/gatekeeper-kit/cursors";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import type { ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import {
  foldEmail, foldFolders, pendingEmailIds, provisionalFolderId,
  type ActionHost, type Actions, type FolderChange, type PendingAction,
} from "./actions.js";
import type { Outbox } from "./outbox.js";
import type { Letter } from "./compose.js";
import type { JmapConnection } from "./connection.js";
import { UNDELIVERED_ROLES, findFolder, folderNames, readFolders, type Folder } from "./folders.js";
import type { FastmailEmailHookTarget } from "./hooks.js";
import {
  SUBMISSION_CAPABILITY, jmapDownload, jmapOpenDownload, jmapRequest, type JmapCall, type JmapEndpoint,
  type JmapMailbox,
} from "./jmap.js";
import {
  FASTMAIL_PDF, TranscriptionRefusal, forwardRangeReader, isPdf, pdfUpload, readOrStall, releasedAtEnd,
  type PdfConverter, type PdfOpener, type PdfRangeReader, type PdfRead,
} from "./pdf.js";
import { accountSubresourceId } from "./resources.js";
import { checkWords, searchFilter, settle, type ResolvedSearch, type WordCheck } from "./search.js";
import { OutgoingEmailImpl, compose, getDraft, listDrafts, outgoingInfo, pendingReplies, pendingSend } from "./outgoing.js";
import type {
  Cursor, EmailAddress, EmailContent, FastmailAttachment, FastmailAttachmentEntry,
  FastmailAttachmentInfo, FastmailComposeOptions, FastmailDraft, FastmailDraftEntry, FastmailDraftInput,
  FastmailEmail, FastmailEmailEntry, FastmailEmailInfo, FastmailFolder, FastmailHeader,
  FastmailMailboxSession, FastmailPdfText, FastmailReplyOptions, FastmailScopedSession, FastmailSearch,
  FastmailSendAsAddress, FastmailSentEmailId, FastmailThread, FastmailThreadEntry, FastmailThreadInfo,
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

export type JmapAddress = { name?: string | null; email?: string | null };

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
  /** The session's handle on the binding's actions: what it submits, and what it sees pending. */
  actions: ActionSession<Actions>;
  /** What the binding's actions are applied through: its folder IDs, outbox and files. */
  host: ActionHost;
  /** The folder a folder connection is bound to, by ID; null for a whole-mailbox or search connection. */
  folderId(context: MailboxContext): Promise<string | null>;
  /** A search connection's search, resolved now; null for any other connection. */
  search(context: MailboxContext): Promise<ResolvedSearch | null>;
  /** What reads a PDF attachment's text; absent on a Worker without the Workers AI binding. */
  convertPdf?: PdfConverter;
  /** Binds a new-mail hook for the session's connection, or for one conversation of it. */
  subscribe(context: MailboxContext, threadId: string | undefined, hook: RpcStub<FastmailEmailHookTarget>): Promise<void>;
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
  readonly actions: ActionSession<Actions>;
  readonly folders: ProvisionalIds<string>;
  readonly outbox: Outbox;
  readonly files: ActionFileStore;
  readonly convertPdf?: PdfConverter;
  readonly #folderId: () => Promise<string | null>;
  readonly #searchOf: () => Promise<ResolvedSearch | null>;
  readonly #subscribe: SessionOptions["subscribe"];
  #folder?: Promise<string | null>;
  #search?: Promise<ResolvedSearch | null>;
  #roles?: Promise<Map<string, string>>;

  constructor(options: SessionOptions) {
    this.queue = options.queue;
    this.connection = options.connection;
    this.actions = options.actions;
    this.folders = options.host.folders;
    this.outbox = options.host.outbox;
    this.files = options.host.files;
    this.convertPdf = options.convertPdf;
    this.#folderId = () => options.folderId(this);
    this.#searchOf = () => options.search(this);
    this.#subscribe = options.subscribe;
  }

  /** Binds a new-mail hook for the connection, or for conversation `threadId`. */
  subscribe(threadId: string | undefined, hook: RpcStub<FastmailEmailHookTarget>): Promise<void> {
    return this.#subscribe(this, threadId, hook);
  }

  /** The changes this session sees pending, in replay order. Read afresh for every read. */
  pending(): PendingAction[] {
    return this.actions.pending();
  }

  /** `email` as the session's pending changes leave it. */
  fold<E extends JmapEmail>(email: E, pending: readonly PendingAction[] = this.pending()): E {
    return foldEmail(email, pending, id => this.folders.resolve(id));
  }

  /**
   * Every folder as the session's pending changes leave it, counts included: a message a pending
   * change moves, or marks read or unread, counts where it will be.
   */
  async foldedFolders(): Promise<Folder[]> {
    const pending = this.pending();
    const resolve = (id: string) => this.folders.resolve(id);
    const touched = pendingEmailIds(pending);
    const [folders, emails] = await Promise.all([
      readFolders(this.connection),
      touched.length === 0 ? [] : this.request(accountId => [
        ["Email/get", { accountId, ids: touched, properties: ["id", "mailboxIds", "keywords"] }, "e"],
      ]).then(results => (results.get("e") as GetResponse<JmapEmail>).list),
    ]);
    const folded = foldFolders(folders, pending, resolve);
    const byId = new Map(folded.map(folder => [folder.id, folder]));
    const count = (email: JmapEmail, sign: number) => {
      for (const id of Object.keys(email.mailboxIds)) {
        const folder = byId.get(id);
        if (folder === undefined || !email.mailboxIds[id]) continue;
        folder.totalEmails += sign;
        if (email.keywords?.$seen !== true) folder.unreadEmails += sign;
      }
    };
    for (const email of emails) {
      count(email, -1);
      count(foldEmail(email, pending, resolve), 1);
    }
    return folded;
  }

  /**
   * Submits a change, fenced to the account pinned at connect.
   * @throws When Fastmail gave the token read-only access, before anything is submitted.
   */
  async submit<K extends keyof Actions>(kind: K, payload: Actions[K]): Promise<void> {
    const { accountId, isReadOnly } = await this.run(async (_, mailbox) => mailbox);
    if (isReadOnly) {
      throw new Error("This Fastmail connection is read only: its token can't change mail. "
        + "Reconnect Fastmail with a token that has full Email access.");
    }
    await this.actions.submit(kind, payload, { fence: { generation: accountId } });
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

  /** The bound folder's ID, or null for a whole mailbox or a search. */
  folderId(): Promise<string | null> {
    this.#folder ??= this.#folderId();
    this.#folder.catch(() => { this.#folder = undefined; });
    return this.#folder;
  }

  /** A search connection's search, resolved once per session; null for any other connection. */
  search(): Promise<ResolvedSearch | null> {
    this.#search ??= this.#searchOf();
    this.#search.catch(() => { this.#search = undefined; });
    return this.#search;
  }

  /** Whether the connection sees less than the whole mailbox: one folder, or what a search finds. */
  async narrowed(): Promise<boolean> {
    return await this.folderId() !== null || await this.search() !== null;
  }

  /**
   * What drafts started through this connection are filed under: its folder, `search` for a
   * search connection, or null for the whole mailbox, which sees every draft.
   */
  async draftScope(): Promise<string | null> {
    return await this.folderId() ?? (await this.search() === null ? null : "search");
  }

  /** The mailbox's folders by role (`inbox`, `junk`, `trash`, …), read once per session. */
  roles(): Promise<Map<string, string>> {
    this.#roles ??= readFolders(this.connection).then(folders => new Map(folders
      .filter(folder => folder.role !== null).map(folder => [folder.role!, folder.id])));
    this.#roles.catch(() => { this.#roles = undefined; });
    return this.#roles;
  }

  /**
   * Which of `emails`, as Fastmail has them, the connection sees once `pending` is folded into
   * them: all on a whole mailbox, those in its folder on a folder connection, and those its search
   * finds on a search connection. A search's word conditions are asked of Fastmail, for the
   * messages nothing else settles, except those in `known`: messages Fastmail's query of the
   * search just returned, which no pending change touches.
   * @param emails Messages read with at least {@link MATCH_PROPERTIES}.
   */
  async visible(
    emails: readonly JmapEmail[], pending: readonly PendingAction[] = this.pending(), known: ReadonlySet<string> = new Set(),
  ): Promise<Map<string, boolean>> {
    const folderId = await this.folderId();
    const search = await this.search();
    const touched = new Set(pendingEmailIds(pending));
    const verdicts = new Map<string, boolean>();
    const checks: WordCheck[] = [];
    for (const email of emails) {
      const folded = this.fold(email, pending);
      if (search === null) {
        verdicts.set(email.id, visibleIn(folderId, folded));
      } else if (known.has(email.id) && !touched.has(email.id)) {
        verdicts.set(email.id, true);
      } else {
        const settled = settle(search, folded);
        if (typeof settled === "boolean") verdicts.set(email.id, settled);
        else checks.push({ id: email.id, receivedAt: email.receivedAt, filter: settled });
      }
    }
    if (checks.length > 0) {
      const found = await checkWords(calls => this.request(calls), checks);
      checks.forEach((check, index) => verdicts.set(check.id, found[index]));
    }
    return verdicts;
  }

  /** Whether the connection sees `email`, already folded with what is pending. */
  async canSee(email: JmapEmail): Promise<boolean> {
    return (await this.visible([email], [])).get(email.id) === true;
  }
}

/** What {@link MailboxContext.visible} reads of a message to test it against a search. */
export const MATCH_PROPERTIES = ["id", "receivedAt", "mailboxIds", "keywords", "size", "hasAttachment"];

/**
 * Which rows a cursor's connection sees, kept in step with what is pending: a row's answer is
 * asked once, and again only when a pending change touches it, since nothing else can change it.
 */
class Verdicts {
  readonly #context: MailboxContext;
  readonly #seen = new Map<string, boolean>();
  /** Messages Fastmail's query of the connection's search returned. */
  readonly known = new Set<string>();
  #pending: readonly PendingAction[];

  constructor(context: MailboxContext, pending: readonly PendingAction[]) {
    this.#context = context;
    this.#pending = pending;
  }

  /** Asks about the messages of `emails` not yet asked about. */
  async judge(emails: readonly JmapEmail[]): Promise<void> {
    const fresh = emails.filter(email => !this.#seen.has(email.id));
    if (fresh.length === 0) return;
    for (const [id, seen] of await this.#context.visible(fresh, this.#pending, this.known)) this.#seen.set(id, seen);
  }

  /** Takes `pending` as what is pending now, asking again about the messages of `emails` it, or what it replaces, touches. */
  async refresh(pending: readonly PendingAction[], emails: readonly JmapEmail[]): Promise<void> {
    const touched = new Set([...pendingEmailIds(this.#pending), ...pendingEmailIds(pending)]);
    this.#pending = pending;
    for (const email of emails) if (touched.has(email.id)) this.#seen.delete(email.id);
    await this.judge(emails);
  }

  sees(id: string): boolean {
    return this.#seen.get(id) === true;
  }
}

/** Whether a connection bound to `folderId` (null for the whole mailbox) may see a message. */
function visibleIn(folderId: string | null, email: Pick<JmapEmail, "mailboxIds">): boolean {
  return folderId === null || email.mailboxIds[folderId] === true;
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

export function addresses(list: JmapAddress[] | null | undefined): EmailAddress[] {
  return (list ?? []).filter(entry => typeof entry.email === "string" && entry.email !== "")
    .map(entry => entry.name ? { address: entry.email!, name: entry.name } : { address: entry.email! });
}

/** A message's metadata as a connection bound to `folderId` sees it. */
function emailInfo(folderId: string | null, email: JmapEmail): FastmailEmailInfo {
  const keywords = email.keywords ?? {};
  return {
    id: email.id,
    threadId: email.threadId,
    folderIds: folderId === null
      ? Object.keys(email.mailboxIds).filter(id => email.mailboxIds[id])
      // Mail this connection sent opens on it from outside its folder.
      : email.mailboxIds[folderId] ? [folderId] : [],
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
 * A listing or search: the JMAP filter Fastmail runs, and the same conditions tested here on a
 * message, so a message a pending change moves, or marks, can be judged as it will be.
 */
type EmailQuery = {
  /** The connection's bound folder, or null for the whole mailbox or a search. */
  folderId: string | null;
  filter: object;
  /**
   * Whether `email` meets every condition of the caller's search, and the Inbox for a whole
   * mailbox's listing, that this side can test: all but word searches. What the connection sees
   * at all is {@link MailboxContext.visible}'s to say.
   */
  matches(email: JmapEmail): boolean;
  /** Whether `matches` tests every condition, so it can find messages Fastmail's query can't yet. */
  complete: boolean;
};

/**
 * The query for a listing (`search` undefined) or search, or null when nothing on this connection
 * can match it: a folder connection asked about another folder.
 */
async function emailQuery(context: MailboxContext, search?: FastmailSearch): Promise<EmailQuery | null> {
  const folderId = await context.folderId();
  const bound = await context.search();
  const conditions: object[] = [];
  const tests: ((email: JmapEmail) => boolean)[] = [];
  const inFolder = (id: string) => {
    conditions.push({ inMailbox: id });
    tests.push(email => email.mailboxIds[id] === true);
  };
  if (folderId !== null) {
    if (search?.folderId !== undefined && search.folderId !== folderId) return null;
    inFolder(folderId);
  } else if (bound !== null) {
    // The connection's search decides whether Junk and Trash are in it.
    conditions.push(searchFilter(bound));
    if (search?.folderId !== undefined) inFolder(context.folders.resolve(search.folderId));
  } else if (search === undefined) {
    const inbox = (await context.roles()).get("inbox");
    if (inbox === undefined) throw new Error("This Fastmail account has no Inbox.");
    inFolder(inbox);
  } else if (search.folderId !== undefined) {
    inFolder(context.folders.resolve(search.folderId));
  } else {
    // Gmail's default: Junk and Trash only when asked for by folder. A message also in another
    // folder is still found, as it is in that folder too.
    const roles = await context.roles();
    const hidden = ["junk", "trash"].flatMap(role => roles.get(role) ?? []);
    if (hidden.length > 0) {
      conditions.push({ inMailboxOtherThan: hidden });
      tests.push(email => Object.keys(email.mailboxIds).some(id => email.mailboxIds[id] && !hidden.includes(id)));
    }
  }
  let complete = true;
  if (search !== undefined) {
    for (const field of ["text", "from", "to", "cc", "subject", "body"] as const) {
      const words = search[field]?.trim();
      if (words) {
        conditions.push({ [field]: words });
        complete = false;
      }
    }
    if (search.after !== undefined) {
      const after = utcDate(search.after, "after");
      conditions.push({ after });
      tests.push(email => Date.parse(email.receivedAt) >= Date.parse(after));
    }
    if (search.before !== undefined) {
      const before = utcDate(search.before, "before");
      conditions.push({ before });
      tests.push(email => Date.parse(email.receivedAt) < Date.parse(before));
    }
    if (search.hasAttachment !== undefined) {
      const wanted = search.hasAttachment;
      conditions.push({ hasAttachment: wanted });
      tests.push(email => (email.hasAttachment === true) === wanted);
    }
    if (search.isUnread !== undefined) {
      const wanted = search.isUnread;
      conditions.push(wanted ? { notKeyword: "$seen" } : { hasKeyword: "$seen" });
      tests.push(email => (email.keywords?.$seen !== true) === wanted);
    }
    if (search.isFlagged !== undefined) {
      const wanted = search.isFlagged;
      conditions.push(wanted ? { hasKeyword: "$flagged" } : { notKeyword: "$flagged" });
      tests.push(email => (email.keywords?.$flagged === true) === wanted);
    }
  }
  return {
    folderId,
    // One condition per property, so two keyword tests can't overwrite each other.
    filter: conditions.length === 1 ? conditions[0] : { operator: "AND", conditions },
    matches: email => tests.every(test => test(email)),
    complete,
  };
}

const NEWEST_FIRST = [{ property: "receivedAt", isAscending: false }];

/** What a listing or search was, for the approver. */
function describeQuery(search: FastmailSearch | undefined): string {
  if (search === undefined) return "the newest mail";
  const text = JSON.stringify(search);
  return `mail matching ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
}

// -- Cursors ----------------------------------------------------------------------------------

/** Newest first, as `compare` of a cursor wants it: negative when `a` lists first. */
function byNewest(a: string, b: string): number {
  return b.localeCompare(a);
}

/**
 * The messages a pending change touches, as Fastmail has them now, that the change brings into
 * `query`'s listing: ones Fastmail's own query can't find yet. Empty for a word search, which only
 * Fastmail can run.
 */
async function joining(context: MailboxContext, query: EmailQuery, pending: readonly PendingAction[]): Promise<JmapEmail[]> {
  const touched = pendingEmailIds(pending);
  if (!query.complete || touched.length === 0) return [];
  const results = await context.request(accountId => [
    ["Email/get", { accountId, ids: touched, properties: SUMMARY_PROPERTIES }, "e"],
  ]);
  const emails = (results.get("e") as GetResponse<JmapEmail>).list;
  const [before, after] = await Promise.all([context.visible(emails, []), context.visible(emails, pending)]);
  return emails.filter(email => !(before.get(email.id) && query.matches(email))
    && after.get(email.id) && query.matches(context.fold(email, pending)));
}

/**
 * Pages messages newest first, each page one JMAP request. Each message is shown as the session's
 * pending changes leave it: one they take out of the listing is dropped, and one they bring in is
 * served at its place.
 */
async function emailCursor(
  context: MailboxContext, query: EmailQuery | null, description: string,
): Promise<Cursor<FastmailEmailEntry>> {
  let pending = context.pending();
  // What Fastmail said of each row, folded again with what is pending as the row is served.
  const raw = new Map<string, JmapEmail>();
  const verdicts = new Verdicts(context, pending);
  const entry = (email: JmapEmail): FastmailEmailEntry[] => {
    const folded = context.fold(email, pending);
    if (query === null || !verdicts.sees(email.id) || !query.matches(folded)) return [];
    return [{ info: emailInfo(query.folderId, folded), email: new EmailImpl(context, email.id) }];
  };
  const joined = query === null ? [] : await joining(context, query, pending);
  for (const email of joined) raw.set(email.id, email);
  await verdicts.judge(joined);
  // The walk can outlive the call that made it, so it holds its own approval-queue stub.
  const walk = context.queue.dup();
  return new OffsetCursor<FastmailEmailEntry>({
    pageSize: EMAIL_PAGE_SIZE,
    remotePageSize: EMAIL_PAGE_SIZE,
    dispose: () => walk[Symbol.dispose](),
    fetchPage: async (position, limit) => {
      if (query === null) return [];
      const results = await context.request(accountId => [
        ["Email/query", { accountId, filter: query.filter, sort: NEWEST_FIRST, position, limit }, "q"],
        ["Email/get", {
          accountId, "#ids": ref("q", "Email/query", "/ids"), properties: SUMMARY_PROPERTIES,
        }, "e"],
      ]);
      const ids = (results.get("q") as { ids: string[] }).ids;
      const byId = new Map((results.get("e") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
      const emails = ids.flatMap(id => byId.get(id) ?? []);
      for (const email of emails) {
        raw.set(email.id, email);
        verdicts.known.add(email.id);
      }
      await verdicts.judge(emails);
      return emails.map(email => ({
        info: emailInfo(query.folderId, email),
        email: new EmailImpl(context, email.id),
      }));
    },
    refresh: async () => {
      pending = context.pending();
      await verdicts.refresh(pending, [...raw.values()]);
    },
    overlay: row => entry(raw.get(row.info.id)!),
    inject: {
      items: joined.flatMap(entry).toSorted((a, b) => byNewest(a.info.receivedAt, b.info.receivedAt)),
      compare: (a, b) => byNewest(a.info.receivedAt, b.info.receivedAt),
      revalidate: row => entry(raw.get(row.info.id)!)[0] ?? null,
      identity: row => row.info.id,
      // Each is a message read from Fastmail.
      authorize: true,
    },
    authorizePage: (items, { terminal }) => context.observe({
      title: "Read Fastmail messages",
      description: terminal
        ? `Looked for ${description}; there was no more.`
        : `Read ${items.length} messages: ${description}.`,
    }, walk),
  });
}

/** Conversations newest first, by their newest visible message. */
function byLatest(a: FastmailThreadEntry, b: FastmailThreadEntry): number {
  return byNewest(a.info.latestReceivedAt, b.info.latestReceivedAt);
}

/** A conversation's messages as Fastmail has them, and the one a query matched, if any. */
type RawThread = { members: JmapEmail[]; matchedId: string | null };

/**
 * Pages conversations newest first. Fastmail finds the newest matching message of each
 * conversation; each conversation's summary covers the messages of it this connection can see,
 * as the session's pending changes leave them. One whose matched message they take out of the
 * listing is dropped, and one they bring a message of into it is served at its place.
 */
async function threadCursor(
  context: MailboxContext, query: EmailQuery | null, description: string,
): Promise<Cursor<FastmailThreadEntry>> {
  let pending = context.pending();
  const raw = new Map<string, RawThread>();
  const verdicts = new Verdicts(context, pending);
  const entry = (threadId: string): FastmailThreadEntry[] => {
    const thread = raw.get(threadId)!;
    if (query === null) return [];
    const folded = thread.members.map(email => context.fold(email, pending));
    const visible = folded.filter(email => verdicts.sees(email.id));
    const matched = visible.find(email => email.id === thread.matchedId);
    // A word search's other matches are Fastmail's to find; a complete query can test them all.
    const keep = (matched !== undefined && query.matches(matched))
      || (query.complete && visible.some(email => query.matches(email)));
    if (!keep || visible.length === 0) return [];
    return [{ info: threadInfo(threadId, visible), thread: new ThreadImpl(context, threadId) }];
  };
  const readThreads = async (threadIds: string[]) => {
    if (threadIds.length === 0) return new Map<string, JmapEmail[]>();
    const results = await context.request(accountId => [
      ["Thread/get", { accountId, ids: threadIds }, "t"],
      ["Email/get", {
        accountId, "#ids": ref("t", "Thread/get", "/list/*/emailIds"), properties: SUMMARY_PROPERTIES,
      }, "e"],
    ]);
    return membersOf(results);
  };
  const joined = query === null ? [] : await joining(context, query, pending);
  const joinedThreads = await readThreads([...new Set(joined.map(email => email.threadId))]);
  for (const [threadId, members] of joinedThreads) raw.set(threadId, { members, matchedId: null });
  await verdicts.judge([...joinedThreads.values()].flat());
  const walk = context.queue.dup();
  return new OffsetCursor<FastmailThreadEntry>({
    pageSize: THREAD_PAGE_SIZE,
    remotePageSize: THREAD_PAGE_SIZE,
    dispose: () => walk[Symbol.dispose](),
    fetchPage: async (position, limit) => {
      if (query === null) return [];
      const results = await context.request(accountId => [
        ["Email/query", {
          accountId, filter: query.filter, sort: NEWEST_FIRST, collapseThreads: true, position, limit,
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
      const members = membersOf(results);
      for (const id of matched.keys()) verdicts.known.add(id);
      await verdicts.judge([...matched.values(), ...[...members.values()].flat()]);
      const entries: FastmailThreadEntry[] = [];
      for (const id of ids) {
        const match = matched.get(id);
        if (match === undefined) continue;
        // The message Fastmail matched is a member, even when it moved since the query.
        const list = members.get(match.threadId) ?? [];
        raw.set(match.threadId, {
          members: list.some(email => email.id === match.id) ? list : [...list, match],
          matchedId: match.id,
        });
        const visible = list.filter(email => verdicts.sees(email.id));
        entries.push({
          info: threadInfo(match.threadId, visible.length > 0 ? visible : [match]),
          thread: new ThreadImpl(context, match.threadId),
        });
      }
      return entries;
    },
    refresh: async () => {
      pending = context.pending();
      await verdicts.refresh(pending, [...raw.values()].flatMap(thread => thread.members));
    },
    overlay: row => entry(row.info.id),
    inject: {
      items: [...joinedThreads.keys()].flatMap(entry).toSorted(byLatest),
      compare: byLatest,
      revalidate: row => entry(row.info.id)[0] ?? null,
      identity: row => row.info.id,
      authorize: true,
    },
    authorizePage: (items, { terminal }) => context.observe({
      title: "Read Fastmail conversations",
      description: terminal
        ? `Looked for ${description}; there was no more.`
        : `Read ${items.length} conversations: ${description}.`,
    }, walk),
  });
}

/** Each conversation's messages, oldest first, from a `Thread/get` ("t") and `Email/get` ("e"). */
function membersOf(results: Map<string, Record<string, unknown>>): Map<string, JmapEmail[]> {
  const emails = new Map((results.get("e") as GetResponse<JmapEmail>).list.map(email => [email.id, email]));
  return new Map((results.get("t") as GetResponse<{ id: string; emailIds: string[] }>).list
    .map(thread => [thread.id, thread.emailIds.flatMap(id => emails.get(id) ?? [])]));
}

// -- Changes ----------------------------------------------------------------------------------

/** How each message of a change is named to the approver: its subject and sender. */
function summary(email: JmapEmail): string {
  const from = addresses(email.from)[0]?.address ?? "unknown sender";
  return `${email.subject || "(no subject)"} - from ${from}`;
}

/** The folders a change names, by ID, with their names, for the approver. */
async function namesOf(context: MailboxContext, ids: string[]): Promise<Record<string, string>> {
  const folders = await context.foldedFolders();
  return Object.fromEntries(ids.map(id => [id, folders.find(folder => folder.id === id)?.name ?? id]));
}

/**
 * A folder a change moves mail into or out of, by the ID the caller gave, checked to exist (a
 * pending create counts). A created folder's provisional ID is kept until Fastmail has it.
 */
async function existingFolder(context: MailboxContext, folderId: string): Promise<Folder> {
  const id = context.folders.resolve(folderId);
  const folder = (await context.foldedFolders()).find(each => each.id === id);
  if (folder === undefined) throw new Error(`This Fastmail mailbox has no folder ${folderId}.`);
  return folder;
}

function wholeMailboxOnly(method: string): Error {
  return new Error(`${method} needs a connection to the whole Fastmail mailbox, not one folder or search.`);
}

/** What a message change does, given the messages it is to change, as the session sees them now. */
type MessageChange =
  | { kind: "markRead" | "flag"; set: boolean }
  | { kind: "archive" | "trash" }
  | { kind: "file"; operation: "move" | "add" | "remove"; folderId: string };

/**
 * Submits `change` for `emails`, which the connection can see, folded with what is pending.
 * Messages it would not change are left out, and nothing is submitted when none is left.
 */
async function submitChange(context: MailboxContext, emails: JmapEmail[], change: MessageChange): Promise<void> {
  const folderId = await context.folderId();
  if ("set" in change) {
    const keyword = change.kind === "markRead" ? "$seen" : "$flagged";
    const targets = emails.filter(email => (email.keywords?.[keyword] === true) !== change.set);
    if (targets.length === 0) return;
    await context.submit(change.kind, {
      emailIds: targets.map(email => email.id), summaries: targets.map(summary), set: change.set,
    });
    return;
  }
  const roles = await context.roles();
  let payload: Omit<FolderChange, "emailIds" | "summaries" | "folderNames">;
  let targets = emails;
  if (change.kind === "archive") {
    const archive = roles.get("archive");
    if (archive === undefined) throw new Error("This Fastmail account has no Archive folder.");
    // From the Inbox on a whole mailbox; from the bound folder on a folder connection.
    const from = folderId ?? roles.get("inbox");
    if (from === undefined) throw new Error("This Fastmail account has no Inbox.");
    if (from === archive) throw new Error("This folder is the Archive folder: its mail is archived already.");
    targets = emails.filter(email => email.mailboxIds[from] === true);
    payload = { operation: "archive", add: archive, remove: [from] };
  } else if (change.kind === "trash") {
    const trash = roles.get("trash");
    if (trash === undefined) throw new Error("This Fastmail account has no Trash folder.");
    targets = emails.filter(email => Object.keys(email.mailboxIds).some(id => email.mailboxIds[id] && id !== trash));
    payload = { operation: "trash", add: trash, remove: "all" };
  } else if ("folderId" in change) {
    const folder = await existingFolder(context, change.folderId);
    const id = folder.id;
    if (change.operation === "move") {
      targets = emails.filter(email => Object.keys(email.mailboxIds).some(each => email.mailboxIds[each] && each !== id)
        || email.mailboxIds[id] !== true);
      payload = { operation: "move", add: id, remove: "all" };
    } else if (change.operation === "add") {
      targets = emails.filter(email => email.mailboxIds[id] !== true);
      payload = { operation: "add", add: id, remove: [] };
    } else {
      targets = emails.filter(email => email.mailboxIds[id] === true);
      const only = targets.filter(email => Object.keys(email.mailboxIds).filter(each => email.mailboxIds[each]).length === 1);
      if (only.length > 0) {
        throw new Error(`${only.length === 1 ? "A message is" : `${only.length} messages are`} in no other `
          + "folder, so it can't be taken out of this one: move it instead.");
      }
      payload = { operation: "remove", add: null, remove: [id] };
    }
  } else {
    throw new Error(`Unknown change ${change.kind}.`);
  }
  if (targets.length === 0) return;
  const named = [...(payload.add === null ? [] : [payload.add]), ...(payload.remove === "all" ? [] : payload.remove)];
  await context.submit(change.kind, {
    ...payload,
    emailIds: targets.map(email => email.id),
    summaries: targets.map(summary),
    folderNames: await namesOf(context, named),
  });
}

/** A folder name a user could type, checked as Fastmail would take it. */
function folderName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > 255) throw new Error("A Fastmail folder name must be 1 to 255 characters.");
  if ([...trimmed].some(char => char === "/" || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) throw new Error("A Fastmail folder name can't hold a slash or a control character.");
  return trimmed;
}

// -- Capabilities -----------------------------------------------------------------------------

/** Read access to the messages a connection can see, and changes to them: the whole mailbox, or one folder. */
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
    return await threadCursor(this.context, await emailQuery(this.context), describeQuery(undefined));
  }

  async searchThreads(search: FastmailSearch): Promise<Cursor<FastmailThreadEntry>> {
    return await threadCursor(this.context, await emailQuery(this.context, search), describeQuery(search));
  }

  async listEmails(): Promise<Cursor<FastmailEmailEntry>> {
    return await emailCursor(this.context, await emailQuery(this.context), describeQuery(undefined));
  }

  async searchEmails(search: FastmailSearch): Promise<Cursor<FastmailEmailEntry>> {
    return await emailCursor(this.context, await emailQuery(this.context, search), describeQuery(search));
  }

  /**
   * A message ID is unguessable, so opening one discloses nothing; its reads authorize themselves.
   * The ID a send returned opens what it sent: its pending send until Fastmail has delivered it.
   */
  async getEmail(id: string): Promise<FastmailEmail> {
    const sent = this.context.outbox.sent(id);
    if (sent === undefined) {
      const email = new EmailImpl(this.context, id);
      await email.read(["id"]);
      return email;
    }
    const letter = sent === null ? pendingSend(this.context, id) : undefined;
    if (letter !== undefined) return new OutgoingEmailImpl(this.context, letter);
    // Delivered, though the apply that delivered it may not have lived to record it.
    const delivered = sent ?? ((await this.context.request(accountId => [
      ["Email/query", { accountId, filter: { header: ["Message-ID", `<${id}>`] } }, "q"],
    ])).get("q") as { ids: string[] }).ids[0];
    if (delivered === undefined) throw new Error("That Fastmail message was not sent.");
    if (sent === null) this.context.outbox.delivered(id, delivered);
    const email = new EmailImpl(this.context, delivered, true);
    await email.read(["id"]);
    return email;
  }

  async getThread(id: string): Promise<FastmailThread> {
    const thread = new ThreadImpl(this.context, id);
    await thread.visible();
    return thread;
  }

  async listDrafts(): Promise<Cursor<FastmailDraftEntry>> {
    return await listDrafts(this.context);
  }

  async getDraft(id: string): Promise<FastmailDraft> {
    return await getDraft(this.context, id);
  }

  async subscribeNewEmails(hook: RpcStub<FastmailEmailHookTarget>): Promise<void> {
    await this.context.subscribe(undefined, hook);
  }
}

/** A whole mailbox: the scoped session's reads and changes, and its folders. */
@validateRpc()
export class MailboxSessionImpl extends ScopedSessionImpl implements FastmailMailboxSession {
  async listFolders(): Promise<FastmailFolder[]> {
    const all = await this.context.foldedFolders();
    const folders = all.map(folder => ({ ...folder, path: folderNames(all, folder).join("/") }))
      .toSorted((a, b) => a.path.localeCompare(b.path));
    await this.context.observe({
      title: "List Fastmail folders",
      description: `Read the ${folders.length} folders of the connected Fastmail mailbox.`,
    });
    return folders;
  }

  async createFolder(name: string, parentId?: string): Promise<FastmailFolder> {
    const wanted = folderName(name);
    const folders = await this.context.foldedFolders();
    const parent = parentId === undefined ? null : await existingFolder(this.context, parentId);
    if (folders.some(folder => folder.parentId === (parent?.id ?? null) && folder.name === wanted)) {
      throw new Error(`${parent === null ? "The top level" : `The folder ${parent.name}`} already has a folder named ${wanted}.`);
    }
    const provisional = this.context.folders.allocate(provisionalFolderId, { kind: "folder" });
    const parentPath = parent === null ? null : folderNames(folders, parent).join("/");
    await this.context.submit("folderCreate", { ref: provisional, name: wanted, parentId: parent?.id ?? null, parentPath });
    await this.context.observe({
      title: "Create a Fastmail folder",
      description: "Read where the new folder sits.",
    });
    return {
      id: provisional, name: wanted, path: parentPath === null ? wanted : `${parentPath}/${wanted}`, role: null,
      parentId: parent?.id ?? null, totalEmails: 0, unreadEmails: 0,
    };
  }

  async renameFolder(folderId: string, name: string): Promise<FastmailFolder> {
    const wanted = folderName(name);
    const folder = await existingFolder(this.context, folderId);
    if (folder.role !== null) throw new Error(`Fastmail's own ${folder.name} folder can't be renamed.`);
    const folders = await this.context.foldedFolders();
    if (folders.some(each => each.id !== folder.id && each.parentId === folder.parentId && each.name === wanted)) {
      throw new Error(`There is already a folder named ${wanted} beside it.`);
    }
    await this.context.submit("folderRename", { folderId: folder.id, name: wanted, oldName: folder.name });
    const renamed = { ...folder, name: wanted };
    const path = folderNames(folders.map(each => each.id === folder.id ? renamed : each), renamed).join("/");
    await this.context.observe({
      title: "Rename a Fastmail folder",
      description: "Read the renamed folder's place and counts.",
    });
    return { ...renamed, path };
  }

  async deleteFolder(folderId: string): Promise<void> {
    const folder = await existingFolder(this.context, folderId);
    if (folder.role !== null) throw new Error(`Fastmail's own ${folder.name} folder can't be deleted.`);
    const folders = await this.context.foldedFolders();
    if (folder.totalEmails > 0 || folders.some(each => each.parentId === folder.id)) {
      throw new Error(`The folder ${folder.name} isn't empty: move its messages and folders out first.`);
    }
    await this.context.submit("folderDelete", { folderId: folder.id, name: folder.name });
  }

  async send(to: string[], subject: string, body: string, options?: FastmailComposeOptions): Promise<FastmailSentEmailId> {
    return await compose.send(this.context, to, subject, body, options);
  }

  async createDraft(draft: FastmailDraftInput): Promise<FastmailDraft> {
    return await compose.draft(this.context, draft);
  }
}

/** One conversation: the messages of it the connection can see. */
@validateRpc()
export class ThreadImpl extends RpcTarget implements FastmailThread {
  readonly #context: MailboxContext;
  readonly #id: string;

  constructor(context: MailboxContext, id: string) {
    super();
    this.#context = context;
    this.#id = id;
  }

  /**
   * Its visible messages, oldest first, as the session's pending changes leave them.
   * @throws When the connection can see none of them.
   */
  async visible(properties: string[] = SUMMARY_PROPERTIES): Promise<(JmapEmail & Record<string, unknown>)[]> {
    const results = await this.#context.request(accountId => [
      ["Thread/get", { accountId, ids: [this.#id] }, "t"],
      ["Email/get", {
        accountId, "#ids": ref("t", "Thread/get", "/list/*/emailIds"),
        properties: [...new Set([...properties, ...MATCH_PROPERTIES])],
      }, "e"],
    ]);
    const pending = this.#context.pending();
    const members = (membersOf(results).get(this.#id) ?? []) as (JmapEmail & Record<string, unknown>)[];
    const seen = await this.#context.visible(members, pending);
    const visible = members.filter(email => seen.get(email.id)).map(email => this.#context.fold(email, pending));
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
    const entries = await this.#entries(await this.visible(), () => true);
    await this.#context.observe({
      title: "Read a Fastmail conversation",
      description: `Read the ${entries.length} messages of a conversation.`,
    });
    return entries;
  }

  async emailsVisibleTo(address: string): Promise<FastmailEmailEntry[]> {
    const wanted = address.trim().toLowerCase();
    const on = (lists: (JmapAddress[] | null | undefined)[]) =>
      lists.some(list => addresses(list).some(entry => entry.address.toLowerCase() === wanted));
    const visible = (await this.visible([...SUMMARY_PROPERTIES, "bcc"]))
      .filter(email => on([email.from, email.to, email.cc, email.bcc as JmapAddress[] | undefined]));
    const entries = await this.#entries(visible, letter =>
      [letter.from, ...letter.to, ...letter.cc, ...letter.bcc].some(each => each.email.toLowerCase() === wanted));
    await this.#context.observe({
      title: "Read a Fastmail conversation",
      description: `Read the ${entries.length} messages of a conversation one person has seen.`,
    });
    return entries;
  }

  /** Checks the connection can see the conversation, which discloses nothing it returns. */
  async subscribeNewEmails(hook: RpcStub<FastmailEmailHookTarget>): Promise<void> {
    await this.visible(["id"]);
    await this.#context.subscribe(this.#id, hook);
  }

  /** Entries for `emails`, then for the replies to the conversation being sent that `include` keeps. */
  async #entries(emails: JmapEmail[], include: (letter: Letter) => boolean): Promise<FastmailEmailEntry[]> {
    const folderId = await this.#context.folderId();
    return [
      ...emails.map(email => ({ info: emailInfo(folderId, email), email: new EmailImpl(this.#context, email.id) })),
      ...pendingReplies(this.#context, this.#id).filter(include)
        .map(letter => ({ info: outgoingInfo(letter), email: new OutgoingEmailImpl(this.#context, letter) })),
    ];
  }

  /**
   * The visible messages up to and including `lastEmailId`, by when they arrived; all of them
   * without it.
   */
  async #through(lastEmailId: string | undefined): Promise<JmapEmail[]> {
    const visible = await this.visible();
    if (lastEmailId === undefined) return visible;
    const last = visible.find(email => email.id === lastEmailId);
    if (last === undefined) throw new Error("lastEmailId names no message of this conversation this connection can see.");
    return visible.filter(email => email.receivedAt <= last.receivedAt);
  }

  async archive(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "archive" });
  }

  async trash(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "trash" });
  }

  async markRead(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "markRead", set: true });
  }

  async markUnread(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "markRead", set: false });
  }

  async flag(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "flag", set: true });
  }

  async unflag(lastEmailId?: string): Promise<void> {
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "flag", set: false });
  }

  async moveToFolder(folderId: string, lastEmailId?: string): Promise<void> {
    await this.#file("moveToFolder", "move", folderId, lastEmailId);
  }

  async addToFolder(folderId: string, lastEmailId?: string): Promise<void> {
    await this.#file("addToFolder", "add", folderId, lastEmailId);
  }

  async removeFromFolder(folderId: string, lastEmailId?: string): Promise<void> {
    await this.#file("removeFromFolder", "remove", folderId, lastEmailId);
  }

  async #file(method: string, operation: "move" | "add" | "remove", folderId: string, lastEmailId?: string) {
    if (await this.#context.narrowed()) throw wholeMailboxOnly(method);
    await submitChange(this.#context, await this.#through(lastEmailId), { kind: "file", operation, folderId });
  }
}

/** One message. */
/**
 * Delivers message `emailId` to a new-mail hook's firing, if it is new mail the hook watches for
 * as the session sees it now: in the conversation `threadId`, where the connection can see it, or
 * else where the connection lists (its folder, what its search finds, or the Inbox). Drafts, sent
 * mail, junk and trash are never delivered, nor a message deleted since it arrived. Nothing is
 * read for the hook, or authorized, unless it is delivered.
 */
export async function deliverNewEmail(
  context: MailboxContext, threadId: string | undefined, emailId: string, hook: RpcStub<FastmailEmailHookTarget>,
): Promise<void> {
  const results = await context.request(accountId => [
    ["Email/get", { accountId, ids: [emailId], properties: SUMMARY_PROPERTIES }, "e"],
  ]);
  const found = (results.get("e") as GetResponse<JmapEmail>).list[0];
  if (found === undefined || found.id !== emailId) return;
  const pending = context.pending();
  const email = context.fold(found, pending);
  if (email.keywords?.$draft === true) return;
  const roles = await context.roles();
  const undelivered = UNDELIVERED_ROLES.flatMap(role => roles.get(role) ?? []);
  if (undelivered.some(id => email.mailboxIds[id] === true)) return;
  const folderId = await context.folderId();
  const narrowed = await context.narrowed();
  if (threadId !== undefined && email.threadId !== threadId) return;
  if (threadId !== undefined || narrowed) {
    if (!(await context.visible([found], pending)).get(emailId)) return;
  } else {
    const inbox = roles.get("inbox");
    if (inbox === undefined || email.mailboxIds[inbox] !== true) return;
  }
  const info = emailInfo(folderId, email);
  await context.observe({
    title: "Read a new Fastmail message",
    description: "Read the details of a new message this hook watches for.",
  });
  await hook.receiveEmail({ info, email: new EmailImpl(context, emailId) });
}

@validateRpc()
export class EmailImpl extends RpcTarget implements FastmailEmail {
  readonly #context: MailboxContext;
  readonly #id: string;
  readonly #sentHere: boolean;

  /** @param sentHere Whether this connection sent it, which opens it from outside a bound folder. */
  constructor(context: MailboxContext, id: string, sentHere = false) {
    super();
    this.#context = context;
    this.#id = id;
    this.#sentHere = sentHere;
  }

  /**
   * Reads the message's `properties`, as the session's pending changes leave it, checking the
   * connection can see it now.
   * @throws When it doesn't exist or the connection can't see it.
   */
  async read(properties: string[], options: Record<string, unknown> = {}): Promise<JmapEmail & Record<string, unknown>> {
    const results = await this.#context.request(accountId => [
      ["Email/get", {
        accountId, ids: [this.#id], properties: [...new Set([...properties, ...MATCH_PROPERTIES])], ...options,
      }, "e"],
    ]);
    const found = (results.get("e") as GetResponse<JmapEmail & Record<string, unknown>>).list[0];
    const pending = this.#context.pending();
    if (found === undefined || !this.#sentHere && !(await this.#context.visible([found], pending)).get(found.id)) {
      throw new Error("This connection can't see that Fastmail message.");
    }
    return this.#context.fold(found, pending);
  }

  async getMetadata(): Promise<FastmailEmailInfo> {
    const info = emailInfo(await this.#context.folderId(), await this.read(SUMMARY_PROPERTIES));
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

  /** Returns a capability, not data; its reads authorize themselves. */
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

  // A change reads the message to know what it changes; it returns nothing, so it observes nothing.
  async #change(change: MessageChange): Promise<void> {
    const email = await this.read(SUMMARY_PROPERTIES);
    // `read` checked any message but one this connection sent, which opens from outside it.
    if (this.#sentHere && !await this.#context.canSee(email)) {
      throw new Error("This connection can't change mail outside its folder or search.");
    }
    await submitChange(this.#context, [email], change);
  }

  async archive(): Promise<void> { await this.#change({ kind: "archive" }); }
  async trash(): Promise<void> { await this.#change({ kind: "trash" }); }
  async markRead(): Promise<void> { await this.#change({ kind: "markRead", set: true }); }
  async markUnread(): Promise<void> { await this.#change({ kind: "markRead", set: false }); }
  async flag(): Promise<void> { await this.#change({ kind: "flag", set: true }); }
  async unflag(): Promise<void> { await this.#change({ kind: "flag", set: false }); }

  async moveToFolder(folderId: string): Promise<void> {
    await this.#file("moveToFolder", "move", folderId);
  }

  async addToFolder(folderId: string): Promise<void> {
    await this.#file("addToFolder", "add", folderId);
  }

  async removeFromFolder(folderId: string): Promise<void> {
    await this.#file("removeFromFolder", "remove", folderId);
  }

  async #file(method: string, operation: "move" | "add" | "remove", folderId: string) {
    if (await this.#context.narrowed()) throw wholeMailboxOnly(method);
    await this.#change({ kind: "file", operation, folderId });
  }

  async reply(body: string, options?: FastmailReplyOptions): Promise<FastmailSentEmailId> {
    return await compose.reply(this.#context, this, false, body, options);
  }

  async replyAll(body: string, options?: FastmailReplyOptions): Promise<FastmailSentEmailId> {
    return await compose.reply(this.#context, this, true, body, options);
  }

  async forward(to: string[], body?: string, options?: FastmailComposeOptions): Promise<FastmailSentEmailId> {
    return await compose.forward(this.#context, this, to, body, options);
  }

  async createReplyDraft(body: string, options?: FastmailReplyOptions): Promise<FastmailDraft> {
    return await compose.replyDraft(this.#context, this, false, body, options);
  }

  async createReplyAllDraft(body: string, options?: FastmailReplyOptions): Promise<FastmailDraft> {
    return await compose.replyDraft(this.#context, this, true, body, options);
  }

  async createForwardDraft(to: string[], body?: string, options?: FastmailComposeOptions): Promise<FastmailDraft> {
    return await compose.forwardDraft(this.#context, this, to, body, options);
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
