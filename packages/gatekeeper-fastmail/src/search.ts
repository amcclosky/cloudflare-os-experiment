// A search connection's search: Fastmail's own search syntax, as its web app writes it in a
// search URL, parsed into a tree of JMAP `Email/query` conditions (RFC 8621 §4.4.1).
//
// Fastmail's JMAP takes AND, OR and NOT trees of the standard conditions, but none of its own
// extras (contact groups, memos, attachment types, list IDs) and no search string: its `text`
// condition reads `from:alice` as two words. So the syntax is parsed here, and an operator with
// no standard condition is refused by name rather than searched for some other way. Within one
// value, Fastmail's word rules pass through unchanged: a quoted phrase is matched unstemmed and
// `bus*` matches a prefix, as in its search box.
//
// A message's content never changes in JMAP, only its folders and keywords do. So whether a
// message matches is settled in two parts: the conditions on what can change, and on what this
// side can read (dates, size, attachments), are tested here; the word conditions left over are
// asked of Fastmail for that one message, by narrowing the query to the second it arrived. That
// answer stays true for the message for good, whatever is pending.

import { urlName } from "./folders.js";

/** The fields a word condition searches. */
type WordField = "text" | "from" | "to" | "cc" | "bcc" | "subject" | "body";

/**
 * A date a search names: a day (`2026-12-15`), or a time before now (`2d`, `1w`, `3m`, `1y`, or with
 * a minus, `-30d`, as Fastmail's own search URLs write it).
 */
type DateSpec = { day: string } | { ago: number; unit: "d" | "w" | "m" | "y" };

/** A parsed search, before its folders are found. */
export type SearchNode =
  | { and: SearchNode[] }
  | { or: SearchNode[] }
  | { not: SearchNode }
  | { words: WordField[]; value: string }
  | { header: string; value?: string }
  /** `in:`: a folder by name, path or role, and with `subtree` the folders inside it too. */
  | { folder: string; subtree: boolean }
  | { keyword: string; has: boolean }
  | { attachment: boolean }
  | { date: "after" | "before" | "on"; when: DateSpec }
  | { size: "min" | "max"; bytes: number };

/** A search with its folders found, its dates worked out, and Junk and Trash left out unless named. */
export type ResolvedSearch =
  | { and: ResolvedSearch[] }
  | { or: ResolvedSearch[] }
  | { not: ResolvedSearch }
  /** A condition only Fastmail can test: words or headers. */
  | { condition: Record<string, unknown> }
  /** In any of these folders. */
  | { folders: string[] }
  /** In some folder other than these: Junk and Trash, left out unless the search names them. */
  | { outside: string[] }
  | { keyword: string; has: boolean }
  | { attachment: boolean }
  | { after: string }
  | { before: string }
  | { minSize: number }
  | { maxSize: number };

/** What this side tests of a message. */
export type MatchableEmail = {
  mailboxIds: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  hasAttachment?: boolean;
  receivedAt: string;
  size: number;
};

/** A folder, as resolving a search needs it. */
export type SearchFolder = { id: string; name: string; parentId: string | null; role: string | null };

/** The most a query may hold, as Gmail's binding limits its own. */
export const MAX_QUERY_BYTES = 4096;
const MAX_DEPTH = 16;
const MAX_TERMS = 64;

const IS_STATES: Record<string, { keyword: string; has: boolean }> = {
  read: { keyword: "$seen", has: true }, seen: { keyword: "$seen", has: true },
  unread: { keyword: "$seen", has: false }, unseen: { keyword: "$seen", has: false },
  flagged: { keyword: "$flagged", has: true }, pinned: { keyword: "$flagged", has: true },
  unflagged: { keyword: "$flagged", has: false }, unpinned: { keyword: "$flagged", has: false },
  answered: { keyword: "$answered", has: true }, replied: { keyword: "$answered", has: true },
  unanswered: { keyword: "$answered", has: false }, unreplied: { keyword: "$answered", has: false },
  draft: { keyword: "$draft", has: true }, undraft: { keyword: "$draft", has: false },
};
const HAS_STATES: Record<string, boolean> = { attachment: true, att: true, noattachment: false, noatt: false };

