// A search connection, run through a facet as the overseer runs it, against a fake Fastmail
// mailbox: what it sees, how pending changes move mail into and out of it, and what it can change.

import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSubresourceId, parseMailboxUrl } from "../src/resources.js";
import { ALICE, FakeFastmail, type FakeEmail } from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ALICE_ACCOUNT = accountSubresourceId(ALICE.accountId);

/** Alice's mail: lunch in the Inbox, spam, a receipt filed away and its reply, and a draft. */
const MAIL: FakeEmail[] = [
  {
    id: "e1", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", subject: "Lunch",
    receivedAt: "2026-12-10T09:00:00Z", keywords: ["$seen", "$flagged"],
  },
  {
    id: "e2", threadId: "t1", mailboxIds: ["mb-inbox"], from: "alice@fastmail.com", subject: "Re: Lunch",
    receivedAt: "2026-12-11T09:00:00Z",
  },
  {
    id: "e3", threadId: "t3", mailboxIds: ["mb-junk"], from: "spam@example.com", subject: "Lunch special",
    receivedAt: "2026-12-12T09:00:00Z",
  },
  {
    id: "e5", threadId: "t5", mailboxIds: ["mb-receipts"], from: "shop@example.com", subject: "Receipt #42",
    receivedAt: "2026-12-15T00:00:00Z", keywords: ["$seen"],
  },
  {
    id: "e6", threadId: "t5", mailboxIds: ["mb-inbox"], from: "shop@example.com", subject: "Re: Receipt #42",
    receivedAt: "2026-12-14T23:59:59Z", keywords: ["$flagged"],
  },
  {
    id: "d1", threadId: "td", mailboxIds: ["mb-drafts"], from: "alice@fastmail.com", subject: "Unsent",
    receivedAt: "2026-12-16T09:00:00Z", keywords: ["$draft", "$seen"],
  },
];

async function alice() {
  const fake = new FakeFastmail().install();
  const store = fake.store(ALICE);
  store.mailboxes.push(
    { id: "mb-archive", name: "Archive", parentId: null, role: "archive" },
    { id: "mb-drafts", name: "Drafts", parentId: null, role: "drafts" },
  );
  store.emails.push(...structuredClone(MAIL));
  return { fake, store, id: await connected(fake, ALICE) };
}

function ok<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(`Expected success, got: ${outcome.error}`);
  return outcome.ok;
}

function failure(outcome: Outcome<unknown>): string {
  if (!("error" in outcome)) throw new Error(`Expected a failure, got: ${JSON.stringify(outcome.ok)}`);
  return outcome.error;
}

/** A connection of `userObjectId` to what `search` finds. */
function search(userObjectId: string, query: string) {
  const props = { userObjectId, folderPath: null, search: query };
  const name = crypto.randomUUID();
  return {
    run: (...steps: Step[]) => hooks().run(name, props, steps),
    observations: () => hooks().observations(name),
    actions: () => hooks().actions(name),
    applyAll: async () => ok(await hooks().apply(name, props, (await hooks().actions(name)).map(action => action.id))),
  };
}

type Info = { id: string; emailCount?: number; folderIds?: string[] };

async function ids(outcome: Promise<Outcome<unknown>>): Promise<string[]> {
  return (ok(await outcome) as { info: Info }[] | null ?? []).map(entry => entry.info.id);
}

