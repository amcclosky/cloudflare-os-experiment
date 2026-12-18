// Fastmail's JMAP session: what a token can reach, read with that token alone.

/** Fastmail's JMAP session resource (https://www.fastmail.com/dev/). */
export const JMAP_SESSION_URL = "https://api.fastmail.com/jmap/session";

/** The JMAP capability a mailbox connection needs (RFC 8621). */
export const MAIL_CAPABILITY = "urn:ietf:params:jmap:mail";

/** The JMAP capability sending needs; a token without it can read but never send. */
export const SUBMISSION_CAPABILITY = "urn:ietf:params:jmap:submission";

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
};

type SessionResponse = {
  username?: unknown;
  capabilities?: unknown;
  primaryAccounts?: Record<string, unknown>;
  accounts?: Record<string, { isReadOnly?: unknown } | undefined>;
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
  return {
    accountId,
    username: session.username,
    capabilities,
    isReadOnly: session.accounts?.[accountId]?.isReadOnly === true,
  };
}