const WORD_OPERATORS: Record<string, WordField[]> = {
  from: ["from"], cc: ["cc"], bcc: ["bcc"], subject: ["subject"], body: ["body"],
  // Fastmail's `to:` searches To, Cc and Bcc; `tonotcc:` To alone; `with:` every address.
  to: ["to", "cc", "bcc"], tonotcc: ["to"], with: ["from", "to", "cc", "bcc"],
};

/** Fastmail operators with no standard JMAP condition, which the search box has and this can't. */
const REFUSED_OPERATORS = new Set([
  "fromin", "toin", "deliveredto", "memo", "attached", "filename", "filetype", "list", "msgid",
  "priority", "flag", "since",
]);

/** The folder roles `in:` names by role, whatever the folder is called. */
const ROLE_NAMES: Record<string, string> = {
  inbox: "inbox", archive: "archive", drafts: "drafts", sent: "sent", junk: "junk", spam: "junk", trash: "trash",
};

/** Why a search can't be used, written for whoever wrote it. */
export class SearchSyntaxError extends Error {}

// -- Parsing ----------------------------------------------------------------------------------

type Token =
  | { kind: "open" | "close" | "and" | "or" | "not" }
  | { kind: "term"; negated: boolean; operator: string | null; value: string; quoted: boolean };

/** A quoted value, its quotes and backslash escapes read: `"a \"b\""` is `a "b"`. */
function readQuoted(query: string, start: number): { value: string; end: number } {
  const quote = query[start];
  let value = "";
  for (let i = start + 1; i < query.length; i++) {
    const char = query[i];
    if (char === "\\" && i + 1 < query.length) {
      value += query[++i];
    } else if (char === quote) {
      return { value, end: i + 1 };
    } else {
      value += char;
    }
  }
  throw new SearchSyntaxError("The search has a quote that isn't closed.");
}

function tokenize(query: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < query.length) {
    const char = query[i];
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: char === "(" ? "open" : "close" });
      i++;
      continue;
    }
    let negated = false;
    // `-` and `+` before a term are NOT and AND, as Fastmail writes them.
    if ((char === "-" || char === "+") && i + 1 < query.length && !/\s/.test(query[i + 1])) {
      negated = char === "-";
      i++;
      if (query[i] === "(") {
        if (negated) tokens.push({ kind: "not" });
        continue;
      }
    }
    let operator: string | null = null;
    const named = /^([A-Za-z_]+):/.exec(query.slice(i));
    if (named) {
      operator = named[1].toLowerCase();
      i += named[0].length;
    }
    let value: string;
    let quoted = false;
    if (query[i] === "\"" || query[i] === "'") {
      ({ value, end: i } = readQuoted(query, i));
      quoted = true;
    } else {
      const start = i;
      while (i < query.length && !/[\s()]/.test(query[i])) i++;
      value = query.slice(start, i);
    }
    if (operator === null && !quoted && !negated && (value === "AND" || value === "OR" || value === "NOT")) {
      tokens.push({ kind: value.toLowerCase() as "and" | "or" | "not" });
      continue;
    }
    if (operator !== null && value === "" && !quoted) {
      throw new SearchSyntaxError(`The search's ${operator}: has nothing after it.`);
    }
    tokens.push({ kind: "term", negated, operator, value, quoted });
  }
  return tokens;
}

function parseDate(operator: string, value: string): DateSpec {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))) return { day: value };
  const relative = /^-?(\d{1,4})([dwmy])$/i.exec(value);
  if (relative) return { ago: Number(relative[1]), unit: relative[2].toLowerCase() as "d" | "w" | "m" | "y" };
  throw new SearchSyntaxError(
    `The search's ${operator}:${value} isn't a date this can read: write a day such as 2026-12-15, or a time ago such as 2d, -30d, 1w, 3m or 1y.`);
}

function parseSize(operator: string, value: string): number {
  const match = /^(\d{1,12})([kmg]?)$/i.exec(value);
  if (!match) throw new SearchSyntaxError(`The search's ${operator}:${value} isn't a size: write bytes, or a number with k, m or g.`);
  const scale = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2].toLowerCase() as "" | "k" | "m" | "g"];
  return Number(match[1]) * scale;
}