describe("a search connection", () => {
  it("lists what its search finds in any folder but Junk and Trash, and reports the account", async () => {
    const { id } = await alice();
    const shopOrLunch = search(id, "from:shop OR subject:lunch");
    expect(await ids(shopOrLunch.run(["listEmails"], ["next"]))).toEqual(["e5", "e6", "e2", "e1"]);
    expect((await shopOrLunch.observations()).map(observation => observation.subresources)).toEqual([[ALICE_ACCOUNT]]);
    // A caller's search runs within it.
    expect(await ids(shopOrLunch.run(["searchEmails", { folderId: "mb-receipts" }], ["next"]))).toEqual(["e5"]);
    expect(await ids(shopOrLunch.run(["searchEmails", { subject: "lunch" }], ["next"]))).toEqual(["e2", "e1"]);
    // Naming Junk brings it in.
    expect(await ids(search(id, "in:spam").run(["listEmails"], ["next"]))).toEqual(["e3"]);
  });

  it("searches only the folder a search URL was made in, named as Fastmail's address bar writes it", async () => {
    const { store, id } = await alice();
    store.mailboxes.push({ id: "mb-outliers", name: "Outliers Inbox", parentId: null, role: null });
    store.emails.push(
      { id: "c1", threadId: "tc1", mailboxIds: ["mb-outliers"], from: "club@example.com", subject: "Coach times", receivedAt: "2026-12-17T09:00:00Z" },
      { id: "c2", threadId: "tc2", mailboxIds: ["mb-inbox"], from: "club@example.com", subject: "Coach fees", receivedAt: "2026-12-18T09:00:00Z" },
    );
    const { search: query } = parseMailboxUrl("https://app.fastmail.com/mail/Outliers_Inbox/search:coach/?u=e0f940e3");
    expect(query).toBe("in:Outliers_Inbox coach");
    expect(await ids(search(id, query!).run(["listEmails"], ["next"]))).toEqual(["c1"]);
    expect(await ids(search(id, "coach").run(["listEmails"], ["next"]))).toEqual(["c2", "c1"]);
  });

  it("opens only what its search finds, and a conversation's matching messages alone", async () => {
    const { id } = await alice();
    const unread = search(id, "is:unread");
    expect(failure(await unread.run(["getEmail", "e1"]))).toMatch(/can't see/);
    expect(await ids(unread.run(["getThread", "t1"], ["emails"]))).toEqual(["e2"]);
    expect(ok(await unread.run(["listThreads"], ["next"]))).toMatchObject([
      { info: { id: "t5", emailCount: 1 } }, { info: { id: "t1", emailCount: 1 } },
    ]);
    // Every folder a message is in shows, as on the whole mailbox.
    expect(ok(await unread.run(["getEmail", "e6"], ["getMetadata"]))).toMatchObject({ folderIds: ["mb-inbox"] });
    expect(failure(await unread.run(["listFolders"]))).toBeTruthy();
    // Drafts it didn't start, here the one already in Drafts, aren't its own.
    expect(await ids(unread.run(["listDrafts"], ["next"]))).toEqual([]);
  });

  it("shows a pending change taking mail out of its search at once, asking Fastmail about the words left", async () => {
    const { fake, id } = await alice();
    // e1 is in through its subject and its flag; e6 through its flag alone.
    const lunchOrFlagged = search(id, "subject:lunch OR is:flagged");
    expect(await ids(lunchOrFlagged.run(["listEmails"], ["next"]))).toEqual(["e6", "e2", "e1"]);
    const queries = fake.count("Email/query");
    ok(await lunchOrFlagged.run(["getEmail", "e1"], ["unflag"]));
    ok(await lunchOrFlagged.run(["getEmail", "e6"], ["unflag"]));
    // Unflagged, e1 still matches by its subject and e6 matches nothing: Fastmail settles both.
    expect(await ids(lunchOrFlagged.run(["listEmails"], ["next"]))).toEqual(["e2", "e1"]);
    expect(fake.count("Email/query") - queries).toBeGreaterThan(1);
    expect(failure(await lunchOrFlagged.run(["getEmail", "e6"]))).toMatch(/can't see/);
    // Applied, Fastmail's own query agrees.
    await lunchOrFlagged.applyAll();
    expect(await ids(search(id, "subject:lunch OR is:flagged").run(["listEmails"], ["next"]))).toEqual(["e2", "e1"]);
  });

  it("archives and trashes, but files nothing between folders", async () => {
    const { id } = await alice();
    const shop = search(id, "from:shop");
    expect(failure(await shop.run(["getEmail", "e6"], ["moveToFolder", "mb-projects"])))
      .toMatch(/not one folder or search/);
    expect(failure(await shop.run(["getThread", "t5"], ["addToFolder", "mb-projects"]))).toMatch(/not one folder or search/);
    // Archived, e6 is still from the shop; trashed, it leaves the search.
    ok(await shop.run(["getEmail", "e6"], ["archive"]));
    expect(ok(await shop.run(["getEmail", "e6"], ["getMetadata"]))).toMatchObject({ folderIds: ["mb-archive"] });
    ok(await shop.run(["getEmail", "e5"], ["trash"]));
    expect(await ids(shop.run(["listEmails"], ["next"]))).toEqual(["e6"]);
  });

  it("stays on the folder its search names when the folder is renamed", async () => {
    const { fake, id } = await alice();
    const receipts = search(id, "in:Receipts");
    expect(await ids(receipts.run(["listEmails"], ["next"]))).toEqual(["e5"]);
    fake.store(ALICE).mailboxes.find(mailbox => mailbox.id === "mb-receipts")!.name = "Receipts 2026";
    expect(await ids(receipts.run(["listEmails"], ["next"]))).toEqual(["e5"]);
    expect(failure(await search(id, "in:Receipts").run(["listEmails"]))).toMatch(/in:Receipts names no folder/);
  });
});
