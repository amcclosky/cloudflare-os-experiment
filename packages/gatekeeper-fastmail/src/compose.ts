// Composing mail: the message a send or a draft makes (a `Letter`), worked out from what the
// caller gave and, for a reply or forward, the message it answers, and the JMAP `Email` object a
// letter is created as (RFC 8621 §4.6).
//
// Everything here is pure: the session reads what it needs from Fastmail and passes it in.

import type { ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";

/** An address as a letter keeps it, and as JMAP takes it. */
export type LetterAddress = { email: string; name?: string };

/**
 * One attachment of a letter: a file the caller gave, kept in the action file store until the
 * letter is created, or a part Fastmail already has (a forwarded original's, or an existing
 * draft's), named by its blob.
 */
export type LetterPart = {
  /** Stable within the letter, so a draft's attachment can be found again and removed. */
  key: string;
  name: string | null;
  type: string;
  size: number;
  disposition: "attachment" | "inline";
  cid: string | null;
} & ({ file: ActionFileReference } | { blobId: string; forwarded: boolean });

/** A message to create: as a draft, or to send. */
export type Letter = {
  /** The Message-ID it will carry, without angle brackets. Also the ID a send returns. */
  messageId: string;
  /** The Fastmail identity it is sent as. */
  identityId: string;
  from: LetterAddress;
  replyTo: LetterAddress[];
  to: LetterAddress[];
  cc: LetterAddress[];
  bcc: LetterAddress[];
  subject: string;
  text: string;
  html: string | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  parts: LetterPart[];
  /** The message a reply or forward answers. */
  source: { kind: "reply" | "forward"; emailId: string; threadId: string } | null;
  /** A forward's note above the quoted original, which an edit replaces; null for other mail. */
  note: { text: string; html: string | null } | null;
  /** When this version was made, as an ISO 8601 timestamp. */
  updatedAt: string;
};

/** The most a letter's attachments may add up to: Fastmail's own limit per message. */
export const MAX_LETTER_ATTACHMENT_BYTES = 50_000_000;

/** The most one file the caller gives may hold. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const ADDRESS = /^[^\s<>()[\]\\,;:@"]+@[^\s<>()[\]\\,;:@"]+\.[^\s<>()[\]\\,;:@"]+$/;

/**
 * Parses one recipient: `person@example.com` or `Person <person@example.com>`.
 * @throws For a line break, a group, more than one address, or no address.
 */
export function parseRecipient(value: string): LetterAddress {
  if (/[\r\n]/.test(value)) throw new Error("A recipient can't hold a line break.");
  const trimmed = value.trim();
  const named = /^(.*?)\s*<([^<>]*)>$/.exec(trimmed);
  const email = (named ? named[2] : trimmed).trim();
  if (!ADDRESS.test(email)) throw new Error(`Not one email address: ${JSON.stringify(value)}.`);
  const name = named?.[1].trim().replace(/^"(.*)"$/, "$1").trim();
  if (name && /[;:<>]/.test(name)) throw new Error(`Not one email address: ${JSON.stringify(value)}.`);
  return name ? { email, name } : { email };
}

/** Parses a recipient list, dropping repeats of an address. */
export function parseRecipients(values: readonly string[] | undefined): LetterAddress[] {
  return dedupe((values ?? []).map(parseRecipient));
}

/** `list` without repeats of an address, or of one in `skip` (lowercased). */
export function dedupe(list: readonly LetterAddress[], skip: ReadonlySet<string> = new Set()): LetterAddress[] {
  const seen = new Set(skip);
  return list.filter(address => {
    const key = address.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What a reply or forward needs of the message it answers. */
export type SourceMessage = {
  emailId: string;
  threadId: string;
  messageId: string | null;
  references: string[];
  from: LetterAddress[];
  replyTo: LetterAddress[];
  to: LetterAddress[];
  cc: LetterAddress[];
  subject: string;
  sentAt: string | null;
  receivedAt: string;
  text: string | null;
  html: string | null;
  /** Its attachments, inline images included, as Fastmail has them. */
  parts: { blobId: string; name: string | null; type: string; size: number; disposition: string | null; cid: string | null }[];
};

/**
 * The recipients worked out for a reply, as Gmail's gatekeeper works them out: to Reply-To or
 * From, or, for mail the mailbox sent, its first To recipient; a reply-all adds the original To
 * and Cc. The mailbox's own addresses, and repeats, are left out.
 * @param own The mailbox's own addresses, lowercased.
 */
export function replyRecipients(
  source: SourceMessage, all: boolean, own: ReadonlySet<string>,
): { to: LetterAddress[]; cc: LetterAddress[] } {
  const sentByMailbox = source.from.some(address => own.has(address.email.toLowerCase()));
  const primary = sentByMailbox ? source.to.slice(0, 1) : source.replyTo.length > 0 ? source.replyTo : source.from;
  const to = dedupe(all ? [...primary, ...source.to] : primary, own);
  const cc = all ? dedupe(source.cc, new Set([...own, ...to.map(address => address.email.toLowerCase())])) : [];
  // A reply-all to mail only the mailbox was on goes back to the mailbox's own first To.
  return to.length === 0 && cc.length === 0 && sentByMailbox ? { to: source.to.slice(0, 1), cc: [] } : { to, cc };
}

/** `subject` with `prefix` (`Re:` or `Fwd:`) once. */
export function prefixed(prefix: "Re:" | "Fwd:", subject: string): string {
  const pattern = prefix === "Re:" ? /^re:/i : /^(fwd?|fw):/i;
  return pattern.test(subject.trim()) ? subject : `${prefix} ${subject}`.trim();
}

/** The threading headers of a reply to `source`. */
export function replyThreading(source: SourceMessage): Pick<Letter, "inReplyTo" | "references"> {
  if (source.messageId === null) return { inReplyTo: null, references: null };
  return { inReplyTo: [source.messageId], references: [...source.references, source.messageId] };
}

function formatAddress(address: LetterAddress): string {
  return address.name ? `${address.name} <${address.email}>` : address.email;
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

/** The body of a forward: the caller's note, then the original under a forwarded-message header. */
export function forwardBody(note: string, noteHtml: string | undefined, source: SourceMessage): { text: string; html: string | null } {
  const header = [
    "---------- Forwarded message ---------",
    `From: ${source.from.map(formatAddress).join(", ")}`,
    `Date: ${source.sentAt ?? source.receivedAt}`,
    `Subject: ${source.subject}`,
    `To: ${source.to.map(formatAddress).join(", ")}`,
    ...(source.cc.length > 0 ? [`Cc: ${source.cc.map(formatAddress).join(", ")}`] : []),
  ];
  const original = source.text ?? "";
  const text = `${note}${note ? "\n\n" : ""}${header.join("\n")}\n\n${original}`;
  if (source.html === null && noteHtml === undefined) return { text, html: null };
  const quoted = source.html ?? `<pre>${escapeHtml(original)}</pre>`;
  const html = `${noteHtml ?? (note ? `<p>${escapeHtml(note).replaceAll("\n", "<br>")}</p>` : "")}`
    + `<div>${header.map(escapeHtml).join("<br>")}</div><br>${quoted}`;
  return { text, html };
}

/** A Message-ID for a letter from `from`, unique and with nothing in it but chance. */
export function newMessageId(from: LetterAddress): string {
  const domain = from.email.split("@")[1] ?? "fastmail.com";
  return `${crypto.randomUUID()}@${domain}`;
}

/** The sum of a letter's attachment sizes. */
export function attachmentBytes(parts: readonly LetterPart[]): number {
  return parts.reduce((sum, part) => sum + part.size, 0);
}

/**
 * The JMAP `Email` object a letter is created as, its files already uploaded: `blobs` maps each
 * file part's key to its blob.
 */
export function emailObject(
  letter: Letter, mailboxIds: Record<string, boolean>, keywords: Record<string, boolean>,
  blobs: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const textPart = { partId: "text", type: "text/plain" };
  const htmlPart = letter.html === null ? null : { partId: "html", type: "text/html" };
  const body = htmlPart === null ? textPart : { type: "multipart/alternative", subParts: [textPart, htmlPart] };
  const attachments = letter.parts.map(part => ({
    blobId: "file" in part ? blobs.get(part.key) : part.blobId,
    type: part.type,
    ...(part.name === null ? {} : { name: part.name }),
    disposition: part.disposition,
    ...(part.cid === null ? {} : { cid: part.cid }),
  }));
  return {
    mailboxIds,
    keywords,
    messageId: [letter.messageId],
    from: [letter.from],
    to: letter.to,
    cc: letter.cc,
    bcc: letter.bcc,
    ...(letter.replyTo.length > 0 ? { replyTo: letter.replyTo } : {}),
    subject: letter.subject,
    ...(letter.inReplyTo === null ? {} : { inReplyTo: letter.inReplyTo, references: letter.references }),
    bodyStructure: attachments.length === 0 ? body : { type: "multipart/mixed", subParts: [body, ...attachments] },
    bodyValues: {
      text: { value: letter.text },
      ...(letter.html === null ? {} : { html: { value: letter.html } }),
    },
  };
}