/** A word value as Fastmail's JMAP takes it: a phrase keeps its quotes, so it is matched unstemmed. */
function wordValue(value: string, quoted: boolean): string {
  return quoted ? `"${value.replace(/["\\]/g, char => `\\${char}`)}"` : value;
}

function term(token: Extract<Token, { kind: "term" }>): SearchNode {
  const { operator, value, quoted } = token;
  if (operator === null) {
    // Fastmail still reads a state in capitals, such as UNSEEN, as `is:unseen`.
    if (!quoted && /^[A-Z]+$/.test(value)) {
      const lower = value.toLowerCase();
      if (IS_STATES[lower]) return { ...IS_STATES[lower] };
      if (lower in HAS_STATES) return { attachment: HAS_STATES[lower] };
    }
    return { words: ["text"], value: wordValue(value, quoted) };
  }
  if (operator in WORD_OPERATORS) return { words: WORD_OPERATORS[operator], value: wordValue(value, quoted) };
  switch (operator) {
    case "in": {
      if (value === "*") return { folder: "*", subtree: false };
      const subtree = value.endsWith("/*");
      const name = subtree ? value.slice(0, -2) : value;
      if (name === "") throw new SearchSyntaxError("The search's in: names no folder.");
      return { folder: name, subtree };
    }
    case "is": {
      const state = IS_STATES[value.toLowerCase()];
      if (state === undefined) throw new SearchSyntaxError(`This can't search for is:${value}.`);
      return { ...state };
    }
    case "has": {
      const has = HAS_STATES[value.toLowerCase()];
      if (has === undefined) throw new SearchSyntaxError(`This can't search for has:${value}.`);
      return { attachment: has };
    }
    case "keyword": {
      if (!/^[\x21-\x7e]{1,255}$/.test(value) || /[()\]{%*"\\]/.test(value)) {
        throw new SearchSyntaxError(`The search's keyword:${value} isn't a keyword.`);
      }
      return { keyword: value, has: true };
    }
    case "before":
    case "after":
    case "date":
      return { date: operator === "date" ? "on" : operator, when: parseDate(operator, value) };
    case "larger":
    case "bigger":
    case "minsize":
      return { size: "min", bytes: parseSize(operator, value) };
    case "smaller":
    case "maxsize":
      return { size: "max", bytes: parseSize(operator, value) };
    case "header": {
      const colon = value.indexOf(":");
      const name = colon === -1 ? value : value.slice(0, colon);
      if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) throw new SearchSyntaxError(`The search's header:${value} names no header.`);
      return colon === -1 ? { header: name } : { header: name, value: value.slice(colon + 1) };
    }
  }
  if (REFUSED_OPERATORS.has(operator)) {
    throw new SearchSyntaxError(`A connection can't use Fastmail's ${operator}: in its search, which Fastmail offers only in its own app.`);
  }
  throw new SearchSyntaxError(`The search has ${operator}:, which isn't a Fastmail search operator. Put words in quotes to search for them.`);
}

/**
 * Parses a search as Fastmail's search box reads it: terms side by side must all match, `OR`
 * between terms means either (binding closer than side by side, as in Gmail), `NOT` or `-`
 * excludes the next term, and parentheses group.
 * @throws SearchSyntaxError naming what can't be used.
 */
