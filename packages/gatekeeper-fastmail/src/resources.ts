import type { AvatarImage, SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { parseSearch } from "./search.js";

/** Fastmail's web app origin, whose mail URLs name the resources this gatekeeper binds. */
const APP_ORIGIN = "https://app.fastmail.com";

/** Folder path segments longer than this are refused: no real folder name comes close. */
const MAX_SEGMENT_LENGTH = 255;
const MAX_SEGMENTS = 32;

/** A simple envelope mark, not Fastmail's own logo. */
export const FASTMAIL_ICON: AvatarImage = {
  url: "data:image/svg+xml," + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><path fill='#0067B9' " +
    "d='M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zm0 2v.4l8 5.2 " +
    "8-5.2V7l-8 5-8-5z'/></svg>"),
};

/** A whole Fastmail mailbox, or one folder of it. */
export const MAILBOX_RESOURCE: SupportedResource = {
  id: "mailbox",
  urlPattern: `${APP_ORIGIN}/mail/*`,
  title: "Fastmail Mailbox",
  description: "Read and organize email in your whole mailbox, in one folder, or that a search finds.",
  // Private to the connected account (see accountSubresourceId), so the Share dialog warns upfront.
  ownerOnly: true,
  icon: FASTMAIL_ICON,
};

/** The account's own contacts: its personal address book and contact groups. */
export const CONTACTS_RESOURCE: SupportedResource = {
  id: "contacts",
  urlPattern: `${APP_ORIGIN}/contacts/*`,
  title: "Fastmail Contacts",
  description: "Look up, search and edit your Fastmail contacts and contact groups.",
  // Private to the connected account, as the mailbox is (see accountSubresourceId).
  ownerOnly: true,
  icon: FASTMAIL_ICON,
};

/** Every resource type this gatekeeper offers. */
export const SUPPORTED_RESOURCES: SupportedResource[] = [MAILBOX_RESOURCE, CONTACTS_RESOURCE];

/** The canonical URL of the contacts resource, Fastmail's own contacts page. */
export const CONTACTS_URL = `${APP_ORIGIN}/contacts/`;

/** Whether `url` names the contacts resource: Fastmail's contacts page, or any page under it. */
export function isContactsUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.origin === APP_ORIGIN && /^\/contacts(?:\/|$)/.test(parsed.pathname);
}

/**
 * What a mailbox URL binds: the whole mailbox (`folderPath` null), the folder at `folderPath`, its
 * names from the top level down, or the messages a Fastmail `search` finds. A folder is named by
 * path, as Fastmail's URLs name it, and resolved once to Fastmail's stable folder ID when the
 * binding is first used; so is each folder a search names. Bindings made before searches existed
 * have no `search`.
 */
export type MailboxTarget = { folderPath: string[] | null; search?: string };

const SEARCH_PREFIX = "search:";

/**
 * Fastmail web app segments under `/mail/` that name a page or a message, not a folder: an open
 * message (`<threadId>.<emailId>`, as third-party Fastmail tools document its links), the
 * composer, and a search. Not checked against a real account.
 */
const MESSAGE_SEGMENT = /^T[A-Za-z0-9_-]+\.M[A-Za-z0-9_-]+$/;
const ROUTE_SEGMENTS = new Set(["compose"]);

/**
 * Parses a mailbox URL: `https://app.fastmail.com/mail/` or `/mail/Inbox/` for the whole mailbox,
 * the way Gmail's `#inbox` stands for the whole Gmail mailbox, `/mail/<folder>/<subfolder>/` for
 * one folder, and `/mail/search:<query>/`, the address Fastmail shows for a search, for what the
 * search finds. Fastmail's own query string (`?u=…`, the signed-in user) and any fragment are
 * ignored. A search made while a folder is open, `/mail/<folder>/search:<query>/`, is that search
 * with `in:<folder>` before it. A link to a message or the composer is refused rather than read as
 * a folder.
 * @param url A resource URL, as a user or agent supplied it.
 * @returns The binding's target.
 * @throws Error for any other origin or path, a folder name that can't be one, or a search this
 * gatekeeper can't run (`SearchSyntaxError`, naming why).
 */
export function parseMailboxUrl(url: string): MailboxTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Not a Fastmail mailbox URL.");
  }
  if (parsed.origin !== APP_ORIGIN) throw new Error("Not a Fastmail mailbox URL.");
  const segments = parsed.pathname.split("/").filter(segment => segment !== "");
  if (segments[0] !== "mail") throw new Error("Not a Fastmail mailbox URL.");
  const search = searchInSegments(segments);
  if (search !== null) {
    parseSearch(search);
    return { folderPath: null, search };
  }

  const names = segments.slice(1).map(decodeFolderName);
  if (names.length > MAX_SEGMENTS) throw new Error("That folder is nested too deeply.");
  for (const name of names) {
    if (MESSAGE_SEGMENT.test(name) || ROUTE_SEGMENTS.has(name) || name.startsWith("search:")) {
      throw new Error("That links to a message or a page, not a folder. Open the folder instead.");
    }
  }
  if (names.length === 0 || isInboxAlone(names)) return { folderPath: null };
  return { folderPath: names };
}

