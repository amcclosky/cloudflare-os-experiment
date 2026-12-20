// A search connection's search: Fastmail's syntax parsed into JMAP conditions, its folders and
// dates resolved, and a message tested against it here as far as this side can.

import { describe, expect, it } from "vitest";
import {
  SearchSyntaxError, findSearchFolder, parseSearch, resolveSearch, searchFilter, settle, type MatchableEmail, type SearchFolder,
} from "../src/search.js";

const FOLDERS: SearchFolder[] = [
  { id: "inbox", name: "Inbox", parentId: null, role: "inbox" },
  { id: "sent", name: "Sent Items", parentId: null, role: "sent" },
  { id: "junk", name: "Spam", parentId: null, role: "junk" },
  { id: "trash", name: "Trash", parentId: null, role: "trash" },
  { id: "lists", name: "Lists", parentId: null, role: null },
  { id: "hiking", name: "Hiking", parentId: "lists", role: null },
  { id: "trails", name: "Trails", parentId: "hiking", role: null },
  { id: "work-notes", name: "Notes", parentId: "inbox", role: null },
  { id: "home-notes", name: "Notes", parentId: "lists", role: null },
  { id: "outliers", name: "Outliers Inbox", parentId: null, role: null },
];

const NOW = Date.parse("2026-12-19T15:30:00Z");

/** The JMAP filter `query` runs as, its `in:` folders found as a binding would find them. */
function filter(query: string) {
  const node = parseSearch(query);
  const pins: Record<string, string> = {};
  const collect = (each: ReturnType<typeof parseSearch>): void => {
    if ("and" in each) each.and.forEach(collect);
    else if ("or" in each) each.or.forEach(collect);
    else if ("not" in each) collect(each.not);
    else if ("folder" in each && each.folder !== "*") pins[each.folder] = findSearchFolder(FOLDERS, each.folder);
  };
  collect(node);
  return searchFilter(resolveSearch(node, pins, FOLDERS, NOW));
}

const OUTSIDE = { inMailboxOtherThan: ["junk", "trash"] };
const and = (...conditions: unknown[]) => ({ operator: "AND", conditions });
const or = (...conditions: unknown[]) => ({ operator: "OR", conditions });
const not = (condition: unknown) => ({ operator: "NOT", conditions: [condition] });

