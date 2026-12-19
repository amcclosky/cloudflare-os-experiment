// Fastmail's JMAP API: the session a token opens, method calls, and blob downloads.

import { readBytesCapped, readTextCapped } from "@gadgets/gatekeeper-kit/response-body";

/** Fastmail's JMAP session resource (https://www.fastmail.com/dev/). */
export const JMAP_SESSION_URL = "https://api.fastmail.com/jmap/session";

/** The JMAP capability a mailbox connection needs (RFC 8621). */
export const MAIL_CAPABILITY = "urn:ietf:params:jmap:mail";

/** The JMAP capability sending needs; a token without it can read but never send. */
export const SUBMISSION_CAPABILITY = "urn:ietf:params:jmap:submission";

/** The JMAP capability the contacts resource needs (RFC 9610); the token's Contacts scope. */
export const CONTACTS_CAPABILITY = "urn:ietf:params:jmap:contacts";

const TIMEOUT_MS = 30_000;

/** Fastmail refused the token itself: it was mistyped, deleted, or never was a JMAP token. */
export class JmapTokenRefusedError extends Error {
  constructor() {
    super("Fastmail refused this API token.");
    this.name = "JmapTokenRefusedError";
  }
}

/** The token works but can't reach mail: it was created without the Email scope. */
export class JmapNoMailError extends Error {
  constructor() {
    super("This API token has no access to mail.");
    this.name = "JmapNoMailError";
  }
}

/** Fastmail's server refused a request or a method call in it; `type` is JMAP's error type. */
export class JmapError extends Error {
  readonly type: string;

  /**
   * @param type JMAP's error type, such as `invalidArguments`, or `http-<status>`.
   * @param message What failed, with nothing from the request in it.
   */
  constructor(type: string, message: string) {
    super(message);
    this.name = "JmapError";
    this.type = type;
  }
}

/** The mailbox a token reaches, as its JMAP session describes it. */
export type JmapMailbox = {
  /** The token's own mail account, `primaryAccounts[MAIL_CAPABILITY]`: what a connection pins. */
  accountId: string;
  /** The account's sign-in name, normally its address. */
  username: string;
  /** Every capability the session offers, sorted: the token's grant. */
  capabilities: string[];
  /** Whether Fastmail reports the mail account as read only. */
  isReadOnly: boolean;
  /** Where method calls go. Always on a Fastmail host (see `fastmailUrl`). */
  apiUrl: string;
  /** The RFC 6570 template blobs are downloaded from. Always on a Fastmail host. */
  downloadUrl: string;
  /** The RFC 6570 template blobs are uploaded to. Always on a Fastmail host. */
  uploadUrl: string;
  /** The longest a send may be delayed, in seconds; 0 when delayed send isn't offered. */
  maxDelayedSend: number;
  /** The token's own contacts account, `primaryAccounts[CONTACTS_CAPABILITY]`, or null without one. */
  contactsAccountId: string | null;
  /** Whether Fastmail reports the contacts account as read only. */
  contactsReadOnly: boolean;
};

/** Where a token is sent: the session's own endpoints, and the account they serve. */
export type JmapEndpoint = Pick<JmapMailbox, "accountId" | "apiUrl" | "downloadUrl" | "uploadUrl"> & { token: string };

type SessionResponse = {
  username?: unknown;
  apiUrl?: unknown;
  downloadUrl?: unknown;
  uploadUrl?: unknown;
  capabilities?: unknown;
  primaryAccounts?: Record<string, unknown>;
  accounts?: Record<string, {
    isReadOnly?: unknown;
    accountCapabilities?: Record<string, { maxDelayedSend?: unknown } | undefined>;
  } | undefined>;
};

/**
 * Reads the JMAP session `token` opens.
 * @param token A Fastmail API token. Never logged or put in an error.
 * @returns The mailbox it reaches.
 * @throws `JmapTokenRefusedError` on 401 or 403, `JmapNoMailError` for a session without mail, and
 * any other failure (an outage, a timeout, a malformed answer) as itself, which proves nothing
 * about the token.
 */