export function parseSearch(query: string): SearchNode {
  const trimmed = query.trim();
  if (trimmed === "") throw new SearchSyntaxError("The search is empty.");
  if (new TextEncoder().encode(trimmed).length > MAX_QUERY_BYTES) {
    throw new SearchSyntaxError(`A search may be at most ${MAX_QUERY_BYTES} bytes.`);
  }
  // oxlint-disable-next-line no-control-regex -- control characters are what this refuses.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new SearchSyntaxError("A search can't hold line breaks or control characters.");
  const tokens = tokenize(trimmed);
  let at = 0;
  let terms = 0;

  const unary = (depth: number): SearchNode => {
    const token = tokens[at];
    if (token === undefined) throw new SearchSyntaxError("The search ends where a term should be.");
    if (token.kind === "not") {
      at++;
      return { not: unary(depth + 1) };
    }
    if (token.kind === "open") {
      at++;
      if (depth >= MAX_DEPTH) throw new SearchSyntaxError("The search's parentheses go too deep.");
      const inner = conjunction(depth + 1);
      if (tokens[at]?.kind !== "close") throw new SearchSyntaxError("The search has a parenthesis that isn't closed.");
      at++;
      return inner;
    }
    if (token.kind !== "term") throw new SearchSyntaxError(`The search has ${token.kind.toUpperCase()} where a term should be.`);
    at++;
    if (++terms > MAX_TERMS) throw new SearchSyntaxError(`A search may have at most ${MAX_TERMS} terms.`);
    const node = term(token);
    return token.negated ? { not: node } : node;
  };

  const disjunction = (depth: number): SearchNode => {
    const options = [unary(depth)];
    while (tokens[at]?.kind === "or") {
      at++;
      options.push(unary(depth));
    }
    return options.length === 1 ? options[0] : { or: options };
  };

  const conjunction = (depth: number): SearchNode => {
    const parts = [disjunction(depth)];
    while (at < tokens.length && tokens[at].kind !== "close") {
      if (tokens[at].kind === "and") at++;
      parts.push(disjunction(depth));
    }
    return parts.length === 1 ? parts[0] : { and: parts };
  };

  const node = conjunction(0);
  if (at < tokens.length) throw new SearchSyntaxError("The search has a closing parenthesis without an opening one.");
  return node;
}

/** The `in:` operands of a search, as written, but `in:*`. */
export function folderOperands(node: SearchNode): string[] {
  if ("and" in node) return [...new Set(node.and.flatMap(folderOperands))];
  if ("or" in node) return [...new Set(node.or.flatMap(folderOperands))];
  if ("not" in node) return folderOperands(node.not);
  return "folder" in node && node.folder !== "*" ? [node.folder] : [];
}

// -- Folders ----------------------------------------------------------------------------------

/**
 * The folder an `in:` operand names, as Fastmail reads it: a role's name (`in:sent`) names that
 * folder whatever it is called; otherwise a path from the top (`Lists/Hiking`), or a name no
 * other folder has.
 * @throws SearchSyntaxError when no folder, or more than one, has that name.
 */
export function findSearchFolder(folders: readonly SearchFolder[], operand: string): string {
  const role = ROLE_NAMES[operand.toLowerCase()];
  if (role !== undefined) {
    const found = folders.find(folder => folder.role === role);
    if (found) return found.id;
  }
  const byId = new Map(folders.map(folder => [folder.id, folder]));
  const path = (folder: SearchFolder): string => {
    const names = [folder.name];
    const seen = new Set([folder.id]);
    for (let parent = folder.parentId; parent !== null;) {
      const next = byId.get(parent);
      if (next === undefined || seen.has(next.id)) break;
      seen.add(next.id);
      names.unshift(next.name);
      parent = next.parentId;
    }
    return names.join("/");
  };
  const wanted = operand.toLowerCase();
  // Names as written, else as Fastmail's address bar writes them, each space as `_`.
  const find = (spell: (name: string) => string) => {
    const byPath = folders.filter(folder => spell(path(folder)).toLowerCase() === wanted);
    return byPath.length > 0 ? byPath : folders.filter(folder => spell(folder.name).toLowerCase() === wanted);
  };
  let matches = find(name => name);
  if (matches.length === 0) matches = find(urlName);
  if (matches.length === 1) return matches[0].id;
  throw new SearchSyntaxError(matches.length === 0
    ? `The search's in:${operand} names no folder in this Fastmail account.`
    : `More than one Fastmail folder is named ${operand}: write its whole path, such as in:Parent/${operand}.`);
}

/** `id` and every folder inside it. */
function subtree(folders: readonly SearchFolder[], id: string): string[] {
  const ids = [id];
  for (let i = 0; i < ids.length; i++) {
    for (const folder of folders) {
      if (folder.parentId === ids[i] && !ids.includes(folder.id)) ids.push(folder.id);
    }
  }
  return ids;
}