/**
 * The search a mailbox URL's path segments name, decoded but not checked, or null for none.
 * @throws Error when it is not validly encoded.
 */
function searchInSegments(segments: readonly string[]): string | null {
  const at = segments.findIndex((segment, index) => index > 0 && segment.startsWith(SEARCH_PREFIX));
  if (segments[0] !== "mail" || at < 0) return null;
  // A slash in the search, as in `in:Lists/Hiking`, may come unencoded.
  const raw = segments.slice(at).join("/").slice(SEARCH_PREFIX.length);
  let search: string;
  try {
    // Fastmail writes a space in a search as `+`, which decodeURIComponent leaves alone.
    search = decodeURIComponent(raw.replace(/\+/g, " ")).trim();
  } catch {
    throw new Error("The search in that URL is not validly encoded.");
  }
  // A search made while a folder is open follows the folder's path, as in
  // `/mail/Outliers_Inbox/search:coach/`, and searches only that folder: the same search with the
  // folder as an `in:`, which is pinned to its ID as any other is.
  if (at === 1 || search === "") return search;
  const path = segments.slice(1, at).map(decodeFolderName).join("/");
  return `in:${/[\s()"']/.test(path) ? `"${path.replace(/["\\]/g, "\\$&")}"` : path} ${search}`;
}

/**
 * The search a Fastmail search URL names, as written, whether or not this gatekeeper can run it;
 * null for any other URL. For the configurator, which shows the user what to fix.
 */
export function searchInUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== APP_ORIGIN) return null;
    return searchInSegments(parsed.pathname.split("/").filter(segment => segment !== ""));
  } catch {
    return null;
  }
}

/**
 * The canonical URL of a mailbox target, which {@link parseMailboxUrl} reads back unchanged.
 * @param target The whole mailbox or a folder.
 * @returns The URL.
 * @throws Error for a target `parseMailboxUrl` can't produce: an empty path, a name that can't be
 * a folder's, or the top-level Inbox alone, whose URL stands for the whole mailbox.
 */
export function mailboxUrl(target: MailboxTarget): string {
  if (target.search !== undefined) {
    if (target.folderPath !== null) throw new Error("A search can't be bound within a folder.");
    const search = target.search.trim();
    parseSearch(search);
    return `${APP_ORIGIN}/mail/${SEARCH_PREFIX}${encodeURIComponent(search).replace(/%20/g, "+")}/`;
  }
  const names = target.folderPath ?? [];
  if (target.folderPath !== null && (names.length === 0 || isInboxAlone(names))) {
    throw new Error("That folder can't be bound on its own.");
  }
  names.forEach(checkFolderName);
  if (names.length > MAX_SEGMENTS) throw new Error("That folder is nested too deeply.");
  const path = names.map(name => `${encodeURIComponent(name)}/`).join("");
  return `${APP_ORIGIN}/mail/${path}`;
}

/** The top-level Inbox, which Fastmail matches whatever its case. */
function isInboxAlone(names: readonly string[]): boolean {
  return names.length === 1 && names[0].toLowerCase() === "inbox";
}

function decodeFolderName(segment: string): string {
  let name: string;
  try {
    name = decodeURIComponent(segment);
  } catch {
    throw new Error("A folder name in that URL is not validly encoded.");
  }
  checkFolderName(name);
  return name;
}

function checkFolderName(name: string): void {
  // `/` would split one folder name into two on the way back, and `.`/`..` are path syntax.
  if (name === "" || name === "." || name === ".." || name.includes("/") ||
      // oxlint-disable-next-line no-control-regex -- control characters are what this refuses.
      /[\u0000-\u001F\u007F]/.test(name) || name.length > MAX_SEGMENT_LENGTH) {
    throw new Error("That URL names a folder that can't exist.");
  }
}

/**
 * The subresource every read through a binding reports: the Fastmail account its data came from,
 * by its JMAP account ID. The mailbox is private to that account, so only an observer whose own
 * connection's *primary* mail account is this one may see it, whatever folder the binding is
 * narrowed to. Reaching it as a shared account does not count: sharing in JMAP is per folder.
 * A contacts binding reports the same ID: it reads only the account's own address books, never
 * the shared one a multi-user Fastmail account offers, which lives in another account.
 * @param accountId The JMAP account ID pinned when the account connected.
 * @returns The encoded subresource ID, `account/<accountId>`.
 */
export function accountSubresourceId(accountId: string): string {
  return formatSubresourceId({ fragments: [{ name: "account", id: accountId }] });
}

/**
 * Reads back an ID {@link accountSubresourceId} produced.
 * @param id A reported subresource ID.
 * @returns The JMAP account ID it names.
 * @throws Error for any other kind of ID.
 */
export function parseAccountSubresourceId(id: string): string {
  const { namespace, fragments } = parseSubresourceId(id);
  if (namespace !== undefined || fragments.length !== 1 || fragments[0].name !== "account") {
    throw new Error(`Not a Fastmail subresource ID: ${id}`);
  }
  return fragments[0].id;
}