describe("parsing", () => {
  it("binds OR closer than terms side by side, and NOT or - closest", () => {
    expect(filter("from:rob subject:lunch OR subject:dinner")).toEqual(and(
      and({ from: "rob" }, or({ subject: "lunch" }, { subject: "dinner" })), OUTSIDE));
    expect(filter("(from:rob subject:lunch) OR -subject:dinner")).toEqual(and(
      or(and({ from: "rob" }, { subject: "lunch" }), not({ subject: "dinner" })), OUTSIDE));
    expect(filter("NOT (from:rob OR from:jeff) AND invoice")).toEqual(and(
      and(not(or({ from: "rob" }, { from: "jeff" })), { text: "invoice" }), OUTSIDE));
  });

  it("reads to: as Fastmail does, across To, Cc and Bcc, and keeps a phrase's quotes for Fastmail", () => {
    expect(filter("to:jane")).toEqual(and(or({ to: "jane" }, { cc: "jane" }, { bcc: "jane" }), OUTSIDE));
    expect(filter("tonotcc:jane")).toEqual(and({ to: "jane" }, OUTSIDE));
    expect(filter(`subject:'say "hi"' bus*`)).toEqual(and(
      and({ subject: `"say \\"hi\\""` }, { text: "bus*" }), OUTSIDE));
  });

  it("reads states, in both spellings, and sizes", () => {
    expect(filter("is:unread UNSEEN is:pinned has:noatt larger:2m")).toEqual(and(and(
      { notKeyword: "$seen" }, { notKeyword: "$seen" }, { hasKeyword: "$flagged" }, { hasAttachment: false },
      { minSize: 2 * 1024 * 1024 }), OUTSIDE));
  });

  it("refuses what it can't search for, naming it", () => {
    const refusals: [string, RegExp][] = [
      ["fromin:contacts", /fromin:/],
      ["filetype:pdf", /filetype:/],
      ["is:muted", /is:muted/],
      ["frobnicate:x", /isn't a Fastmail search operator/],
      ["after:\"2 weeks ago\"", /isn't a date/],
      ["(from:rob", /isn't closed/],
      ["from:rob)", /without an opening/],
      ["subject:\"open", /quote that isn't closed/],
      ["from:", /nothing after it/],
      ["a OR", /ends where a term should be/],
      ["   ", /empty/],
    ];
    for (const [query, message] of refusals) {
      expect(() => parseSearch(query), query).toThrow(SearchSyntaxError);
      expect(() => parseSearch(query), query).toThrow(message);
    }
  });
});

describe("resolving", () => {
  it("finds in: by role, path or a name no other folder has, and refuses a shared name", () => {
    expect(filter("in:sent")).toEqual(and({ inMailbox: "sent" }, OUTSIDE));
    expect(filter("in:hiking")).toEqual(and({ inMailbox: "hiking" }, OUTSIDE));
    expect(filter("in:Lists/Notes")).toEqual(and({ inMailbox: "home-notes" }, OUTSIDE));
    // As Fastmail's address bar writes a name, each space as `_`.
    expect(filter("in:Outliers_Inbox")).toEqual(and({ inMailbox: "outliers" }, OUTSIDE));
    expect(() => filter("in:Notes")).toThrow(/More than one Fastmail folder is named Notes/);
    expect(() => filter("in:Nowhere")).toThrow(/names no folder/);
    // A folder and those inside it.
    expect(filter("in:Lists/Hiking/*")).toEqual(and(or({ inMailbox: "hiking" }, { inMailbox: "trails" }), OUTSIDE));
  });

  it("leaves Junk and Trash out unless the search names one, or every folder", () => {
    expect(filter("in:trash from:shop")).toEqual(and({ inMailbox: "trash" }, { from: "shop" }));
    // Leaving Junk out doesn't bring Trash in.
    expect(filter("from:shop NOT in:spam")).toEqual(and(and({ from: "shop" }, not({ inMailbox: "junk" })), OUTSIDE));
    expect(filter("from:shop in:*")).toEqual(and({ from: "shop" }, { inMailboxOtherThan: [] }));
  });

  it("works out dates in UTC, a relative one from now", () => {
    expect(filter("after:2026-12-15 before:1w")).toEqual(and(
      and({ after: "2026-12-15T00:00:00Z" }, { before: "2026-12-12T15:30:00Z" }), OUTSIDE));
    expect(filter("after:-30d")).toEqual(filter("after:30d"));
    expect(filter("date:1m")).toEqual(and(
      and({ after: "2026-11-19T00:00:00Z" }, { before: "2026-11-20T00:00:00Z" }), OUTSIDE));
  });

  it("stops at a pinned folder that is gone", () => {
    expect(() => resolveSearch(parseSearch("in:Hiking"), { Hiking: "deleted" }, FOLDERS, NOW)).toThrow(/no longer/);
  });
});

describe("settling a message", () => {
  const email = (extra: Partial<MatchableEmail> = {}): MatchableEmail => ({
    mailboxIds: { inbox: true }, keywords: {}, hasAttachment: false, receivedAt: "2026-12-18T10:00:00Z", size: 4000, ...extra,
  });
  const settled = (query: string, message: MatchableEmail) =>
    settle(resolveSearch(parseSearch(query), { hiking: "hiking" }, FOLDERS, NOW), message);

  it("answers from what can change and what it can read, without asking Fastmail", () => {
    expect(settled("is:unread OR subject:invoice", email())).toBe(true);
    expect(settled("is:unread", email({ keywords: { $seen: true } }))).toBe(false);
    expect(settled("in:hiking subject:invoice", email())).toBe(false);
    expect(settled("after:2d larger:5k", email())).toBe(false);
    // Junk is left out even when nothing else is asked about.
    expect(settled("is:unread", email({ mailboxIds: { junk: true } }))).toBe(false);
  });

  it("leaves only the word conditions it can't test", () => {
    expect(settled("is:unread subject:invoice", email())).toEqual({ subject: "invoice" });
    expect(settled("is:unread OR subject:invoice", email({ keywords: { $seen: true } }))).toEqual({ subject: "invoice" });
    expect(settled("NOT (is:flagged OR from:rob)", email())).toEqual(not({ from: "rob" }));
  });
});
