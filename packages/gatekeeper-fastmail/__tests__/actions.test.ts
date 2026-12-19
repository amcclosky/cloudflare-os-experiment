// Mailbox changes, run through a facet as the overseer runs it, against a fake Fastmail mailbox:
// what each change submits, how reads show it while it is pending, and what applying it does.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ALICE, FakeFastmail, type FakeEmail } from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Alice's mail: a conversation of two in the Inbox, and a receipt filed in Projects/Receipts. */
const MAIL: FakeEmail[] = [
  {
    id: "e1", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", subject: "Lunch",
    receivedAt: "2026-12-10T09:00:00Z", text: "See you at noon",
  },
  {
    id: "e2", threadId: "t1", mailboxIds: ["mb-inbox"], from: "alice@fastmail.com", subject: "Re: Lunch",
    receivedAt: "2026-12-11T09:00:00Z", text: "Sounds good",
  },
  {
    id: "e5", threadId: "t5", mailboxIds: ["mb-receipts"], from: "shop@example.com", subject: "Receipt #42",
    receivedAt: "2026-12-15T00:00:00Z", keywords: ["$seen"],
  },
];

async function alice() {
  const fake = new FakeFastmail().install();
  const store = fake.store(ALICE);
  store.mailboxes.push({ id: "mb-archive", name: "Archive", parentId: null, role: "archive" });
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

function binding(userObjectId: string, folderPath: string[] | null = null) {
  const props = { userObjectId, folderPath };
  const name = crypto.randomUUID();
  return {
    run: (...steps: Step[]) => hooks().run(name, props, steps),
    actions: () => hooks().actions(name),
    applyAll: async () => ok(await hooks().apply(name, props, (await hooks().actions(name)).map(action => action.id))),
    reject: (id: number) => hooks().reject(name, props, id),
    autoApprovable: () => hooks().autoApprovable(name, props),
    branchHarness: () => hooks().branchHarness(name, props),
  };
}

type Info = { id: string; folderIds?: string[]; isUnread?: boolean; isFlagged?: boolean };

async function ids(outcome: Promise<Outcome<unknown>>): Promise<string[]> {
  return (ok(await outcome) as { info: Info }[]).map(entry => entry.info.id);
}

function folderOf(store: { emails: FakeEmail[] }, id: string): string[] {
  return store.emails.find(email => email.id === id)!.mailboxIds;
}

describe("changing mail", () => {
  it("archives a conversation only through lastEmailId, shown at once and made on apply", async () => {
    const { store, id } = await alice();
    // Arrives after the agent read the conversation.
    store.emails.push({
      id: "e3", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", subject: "Re: Lunch",
      receivedAt: "2026-12-12T09:00:00Z",
    });
    const mailbox = binding(id);
    ok(await mailbox.run(["getThread", "t1"], ["archive", "e2"]));

    // Pending: Fastmail is untouched, but reads show the move.
    expect(folderOf(store, "e1")).toEqual(["mb-inbox"]);
    expect(await ids(mailbox.run(["listEmails"], ["next"]))).toEqual(["e3"]);
    const emails = ok(await mailbox.run(["getThread", "t1"], ["emails"])) as { info: Info }[];
    expect(emails.map(entry => [entry.info.id, entry.info.folderIds])).toEqual([
      ["e1", ["mb-archive"]], ["e2", ["mb-archive"]], ["e3", ["mb-inbox"]],
    ]);

    const [action] = await mailbox.actions();
    expect(action.description.title).toBe("Archive: 2 Fastmail messages");
    expect((await mailbox.applyAll()).applied).toEqual([action.id]);
    expect(folderOf(store, "e1")).toEqual(["mb-archive"]);
    expect(folderOf(store, "e2")).toEqual(["mb-archive"]);
    expect(folderOf(store, "e3")).toEqual(["mb-inbox"]);
    // Applied, it is shown once, from Fastmail.
    expect(await ids(mailbox.run(["listEmails"], ["next"]))).toEqual(["e3"]);
  });

  it("brings a message moved into a folder into that folder's listing, and its counts", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    ok(await mailbox.run(["getEmail", "e1"], ["moveToFolder", "mb-receipts"]));
    ok(await mailbox.run(["getEmail", "e1"], ["markRead"]));

    expect(await ids(mailbox.run(["searchEmails", { folderId: "mb-receipts" }], ["next"]))).toEqual(["e5", "e1"]);
    expect(await ids(mailbox.run(["searchThreads", { folderId: "mb-receipts" }], ["next"]))).toEqual(["t5", "t1"]);
    const folders = ok(await mailbox.run(["listFolders"])) as { id: string; totalEmails: number; unreadEmails: number }[];
    expect(folders.find(folder => folder.id === "mb-receipts")).toMatchObject({ totalEmails: 2, unreadEmails: 0 });
    expect(folders.find(folder => folder.id === "mb-inbox")).toMatchObject({ totalEmails: 1, unreadEmails: 1 });

    await mailbox.applyAll();
    expect(folderOf(store, "e1")).toEqual(["mb-receipts"]);
    expect(store.emails.find(email => email.id === "e1")!.keywords).toEqual(["$seen"]);
  });

  it("moves mail into a folder created in the same batch, by the ID createFolder returned", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    const created = ok(await mailbox.run(["createFolder", "Lunches", "mb-projects"])) as { id: string; path: string };
    expect(created.path).toBe("Projects/Lunches");
    ok(await mailbox.run(["getThread", "t1"], ["moveToFolder", created.id]));
    expect(await ids(mailbox.run(["searchEmails", { folderId: created.id }], ["next"]))).toEqual(["e2", "e1"]);

    await mailbox.applyAll();
    const made = store.mailboxes.find(folder => folder.name === "Lunches")!;
    expect(made.parentId).toBe("mb-projects");
    expect(folderOf(store, "e1")).toEqual([made.id]);
    // The ID it was handed still works once Fastmail has the folder.
    expect(await ids(mailbox.run(["searchEmails", { folderId: created.id }], ["next"]))).toEqual(["e2", "e1"]);
  });

  it("renames and deletes only empty folders the user made", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    expect(failure(await mailbox.run(["renameFolder", "mb-inbox", "Mail"]))).toMatch(/can't be renamed/);
    expect(failure(await mailbox.run(["deleteFolder", "mb-receipts"]))).toMatch(/isn't empty/);
    // Projects holds Receipts, so it isn't empty either.
    expect(failure(await mailbox.run(["deleteFolder", "mb-projects"]))).toMatch(/isn't empty/);

    ok(await mailbox.run(["getEmail", "e5"], ["trash"]));
    ok(await mailbox.run(["deleteFolder", "mb-receipts"]));
    ok(await mailbox.run(["renameFolder", "mb-projects", "Work"]));
    const paths = (ok(await mailbox.run(["listFolders"])) as { path: string }[]).map(folder => folder.path);
    expect(paths).toEqual(["Archive", "Inbox", "Spam", "Trash", "Work"]);

    await mailbox.applyAll();
    expect(store.mailboxes.map(folder => folder.name)).toEqual(["Inbox", "Spam", "Trash", "Work", "Archive"]);
    expect(folderOf(store, "e5")).toEqual(["mb-trash"]);
  });

  it("refuses to take a message out of its only folder", async () => {
    const { id } = await alice();
    expect(failure(await binding(id).run(["getEmail", "e5"], ["removeFromFolder", "mb-receipts"])))
      .toMatch(/move it instead/);
  });

  it("keeps a folder connection inside its folder", async () => {
    const { store, id } = await alice();
    const folder = binding(id, ["Projects", "Receipts"]);
    expect(failure(await folder.run(["getEmail", "e5"], ["moveToFolder", "mb-inbox"]))).toMatch(/whole Fastmail mailbox/);
    expect(failure(await folder.run(["getEmail", "e5"], ["addToFolder", "mb-inbox"]))).toMatch(/whole Fastmail mailbox/);

    ok(await folder.run(["getEmail", "e5"], ["flag"]));
    ok(await folder.run(["getEmail", "e5"], ["archive"]));
    // Archived out of the bound folder, it can't be opened through it.
    expect(failure(await folder.run(["getEmail", "e5"]))).toMatch(/can't see/);
    await folder.applyAll();
    expect(folderOf(store, "e5")).toEqual(["mb-archive"]);
    expect(store.emails.find(email => email.id === "e5")!.keywords).toEqual(["$seen", "$flagged"]);
  });

  it("submits nothing for a change that changes nothing", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    ok(await mailbox.run(["getEmail", "e5"], ["markRead"]));
    ok(await mailbox.run(["getThread", "t5"], ["archive"]));
    expect(await mailbox.actions()).toEqual([]);
  });

  it("drops a rejected change from what reads show", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    ok(await mailbox.run(["getEmail", "e1"], ["flag"]));
    const [action] = await mailbox.actions();
    expect((ok(await mailbox.run(["getEmail", "e1"], ["getMetadata"])) as Info).isFlagged).toBe(true);
    ok(await mailbox.reject(action.id));
    expect((ok(await mailbox.run(["getEmail", "e1"], ["getMetadata"])) as Info).isFlagged).toBe(false);
  });

  it("refuses every change on a token Fastmail reports read only", async () => {
    const { fake, id } = await alice();
    fake.readOnly = true;
    // The session the connection opened is read afresh by a new binding's first read.
    const mailbox = binding(id);
    expect(failure(await mailbox.run(["getEmail", "e1"], ["markRead"]))).toMatch(/read only/);
    expect(await mailbox.actions()).toEqual([]);
  });

  it("lets every mailbox change auto-approve, trash and folder delete included", async () => {
    const { id } = await alice();
    const kinds = (await binding(id).autoApprovable()).map(kind => kind.tag).toSorted();
    expect(kinds).toEqual([
      "archive", "draftCreate", "draftDelete", "draftUpdate", "file", "flag", "folderCreate", "folderDelete",
      "folderRename", "markRead", "trash",
    ]);
  });

  it("passes upstream's branch harness", async () => {
    const { id } = await alice();
    ok(await binding(id).branchHarness());
  });
});