// -- Resolving --------------------------------------------------------------------------------

function utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** The start of `spec`'s day in UTC, or the time it is ago from `now`. */
function instant(spec: DateSpec, now: number, dayStart: boolean): number {
  if ("day" in spec) return Date.parse(`${spec.day}T00:00:00Z`);
  const date = new Date(now);
  if (spec.unit === "d") date.setUTCDate(date.getUTCDate() - spec.ago);
  if (spec.unit === "w") date.setUTCDate(date.getUTCDate() - 7 * spec.ago);
  if (spec.unit === "m") date.setUTCMonth(date.getUTCMonth() - spec.ago);
  if (spec.unit === "y") date.setUTCFullYear(date.getUTCFullYear() - spec.ago);
  if (dayStart) date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a search asks for Junk or Trash by `in:`, or every folder by `in:*`, so they stay in. An
 * `in:` under NOT asks to leave a folder out, not to look in it.
 */
function namesHidden(node: SearchNode, pins: Readonly<Record<string, string>>, folders: readonly SearchFolder[], hidden: readonly string[]): boolean {
  if ("and" in node) return node.and.some(each => namesHidden(each, pins, folders, hidden));
  if ("or" in node) return node.or.some(each => namesHidden(each, pins, folders, hidden));
  if ("not" in node) return false;
  if (!("folder" in node)) return false;
  if (node.folder === "*") return true;
  const id = pins[node.folder];
  return id !== undefined && (node.subtree ? subtree(folders, id) : [id]).some(each => hidden.includes(each));
}

/**
 * The search as JMAP conditions now: its `in:` folders by the IDs pinned for them (`pins`), with
 * the folders inside them for `in:<path>/*`, relative dates from `now`, and Junk and Trash left
 * out unless it names them, as Fastmail's search box leaves them out.
 * @throws Error when a pinned folder is no longer in the account.
 */
export function resolveSearch(
  node: SearchNode, pins: Readonly<Record<string, string>>, folders: readonly SearchFolder[], now: number,
): ResolvedSearch {
  const hidden = folders.filter(folder => folder.role === "junk" || folder.role === "trash").map(folder => folder.id);
  const resolve = (each: SearchNode): ResolvedSearch => {
    if ("and" in each) return { and: each.and.map(resolve) };
    if ("or" in each) return { or: each.or.map(resolve) };
    if ("not" in each) return { not: resolve(each.not) };
    if ("words" in each) {
      const conditions = each.words.map(field => ({ condition: { [field]: each.value } }));
      return conditions.length === 1 ? conditions[0] : { or: conditions };
    }
    if ("header" in each) return { condition: { header: each.value === undefined ? [each.header] : [each.header, each.value] } };
    if ("folder" in each) {
      // `in:*` is every folder: a message in any folder at all.
      if (each.folder === "*") return { outside: [] };
      const id = pins[each.folder];
      if (id === undefined || !folders.some(folder => folder.id === id)) {
        throw new Error(`The folder this search names as in:${each.folder} is no longer in the Fastmail account.`);
      }
      return { folders: each.subtree ? subtree(folders, id) : [id] };
    }
    if ("keyword" in each) return { keyword: each.keyword, has: each.has };
    if ("attachment" in each) return { attachment: each.attachment };
    if ("size" in each) return each.size === "min" ? { minSize: each.bytes } : { maxSize: each.bytes };
    const start = instant(each.when, now, each.date === "on" || "day" in each.when);
    if (each.date === "after") return { after: utc(start) };
    if (each.date === "before") return { before: utc(start) };
    return { and: [{ after: utc(start) }, { before: utc(start + DAY_MS) }] };
  };
  const resolved = resolve(node);
  if (hidden.length === 0 || namesHidden(node, pins, folders, hidden)) return resolved;
  return { and: [resolved, { outside: hidden }] };
}

// -- Testing a message ------------------------------------------------------------------------

/** The search as a JMAP filter, for `Email/query`. */
export function searchFilter(search: ResolvedSearch): Record<string, unknown> {
  const operator = (name: "AND" | "OR" | "NOT", conditions: Record<string, unknown>[]) => ({ operator: name, conditions });
  if ("and" in search) return search.and.length === 1 ? searchFilter(search.and[0]) : operator("AND", search.and.map(searchFilter));
  if ("or" in search) return search.or.length === 1 ? searchFilter(search.or[0]) : operator("OR", search.or.map(searchFilter));
  if ("not" in search) return operator("NOT", [searchFilter(search.not)]);
  if ("condition" in search) return search.condition;
  if ("folders" in search) {
    return search.folders.length === 1 ? { inMailbox: search.folders[0] }
      : operator("OR", search.folders.map(id => ({ inMailbox: id })));
  }
  if ("outside" in search) return { inMailboxOtherThan: search.outside };
  if ("keyword" in search) return search.has ? { hasKeyword: search.keyword } : { notKeyword: search.keyword };
  if ("attachment" in search) return { hasAttachment: search.attachment };
  return search;
}

/**
 * The search with everything this side can test of `email` settled: `true` or `false` when that
 * decides it, or else the filter of the word conditions left, which only Fastmail can test.
 */
export function settle(search: ResolvedSearch, email: MatchableEmail): boolean | Record<string, unknown> {
  if ("and" in search || "or" in search) {
    const all = "and" in search;
    const parts: Record<string, unknown>[] = [];
    for (const part of all ? search.and : search.or) {
      const settled = settle(part, email);
      if (settled === !all) return !all;
      if (settled !== all) parts.push(settled as Record<string, unknown>);
    }
    if (parts.length === 0) return all;
    return parts.length === 1 ? parts[0] : { operator: all ? "AND" : "OR", conditions: parts };
  }
  if ("not" in search) {
    const settled = settle(search.not, email);
    return typeof settled === "boolean" ? !settled : { operator: "NOT", conditions: [settled] };
  }
  if ("condition" in search) return search.condition;
  if ("folders" in search) return search.folders.some(id => email.mailboxIds[id] === true);
  if ("outside" in search) return Object.keys(email.mailboxIds).some(id => email.mailboxIds[id] && !search.outside.includes(id));
  if ("keyword" in search) return (email.keywords?.[search.keyword] === true) === search.has;
  if ("attachment" in search) return (email.hasAttachment === true) === search.attachment;
  if ("after" in search) return Date.parse(email.receivedAt) >= Date.parse(search.after);
  if ("before" in search) return Date.parse(email.receivedAt) < Date.parse(search.before);
  if ("minSize" in search) return email.size >= search.minSize;
  return email.size < search.maxSize;
}

/** The most `Email/query` calls one JMAP request holds, as Fastmail's session says. */
const CALLS_PER_REQUEST = 50;

/** One message whose remaining word conditions only Fastmail can test. */
export type WordCheck = { id: string; receivedAt: string; filter: Record<string, unknown> };

/**
 * Whether Fastmail finds each of `checks`' messages, in order: each its filter, narrowed to the
 * second its message arrived, which holds few other messages. A message's words never change,
 * so the answer stands once Fastmail's index has the message.
 */
export async function checkWords(
  request: (calls: (accountId: string) => [string, Record<string, unknown>, string][]) => Promise<Map<string, Record<string, unknown>>>,
  checks: readonly WordCheck[],
): Promise<boolean[]> {
  const found: boolean[] = [];
  for (let start = 0; start < checks.length; start += CALLS_PER_REQUEST) {
    const batch = checks.slice(start, start + CALLS_PER_REQUEST);
    const results = await request(accountId => batch.map((check, index) => {
      const second = Math.floor(Date.parse(check.receivedAt) / 1000) * 1000;
      return ["Email/query", {
        accountId,
        filter: { operator: "AND", conditions: [check.filter, { after: utc(second) }, { before: utc(second + 1000) }] },
        limit: 256,
      }, `w${index}`];
    }));
    batch.forEach((check, index) => {
      found.push((results.get(`w${index}`) as { ids: string[] }).ids.includes(check.id));
    });
  }
  return found;
}
