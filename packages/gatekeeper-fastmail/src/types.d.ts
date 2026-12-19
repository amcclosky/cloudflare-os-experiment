import type { RpcStub } from "cloudflare:workers";

/**
 * Forward-only paginated results. Call `next()` until it returns `null`; dispose the cursor when
 * finished, including when stopping early.
 */
export interface Cursor<T> {
  next(): Promise<T[] | null>;
}

// -- Plain data types -------------------------------------------------------------------------

/** An email address with an optional display name. */
export type EmailAddress = {
  /** The address, such as `person@example.com`. */
  address: string;
  /** The display name given with it, when there is one. */
  name?: string;
}

/** An address the mailbox can send mail as: its own, or an alias set up in Fastmail. */
export type FastmailSendAsAddress = {
  /** The bare email address. */
  address: string;
  /** The display name Fastmail sends it with, when its settings give one. */
  displayName?: string;
  /** Whether this is the mailbox's own address. */
  isPrimary: boolean;
}

/** A message's body in the representations it has. */
export type EmailContent = {
  /** Plain-text body, when the message has one. */
  text?: string;
  /** HTML body, when the message has one. */
  html?: string;
}

/** One raw header line of a message, in the order the message lists them. */
export type FastmailHeader = {
  name: string;
  value: string;
}

/**
 * What a folder is for. Fastmail's own folders have a role, such as `inbox`, `archive`, `drafts`,
 * `sent`, `trash` or `junk` (the spam folder); folders the user created have none. Other roles
 * may appear.
 */
export type FastmailFolderRole = string;

/** A folder in the mailbox. */
export type FastmailFolder = {
  /** Stable ID. Pass it as {@link FastmailSearch.folderId}. It survives a rename. */
  id: string;
  /** The folder's own name, such as `Receipts`. */
  name: string;
  /** The folder's full path from the top, joined with `/`, such as `Projects/2026/Receipts`. */
  path: string;
  /** What the folder is for, or null for a folder the user created. */
  role: FastmailFolderRole | null;
  /** The ID of the folder it sits in, or null at the top level. */
  parentId: string | null;
  /** Messages in the folder. */
  totalEmails: number;
  /** Unread messages in the folder. */
  unreadEmails: number;
}

/** Metadata describing one message. */
export type FastmailEmailInfo = {
  /** Stable message ID. Pass it to {@link FastmailScopedSession.getEmail}. */
  id: string;
  /** The ID of the conversation the message belongs to. */
  threadId: string;
  /**
   * The IDs of the folders that hold it. A message can be in more than one. On a folder
   * connection this is only the connection's own folder.
   */
  folderIds: string[];
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  /** Where replies are asked to go, when the message says. */
  replyTo: EmailAddress[];
  subject: string;
  /** When the mailbox received the message, as an ISO 8601 timestamp in UTC. */
  receivedAt: string;
  /** The date the sender's client put on the message, when it has one. */
  sentAt: string | null;
  /** The first 256 characters or so of the body, as plain text. */
  preview: string;
  /** Size of the whole message in bytes. */
  size: number;
  isUnread: boolean;
  /** Flagged (starred) in Fastmail. */
  isFlagged: boolean;
  /** A draft that has not been sent. */
  isDraft: boolean;
  /** Whether the message has at least one attachment. */
  hasAttachment: boolean;
}

/** Metadata describing one conversation, built from the messages this connection can see. */
export type FastmailThreadInfo = {
  /** Stable conversation ID. Pass it to {@link FastmailScopedSession.getThread}. */
  id: string;
  /** The subject of its newest visible message. */
  subject: string;
  /** How many of its messages this connection can see. */
  emailCount: number;
  /** The ID of its newest visible message. */
  latestEmailId: string;
  /** When its newest visible message arrived, as an ISO 8601 timestamp in UTC. */
  latestReceivedAt: string;
  /** Everyone who sent a visible message in it, newest first, without repeats. */
  senders: EmailAddress[];
  /** Whether any visible message is unread. */
  isUnread: boolean;
  /** The preview of its newest visible message. */
  preview: string;
}