export async function readJmapMailbox(token: string): Promise<JmapMailbox> {
  const response = await fetch(JMAP_SESSION_URL, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    // Never follow a redirect with the token; workerd has no "error" mode, and a 3xx fails below.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 403) throw new JmapTokenRefusedError();
  if (!response.ok) throw new Error(`Fastmail's JMAP session answered ${response.status}.`);

  const session = await response.json() as SessionResponse;
  const capabilities = session.capabilities !== null && typeof session.capabilities === "object"
    ? Object.keys(session.capabilities).toSorted()
    : [];
  const accountId = session.primaryAccounts?.[MAIL_CAPABILITY];
  if (!capabilities.includes(MAIL_CAPABILITY) || typeof accountId !== "string" || accountId === "") {
    throw new JmapNoMailError();
  }
  if (typeof session.username !== "string" || session.username === "") {
    throw new Error("Fastmail's JMAP session named no user.");
  }
  const contacts = session.primaryAccounts?.[CONTACTS_CAPABILITY];
  const contactsAccountId = capabilities.includes(CONTACTS_CAPABILITY) && typeof contacts === "string" && contacts !== ""
    ? contacts
    : null;
  return {
    contactsAccountId,
    contactsReadOnly: contactsAccountId !== null && session.accounts?.[contactsAccountId]?.isReadOnly === true,
    accountId,
    username: session.username,
    capabilities,
    isReadOnly: session.accounts?.[accountId]?.isReadOnly === true,
    apiUrl: fastmailUrl(session.apiUrl, FASTMAIL_API_HOST, "API"),
    downloadUrl: fastmailUrl(session.downloadUrl, FASTMAIL_CONTENT_HOST, "download"),
    uploadUrl: fastmailUrl(session.uploadUrl, FASTMAIL_API_HOST, "upload"),
    maxDelayedSend: Number(session.accounts?.[accountId]?.accountCapabilities?.[SUBMISSION_CAPABILITY]?.maxDelayedSend) || 0,
  };
}

// Fastmail serves its API from `api.fastmail.com` or a data centre's own host under it (such as
// `phl.api.fastmail.com`), and blobs from `fastmailusercontent.com` or a host under it.
const FASTMAIL_API_HOST = /^(?:[a-z0-9-]+\.)*fastmail\.com$/;
const FASTMAIL_CONTENT_HOST = /^(?:[a-z0-9-]+\.)*fastmailusercontent\.com$/;

/**
 * A URL the session names, checked to be Fastmail's own over HTTPS, since the token goes with
 * every request to it.
 */
function fastmailUrl(value: unknown, host: RegExp, what: string): string {
  // A template's `{…}` variables are not valid in a URL until expanded, so check one with them
  // filled in.
  const filled = typeof value === "string" ? value.replace(/\{[a-zA-Z]+\}/g, "x") : "";
  let url: URL;
  try {
    url = new URL(filled);
  } catch {
    throw new Error(`Fastmail's JMAP session named no ${what} URL.`);
  }
  if (url.protocol !== "https:" || !host.test(url.hostname) || url.username || url.password) {
    throw new Error(`Fastmail's JMAP session named a ${what} URL that isn't Fastmail's.`);
  }
  return value as string;
}

/** One JMAP method call: its name, arguments, and the id its response comes back under. */
export type JmapCall = [name: string, args: Record<string, unknown>, callId: string];

/** The capabilities every mail request uses. */
const MAIL_USING = ["urn:ietf:params:jmap:core", MAIL_CAPABILITY];

/** Largest JMAP response read: a page of messages with their summaries, or one large body. */
const MAX_API_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Makes one JMAP request.
 * @param endpoint Where to send it, and the token.
 * @param calls Its method calls; each names its account itself.
 * @param using Capabilities beyond core and mail it needs.
 * @returns Each call's arguments by call id.
 * @throws `JmapTokenRefusedError` on 401, and `JmapError` for any refused request or method call.
 */
export async function jmapRequest(
  endpoint: JmapEndpoint, calls: JmapCall[], using: string[] = [],
): Promise<Map<string, Record<string, unknown>>> {
  const response = await fetch(endpoint.apiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${endpoint.token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ using: [...MAIL_USING, ...using], methodCalls: calls }),
    // Never follow a redirect with the token; a 3xx fails below.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401) throw new JmapTokenRefusedError();
  if (!response.ok) {
    await response.body?.cancel();
    throw new JmapError(`http-${response.status}`, `Fastmail's JMAP API answered ${response.status}.`);
  }
  const body = JSON.parse(await readTextCapped(response, MAX_API_RESPONSE_BYTES)) as {
    methodResponses?: [string, Record<string, unknown>, string][];
  };
  const results = new Map<string, Record<string, unknown>>();
  for (const [name, args, callId] of body.methodResponses ?? []) {
    if (name === "error") {
      const type = typeof args.type === "string" ? args.type : "serverFail";
      throw new JmapError(type, `Fastmail refused a request (${type}).`);
    }
    // A call's own response comes first: one that implies another call, as `EmailSubmission/set`
    // with `onSuccessUpdateEmail` implies an `Email/set`, answers that one under the same ID after it.
    if (!results.has(callId)) results.set(callId, args);
  }
  for (const [name, , callId] of calls) {
    if (!results.has(callId)) throw new JmapError("serverFail", `Fastmail did not answer ${name}.`);
  }
  return results;
}

/**
 * Downloads a blob of the endpoint's account.
 * @param endpoint Where to send it, and the token.
 * @param blob The blob's id, and the type and name it is served with.
 * @param maxBytes The most to read; a larger blob throws `ResponseTooLargeError`.
 * @returns Its bytes.
 */
export async function jmapDownload(
  endpoint: JmapEndpoint, blob: { blobId: string; type: string; name: string }, maxBytes: number,
): Promise<Uint8Array> {
  return await readBytesCapped(await fetchBlob(endpoint, blob, AbortSignal.timeout(TIMEOUT_MS)), maxBytes);
}

/**
 * Opens a blob of the endpoint's account as a stream, read only as it is read. Only the wait for
 * Fastmail's answer is timed: the body comes at the pace of whoever reads it, which for a PDF
 * being transcribed can be minutes, so the reader times its own reads.
 * @param endpoint Where to send it, and the token.
 * @param blob The blob's id, and the type and name it is served with.
 * @returns Its bytes, from the start.
 */
export async function jmapOpenDownload(
  endpoint: JmapEndpoint, blob: { blobId: string; type: string; name: string },
): Promise<ReadableStream<Uint8Array>> {
  const controller = new AbortController();
  const clock = setTimeout(() => controller.abort(new Error("Fastmail's download did not answer.")), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchBlob(endpoint, blob, controller.signal);
  } finally {
    clearTimeout(clock);
  }
  if (response.body === null) throw new JmapError("serverFail", "Fastmail's download had no body.");
  return response.body;
}

/**
 * Uploads bytes as a blob of the endpoint's account (RFC 8620 §6.1).
 * @returns The new blob's ID.
 */
export async function jmapUpload(endpoint: JmapEndpoint, bytes: Uint8Array, type: string): Promise<string> {
  const url = endpoint.uploadUrl.replace(/\{accountId\}/g, encodeURIComponent(endpoint.accountId));
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": type },
    body: bytes,
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401) throw new JmapTokenRefusedError();
  if (!response.ok) {
    await response.body?.cancel();
    throw new JmapError(`http-${response.status}`, `Fastmail's upload answered ${response.status}.`);
  }
  const { blobId } = await response.json() as { blobId?: unknown };
  if (typeof blobId !== "string") throw new JmapError("serverFail", "Fastmail's upload named no blob.");
  return blobId;
}

/** Fastmail's answer to a download, once it is known to be the blob. */
async function fetchBlob(
  endpoint: JmapEndpoint, blob: { blobId: string; type: string; name: string }, signal: AbortSignal,
): Promise<Response> {
  const values: Record<string, string> = {
    accountId: endpoint.accountId, blobId: blob.blobId, type: blob.type, name: blob.name,
  };
  const url = endpoint.downloadUrl.replace(/\{([a-zA-Z]+)\}/g,
    (_, name: string) => encodeURIComponent(values[name] ?? ""));
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${endpoint.token}` },
    redirect: "manual",
    signal,
  });
  if (response.status === 401) throw new JmapTokenRefusedError();
  if (!response.ok) {
    await response.body?.cancel();
    throw new JmapError(`http-${response.status}`, `Fastmail's download answered ${response.status}.`);
  }
  return response;
}