/** Metadata describing one attachment. */
export type FastmailAttachmentInfo = {
  /** The file name the sender gave, when there is one. */
  name: string | null;
  /** The media type, such as `application/pdf`. */
  type: string;
  /** Size in bytes, after decoding. */
  size: number;
  /** Shown in the body (an image in HTML mail) rather than listed as a file. */
  isInline: boolean;
}

/** A PDF attachment's text, streamed. */
export type FastmailPdfText = {
  /**
   * The PDF's text as UTF-8 Markdown, pages separated by "### Page N" headings. Read it with
   * `await new Response(text).text()`, or with a reader to stop early; cancel it if unread.
   * Empty when `hasText` and `transcribed` are both false. A failure partway through errors the
   * stream, and the text it gave is then not the whole PDF: read the PDF again, a minute later
   * when it had given nothing.
   *
   * A page without text of its own (every page of a scan, and such pages of a PDF that has text)
   * is read by a vision model, only once you read the text and then a few pages ahead of you.
   * Each such page costs model calls, also when read ahead and never used, so cancel the text to
   * stop paying for pages you do not need. Read it without long pauses: a text with a page being
   * read is ended with an error after a minute with nothing moving. It also errors when the
   * message is deleted, or leaves a bound folder, while its pages are still being read.
   *
   * Lines in square brackets are notes on their page, not the document's text. In a PDF that has
   * text, a page the model read comes under "[This page has no text of its own: what follows was
   * read from its image by a vision model, which can misread.]".
   */
  text: ReadableStream<Uint8Array>;
  /** False for a scanned or image-only PDF, which has no text of its own. */
  hasText: boolean;
  /**
   * True when `text` is a vision model's reading of a scanned PDF's page images. The model can
   * misread, most often small print and the codes, numbers and names in it, so check anything
   * that matters against the attachment.
   */
  transcribed: boolean;
}

/**
 * What to search for. Every field given must match. Text fields match words, case-insensitively,
 * as Fastmail's own search box does. There is no way to say "either of these": run two searches.
 *
 * Messages in Junk and Trash are left out unless `folderId` names one of those folders.
 */
export type FastmailSearch = {
  /** Words anywhere in the message: its addresses, subject, body and attachment names. */
  text?: string;
  /** Words in the From address or name. */
  from?: string;
  /** Words in the To address or name. */
  to?: string;
  /** Words in the Cc address or name. */
  cc?: string;
  /** Words in the subject. */
  subject?: string;
  /** Words in the body. */
  body?: string;
  /**
   * Received at or after this time: an ISO 8601 timestamp, or a date alone (`2026-12-15`), which
   * means midnight UTC at its start.
   */
  after?: string;
  /** Received before this time, written as for {@link after}. */
  before?: string;
  /**
   * Only messages in this folder, by {@link FastmailFolder.id}. On a whole-mailbox connection,
   * omit it to search every folder but Junk and Trash. A folder connection always searches its
   * own folder, and any other folder ID finds nothing.
   */
  folderId?: string;
  hasAttachment?: boolean;
  isUnread?: boolean;
  isFlagged?: boolean;
}

/** A conversation found by a listing or search, with a capability to read it. */
export type FastmailThreadEntry = {
  info: FastmailThreadInfo;
  thread: FastmailThread;
}

/** A message found by a listing or search, with a capability to read it. */
export type FastmailEmailEntry = {
  info: FastmailEmailInfo;
  email: FastmailEmail;
}

/** Implemented by a gadget to receive new mail; see {@link FastmailScopedSession.subscribeNewEmails}. */
export interface FastmailEmailHook {
  /**
   * Called with each new message. `entry.email` can read it in full, reply to it and change it,
   * as a message opened with {@link FastmailScopedSession.getEmail} can, and is released when this
   * call returns (call `entry.email.thread()` for the rest of the conversation). A message may
   * arrive more than once or out of order, so key any work on `entry.info.id` to keep it
   * idempotent. One this throws for is retried with backoff, eight attempts in all. Disabling the
   * hook ends its retries.
   */
  receiveEmail(entry: FastmailEmailEntry): Promise<void>;
}

/** An attachment of a message, with a capability to read it. */
export type FastmailAttachmentEntry = {
  info: FastmailAttachmentInfo;
  attachment: FastmailAttachment;
}

/**
 * One recipient: a bare address, or a display-name form such as `Person <person@example.com>`.
 * Line breaks and recipient groups are refused.
 */
export type EmailRecipient = string;

/**
 * The ID of a message you sent. Pass it to {@link FastmailScopedSession.getEmail}, which opens it
 * as soon as the method that sent it returns.
 *
 * Until it has been delivered, the message can be read but not changed: it can't be moved,
 * marked, replied to or forwarded, and those methods throw. A reply already shows in its
 * conversation's {@link FastmailThread.emails}; new mail and forwards have no conversation yet,
 * so their {@link FastmailEmail.thread} throws. Keep using this ID: it still opens the message
 * once it has been delivered, and {@link FastmailEmailInfo.id} then gives Fastmail's own.
 */
export type FastmailSentEmailId = string;

/**
 * A file to attach. Each may hold at most 10 MiB, and a message at most 50 MB of attachments,
 * forwarded ones included, which is Fastmail's own limit.
 */
export type FastmailAttachmentInput = {
  /** A file name without path separators or control characters, such as `report.pdf`. */
  filename: string;
  /** A media type, such as `application/pdf`. Multipart types are refused. */
  mimeType: string;
  /** The file's bytes. An empty file is allowed. */
  content: ArrayBuffer;
}

/** How a message is sent. */
export type FastmailSendOptions = {
  /**
   * When to send it, as an ISO 8601 timestamp with a time zone, such as
   * `2026-12-24T09:00:00-05:00`. Fastmail holds the message until then. A time within the next
   * minute sends it now; one in the past, or further ahead than Fastmail allows (about 500 days),
   * throws. Without it the message is sent as soon as it is approved.
   */
  sendAt?: string;
}

/** Optional fields for a new message or a forward. */
export type FastmailComposeOptions = FastmailSendOptions & {
  /**
   * The address to send from, one of those {@link FastmailScopedSession.listSendAsAddresses}
   * returns. The display name, and any Reply-To or Bcc, come from that address's Fastmail
   * settings. Defaults to the mailbox's own address.
   */
  from?: string;
  cc?: EmailRecipient[];
  bcc?: EmailRecipient[];
  /** An HTML version of the plain-text body. */
  html?: string;
  /** Files to attach; a forward adds them after the original's attachments. */
  attachments?: FastmailAttachmentInput[];
}

/**
 * Optional fields for a reply. Without any recipient field, the recipients are worked out from
 * the message replied to. Giving any of `to`, `cc` or `bcc` replaces that whole set, the others
 * then counting as empty. At least one recipient is needed.
 */
export type FastmailReplyOptions = FastmailSendOptions & {
  /** As {@link FastmailComposeOptions.from}. */
  from?: string;
  to?: EmailRecipient[];
  cc?: EmailRecipient[];
  bcc?: EmailRecipient[];
  /** An HTML version of the plain-text body. */
  html?: string;
  /** Files to attach. The original's attachments are not copied into a reply. */
  attachments?: FastmailAttachmentInput[];
}

/** What a new draft starts with. Every field can be changed later. */
export type FastmailDraftInput = {
  /** As {@link FastmailComposeOptions.from}. */
  from?: string;
  to?: EmailRecipient[];
  cc?: EmailRecipient[];
  bcc?: EmailRecipient[];
  subject?: string;
  /** The plain-text body. */
  text?: string;
  /** An HTML version of the plain-text body. */
  html?: string;
  attachments?: FastmailAttachmentInput[];
}

/** Fields to replace in a draft. Omitted fields stay as they are. */
export type FastmailDraftPatch = {
  /** As {@link FastmailComposeOptions.from}. */
  from?: string;
  to?: EmailRecipient[];
  cc?: EmailRecipient[];
  bcc?: EmailRecipient[];
  subject?: string;
  /** The plain-text body; for a forward, the note above the quoted original. */
  text?: string;
  /** The HTML version, or `null` to remove it; for a forward, of the note. */
  html?: string | null;
}

/** Metadata describing one draft. */
export type FastmailDraftInfo = {
  /** Stable draft ID, which stays the same however often the draft changes. */
  id: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  /** When the draft last changed, as an ISO 8601 timestamp in UTC. */
  updatedAt: string;
  /** The message a reply or forward draft was started from. */
  source?: { kind: "reply" | "forward"; emailId: string };
}

/** A draft found by a listing, with a capability to read or change it. */
export type FastmailDraftEntry = {
  info: FastmailDraftInfo;
  draft: FastmailDraft;
}

/** An attachment of a draft, with a capability to read or remove it. */
export type FastmailDraftAttachmentEntry = {
  info: FastmailAttachmentInfo;
  attachment: FastmailDraftAttachment;
}

// -- Capabilities -----------------------------------------------------------------------------

/**
 * The messages a connection can see, and changes to them: the whole mailbox, or one folder of it.
 *
 * A folder connection sees only messages currently in that folder, not in the folders inside it.
 * Its listings and searches stay in it, and opening a message or conversation shows only the
 * messages in it.
 *
 * Every change shows at once in what you read: in listings, opened messages and conversations,
 * `folderIds`, `isUnread`, `isFlagged`, and folders and their counts. Every method that changes
 * mail throws on a connection whose token Fastmail gave read-only access. Sending, replying and
 * forwarding, and sending a draft, also throw on a connection whose token Fastmail gave no
 * permission to send.
 */
export interface FastmailScopedSession {
  /** The mailbox's own address, so it can be told apart from other people in a conversation. */
  getMailboxAddress(): Promise<EmailAddress>;

  /**
   * The addresses the mailbox can send mail as, its own first, so mail sent from an alias can be
   * recognised as the mailbox owner's. When the connection was not given permission to send,
   * this lists only the mailbox's own address.
   */
  listSendAsAddresses(): Promise<FastmailSendAsAddress[]>;

  /**
   * List conversations, newest first: those in the Inbox for a whole-mailbox connection, or in
   * the folder for a folder connection. Use {@link searchThreads} to reach other folders.
   */
  listThreads(): Promise<Cursor<FastmailThreadEntry>>;

  /**
   * Search conversations, newest first. A conversation matches when any message in it does.
   *
   * A search for words (`text`, `from`, `to`, `cc`, `subject` or `body`) finds a message you just
   * moved into a folder, or marked, only once Fastmail has the change; open it with
   * {@link getEmail} meanwhile.
   */
  searchThreads(search: FastmailSearch): Promise<Cursor<FastmailThreadEntry>>;

  /**
   * List messages, newest first: those in the Inbox for a whole-mailbox connection, or in the
   * folder for a folder connection. Use {@link searchEmails} to reach other folders.
   */
  listEmails(): Promise<Cursor<FastmailEmailEntry>>;

  /** Search messages, newest first. Words are searched as for {@link searchThreads}. */
  searchEmails(search: FastmailSearch): Promise<Cursor<FastmailEmailEntry>>;

  /**
   * Open a message by its ID, or by the {@link FastmailSentEmailId} a send returned. Throws if
   * this connection can't see it.
   */
  getEmail(id: string): Promise<FastmailEmail>;

  /** Open a conversation by its ID. Throws if this connection can see none of its messages. */
  getThread(id: string): Promise<FastmailThread>;

  /**
   * List drafts, newest first. A whole-mailbox connection lists every draft in the mailbox; a
   * folder connection lists only drafts started through it from a message in its folder.
   */
  listDrafts(): Promise<Cursor<FastmailDraftEntry>>;

  /** Open a draft by its {@link FastmailDraftInfo.id}. Throws if this connection can't see it. */
  getDraft(id: string): Promise<FastmailDraft>;

  /**
   * Have `hook.receiveEmail()` called with each new message that arrives where {@link listEmails}
   * lists: in the Inbox for a whole-mailbox connection, or in the folder for a folder connection,
   * including mail a Fastmail rule files there as it arrives. Mail moved there later is not
   * delivered, nor are drafts, the mailbox's own sent mail, or mail in Junk or Trash. A message
   * usually arrives within a minute or two of reaching the mailbox. The hook starts disabled, and
   * nothing is delivered until the user enables it; mail that arrived before then is not
   * delivered. Every call creates a distinct hook, so subscribe once for each mailbox or
   * conversation to watch.
   *
   * `hook` must be a persistent stub that restores through a Gadget's `[restore]()` method: inside
   * the Gadget, create it with `this.ctx.restore(params)`; from `executeCode`, through the Gadget's
   * binding, as "Persistent Stubs and `ctx.restore()`" in your instructions describes. The
   * Gadget's `[restore]()` receives those `params` for every delivery, so they can tell its
   * subscriptions apart. The restored target is a separate object; pass it what it needs from
   * `[restore]()`, such as `this`, the Gadget.
   *
   * @example
   * // server.js
   * import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
   * export class Gadget extends DurableObject {
   *   async [restore](params) {
   *     if (params.type === "fastmail") return new Triage();
   *     throw new TypeError(`Unknown restore type: ${params.type}`);
   *   }
   * }
   * class Triage extends RpcTarget {
   *   async receiveEmail({ info, email }) {
   *     if (/urgent/i.test(info.subject)) await email.flag();
   *   }
   * }
   *
   * // executeCode, where `hook` is a persistent stub for the params `{ type: "fastmail" }`
   * await env.FASTMAIL.subscribeNewEmails(hook);
   */
  subscribeNewEmails(hook: RpcStub<FastmailEmailHook>): Promise<void>;
}

/** A whole Fastmail mailbox. */
export interface FastmailMailboxSession extends FastmailScopedSession {
  /** List every folder in the mailbox, Junk and Trash included. */
  listFolders(): Promise<FastmailFolder[]>;

  /**
   * Create a folder, at the top level or inside `parentId`. Its ID works at once, for moving
   * messages into it, and keeps working once Fastmail has made it, though {@link listFolders}
   * then lists it under Fastmail's own ID. Throws when the parent already has a folder of that
   * name, or for a name with a slash in it.
   */
  createFolder(name: string, parentId?: string): Promise<FastmailFolder>;

  /** Rename a folder the user created. Fastmail's own folders, such as Inbox, can't be renamed. */
  renameFolder(folderId: string, name: string): Promise<FastmailFolder>;

  /**
   * Delete an empty folder the user created. Throws for a folder that holds messages or other
   * folders, and for Fastmail's own folders: move its messages out first.
   */
  deleteFolder(folderId: string): Promise<void>;

  /**
   * Send a new message. `body` is plain text; `options.html` is its HTML version. At least one
   * recipient in `to`, `cc` or `bcc` is needed. A copy is kept in Sent.
   */
  send(to: EmailRecipient[], subject: string, body: string, options?: FastmailComposeOptions):
    Promise<FastmailSentEmailId>;

  /** Start a new draft in the Drafts folder. */
  createDraft(draft: FastmailDraftInput): Promise<FastmailDraft>;
}

/** One conversation. */
export interface FastmailThread {
  getMetadata(): Promise<FastmailThreadInfo>;

  /** Its messages this connection can see, oldest first. */
  emails(): Promise<FastmailEmailEntry[]>;

  /**
   * Move the conversation's messages out of the Inbox and into Archive. On a folder connection,
   * they leave the connection's folder instead, and can no longer be opened through it.
   *
   * Every method here that changes messages takes `lastEmailId`: when given, only the messages
   * received up to and including that one change. Pass the {@link FastmailThreadInfo.latestEmailId}
   * you read, so a message that arrived since is left alone. Only messages this connection can
   * see change.
   */
  archive(lastEmailId?: string): Promise<void>;

  /** Move the conversation's messages to Trash, out of every other folder. */
  trash(lastEmailId?: string): Promise<void>;

  /** Mark the conversation's messages read. */
  markRead(lastEmailId?: string): Promise<void>;

  /** Mark the conversation's messages unread. */
  markUnread(lastEmailId?: string): Promise<void>;

  /** Flag the conversation's messages. */
  flag(lastEmailId?: string): Promise<void>;

  /** Remove the flag from the conversation's messages. */
  unflag(lastEmailId?: string): Promise<void>;

  /**
   * Move the conversation's messages into one folder, by {@link FastmailFolder.id}, out of every
   * other. Use {@link archive} or {@link trash} for those folders. Throws on a folder connection.
   */
  moveToFolder(folderId: string, lastEmailId?: string): Promise<void>;

  /**
   * Put the conversation's messages in one more folder, keeping the folders they are in. Fastmail
   * shows such a message in each of its folders, or as a label when the account uses labels.
   * Throws on a folder connection.
   */
  addToFolder(folderId: string, lastEmailId?: string): Promise<void>;

  /**
   * Take the conversation's messages out of one folder. Throws for a message the folder is the
   * only folder of: move it instead. Throws on a folder connection.
   */
  removeFromFolder(folderId: string, lastEmailId?: string): Promise<void>;

  /**
   * The conversation's visible messages that `address` sent or was sent in To, Cc or Bcc, oldest
   * first: the history that person has seen, to read before replying to them. Bcc shows only in
   * copies that kept the Bcc header, lists are not expanded, and the match is exact, ignoring case.
   */
  emailsVisibleTo(address: string): Promise<FastmailEmailEntry[]>;

  /**
   * As {@link FastmailScopedSession.subscribeNewEmails}, for new messages in this conversation,
   * whether or not they arrive in the Inbox; on a folder connection, only those arriving in its
   * folder.
   */
  subscribeNewEmails(hook: RpcStub<FastmailEmailHook>): Promise<void>;
}

/** One message. */
export interface FastmailEmail {
  getMetadata(): Promise<FastmailEmailInfo>;

  /** Every header line, in order. */
  getHeaders(): Promise<FastmailHeader[]>;

  /** The body as plain text and HTML, whichever the message has. */
  getContent(): Promise<EmailContent>;

  /** The conversation the message belongs to. */
  thread(): Promise<FastmailThread>;

  /** Its attachments, inline images included, in the order the message holds them. */
  attachments(): Promise<FastmailAttachmentEntry[]>;

  /**
   * Move the message out of the Inbox and into Archive. On a folder connection, it leaves the
   * connection's folder instead, and can no longer be opened through it.
   */
  archive(): Promise<void>;

  /** Move the message to Trash, out of every other folder. */
  trash(): Promise<void>;

  markRead(): Promise<void>;

  markUnread(): Promise<void>;

  flag(): Promise<void>;

  unflag(): Promise<void>;

  /** As {@link FastmailThread.moveToFolder}, for this message. Throws on a folder connection. */
  moveToFolder(folderId: string): Promise<void>;

  /** As {@link FastmailThread.addToFolder}, for this message. Throws on a folder connection. */
  addToFolder(folderId: string): Promise<void>;

  /** As {@link FastmailThread.removeFromFolder}, for this message. Throws on a folder connection. */
  removeFromFolder(folderId: string): Promise<void>;

  /**
   * Reply to the sender: Reply-To when the message has one, else From. To mail the mailbox sent,
   * reply goes to its first To recipient. `body` is plain text and may be empty. Worked-out
   * recipients leave out the mailbox's own addresses, original Bcc recipients and repeats. The
   * reply stays in the message's conversation.
   */
  reply(body: string, options?: FastmailReplyOptions): Promise<FastmailSentEmailId>;

  /** Reply to the sender and to the original To and Cc recipients, worked out as for {@link reply}. */
  replyAll(body: string, options?: FastmailReplyOptions): Promise<FastmailSentEmailId>;

  /**
   * Forward this message inline: `body` is an optional note above the original, which is quoted
   * below a forwarded-message header. The original's attachments go with it. At least one
   * recipient is needed.
   */
  forward(to: EmailRecipient[], body?: string, options?: FastmailComposeOptions): Promise<FastmailSentEmailId>;

  /** As {@link reply}, as a draft. */
  createReplyDraft(body: string, options?: FastmailReplyOptions): Promise<FastmailDraft>;

  /** As {@link replyAll}, as a draft. */
  createReplyAllDraft(body: string, options?: FastmailReplyOptions): Promise<FastmailDraft>;

  /**
   * As {@link forward}, as a draft. The original and its attachments stay in the draft and can't
   * be removed from it; files added to it can.
   */
  createForwardDraft(to: EmailRecipient[], body?: string, options?: FastmailComposeOptions): Promise<FastmailDraft>;
}

/** One attachment of a message. */
export interface FastmailAttachment {
  getMetadata(): Promise<FastmailAttachmentInfo>;

  /** The file's bytes. Throws for a file over 10 MiB. */
  getContent(): Promise<ArrayBuffer>;

  /**
   * Read this attachment's text when it is a PDF, converted to Markdown and streamed. Fails for
   * a file whose type is not `application/pdf` and whose name does not end in ".pdf", and for an
   * encrypted PDF. Not held to the 10 MiB limit of {@link getContent}. A scanned PDF's pages are
   * read by a vision model as `text` is read (see {@link FastmailPdfText.text}).
   *
   * A scan of up to 32 MiB has its pages drawn to be read. A larger one is read from its page
   * images as the file stores them, and fails, before anything is read, when they are stored in
   * a form that cannot be read that way (fax, JBIG2, JPEG 2000 and others) or there are more than
   * 2,000. A PDF that has text is returned as that text, with its pages that have none drawn and
   * read too when it is up to 32 MiB.
   */
  readPdf(): Promise<FastmailPdfText>;
}

/** One draft. */
export interface FastmailDraft {
  getMetadata(): Promise<FastmailDraftInfo>;

  /** The body as plain text and HTML, whichever the draft has. */
  getContent(): Promise<EmailContent>;

  /** Its attachments, a forward's original ones included, in order. */
  attachments(): Promise<FastmailDraftAttachmentEntry[]>;

  /** Attach a file, and return a capability to read or remove it. */
  addAttachment(input: FastmailAttachmentInput): Promise<FastmailDraftAttachment>;

  /**
   * Replace some of its fields. A reply draft's subject can't change, so it stays in its
   * conversation, and a forward's quoted original can't be changed: its `text` and `html` are
   * the note above it.
   */
  update(patch: FastmailDraftPatch): Promise<void>;

  /** Delete the draft without sending it. */
  delete(): Promise<void>;

  /**
   * Send the draft: a reply stays in its conversation. It needs at least one recipient. The
   * draft is gone once sent.
   */
  send(options?: FastmailSendOptions): Promise<FastmailSentEmailId>;
}

/** One attachment of a draft. */
export interface FastmailDraftAttachment {
  getMetadata(): Promise<FastmailAttachmentInfo>;

  /** The file's bytes. */
  getContent(): Promise<ArrayBuffer>;

  /** Remove it from the draft. Throws for a forwarded original's attachment. */
  remove(): Promise<void>;
}
