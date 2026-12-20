// The read-only mailbox session, run through a facet as the overseer runs it, against a fake
// Fastmail mailbox: what each binding can see, how searches translate, what every read reports,
// and who may observe it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { faxMarks, imagePdf } from "@gadgets/google-gatekeeper/__tests__/pdf-fixture";
import { accountSubresourceId } from "../src/resources.js";
import {
  ALICE, BOB, FakeFastmail, MAIL, SUBMISSION, type FakeAccount, type FakeEmail,
} from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ALICE_ACCOUNT = accountSubresourceId(ALICE.accountId);

/** Alice's mail: a conversation in the Inbox, Junk, Trash, and one spanning a folder and the Inbox. */
const MAIL_FIXTURE: FakeEmail[] = [
  {
    id: "e1", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", subject: "Lunch",
    receivedAt: "2026-12-10T09:00:00Z", keywords: ["$seen"], text: "See you at noon",
  },
  {
    id: "e2", threadId: "t1", mailboxIds: ["mb-inbox"], from: "alice@fastmail.com", subject: "Re: Lunch",
    receivedAt: "2026-12-11T09:00:00Z", text: "Sounds good",
  },
  {
    id: "e3", threadId: "t3", mailboxIds: ["mb-junk"], from: "spam@example.com", subject: "You won",
    receivedAt: "2026-12-12T09:00:00Z",
  },
  {
    id: "e4", threadId: "t4", mailboxIds: ["mb-trash"], from: "shop@example.com", subject: "Old receipt",
    receivedAt: "2026-12-13T09:00:00Z",
  },
  {
    id: "e5", threadId: "t5", mailboxIds: ["mb-receipts"], from: "shop@example.com", subject: "Receipt #42",
    receivedAt: "2026-12-15T00:00:00Z", keywords: ["$seen", "$flagged"], html: "<p>Thanks</p>",
    headers: [{ name: "From", value: " shop@example.com" }, { name: "Subject", value: " Receipt #42" }],
    attachments: [
      { partId: "2", blobId: "b-pdf", name: "receipt.pdf", type: "application/pdf", size: 8, disposition: "attachment", content: "PDFBYTES" },
      { partId: "3", blobId: "b-big", name: "scan.tiff", type: "image/tiff", size: 11 * 1024 * 1024, disposition: "attachment" },
    ],
  },
  {
    id: "e6", threadId: "t5", mailboxIds: ["mb-inbox"], from: "shop@example.com", subject: "Re: Receipt #42",
    receivedAt: "2026-12-14T23:59:59Z", keywords: ["$flagged"],
  },
];

/** A fake Fastmail holding Alice's mail, and her connection to it. */
async function alice(owner: FakeAccount = ALICE) {
  const fake = new FakeFastmail().install();
  fake.store(ALICE).emails.push(...structuredClone(MAIL_FIXTURE));
  const token = fake.token(owner);
  return { fake, token, id: await connected(fake, owner, token) };
}

function ok<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(`Expected success, got: ${outcome.error}`);
  return outcome.ok;
}

function failure(outcome: Outcome<unknown>): string {
  if (!("error" in outcome)) throw new Error(`Expected a failure, got: ${JSON.stringify(outcome.ok)}`);
  return outcome.error;
}

/** A binding of the connection `userObjectId`: the whole mailbox, or the folder at `folderPath`. */
function binding(userObjectId: string, folderPath: string[] | null = null) {
  const props = { userObjectId, folderPath };
  const name = crypto.randomUUID();
  return {
    run: (...steps: Step[]) => hooks().run(name, props, steps),
    observations: () => hooks().observations(name),
    refuseObservations: (refuse: boolean) => hooks().refuseObservations(name, refuse),
    verify: (observers: Array<{ id: string; userObjectId: string }>, subresources: string[]) =>
      hooks().verifyObserverAccess(name, props, observers, subresources),
  };
}

type Entry = { info: { id: string; emailCount?: number; senders?: { address: string }[]; isUnread?: boolean } };

async function ids(outcome: Promise<Outcome<unknown>>): Promise<string[]> {
  return (ok(await outcome) as Entry[]).map(entry => entry.info.id);
}

describe("a whole-mailbox connection", () => {
  it("lists the Inbox newest first, and reports the account on every page", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    expect(await ids(mailbox.run(["listEmails"], ["next"]))).toEqual(["e6", "e2", "e1"]);
    const observations = await mailbox.observations();
    expect(observations).toHaveLength(1);
    expect(observations[0].subresources).toEqual([ALICE_ACCOUNT]);
  });

  it("searches every folder but Junk and Trash, unless one is named", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    expect(await ids(mailbox.run(["searchEmails", {}], ["next"]))).toEqual(["e5", "e6", "e2", "e1"]);
    expect(await ids(mailbox.run(["searchEmails", { folderId: "mb-junk" }], ["next"]))).toEqual(["e3"]);
    expect(await ids(mailbox.run(["searchEmails", { folderId: "mb-trash" }], ["next"]))).toEqual(["e4"]);
  });

  it("reads a date alone as midnight UTC, and applies every keyword test", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    // e6 arrived one second before midnight UTC on the 15th.
    expect(await ids(mailbox.run(["searchEmails", { after: "2026-12-15" }], ["next"]))).toEqual(["e5"]);
    expect(await ids(mailbox.run(["searchEmails", { before: "2026-12-15" }], ["next"])))
      .toEqual(["e6", "e2", "e1"]);
    // Flagged and read: only e5 has both keywords, so neither test may overwrite the other.
    expect(await ids(mailbox.run(["searchEmails", { isFlagged: true, isUnread: false }], ["next"])))
      .toEqual(["e5"]);
    expect(await ids(mailbox.run(["searchEmails", { isFlagged: true, isUnread: true }], ["next"])))
      .toEqual(["e6"]);
    expect(failure(await mailbox.run(["searchEmails", { after: "last week" }]))).toMatch(/after must be a date/);
  });

  it("summarizes each conversation from all its messages", async () => {
    const { id } = await alice();
    const threads = ok(await binding(id).run(["listThreads"], ["next"])) as Entry[];
    expect(threads.map(thread => thread.info)).toMatchObject([
      // Found through e6 in the Inbox; e5 is in a folder, which the whole mailbox sees too.
      { id: "t5", emailCount: 2, senders: [{ address: "shop@example.com" }], isUnread: true },
      {
        id: "t1", emailCount: 2, isUnread: true,
        senders: [{ address: "alice@fastmail.com" }, { address: "carol@example.com" }],
      },
    ]);
  });

  it("lists folders with their paths", async () => {
    const { id } = await alice();
    const folders = ok(await binding(id).run(["listFolders"])) as { path: string; role: string | null }[];
    expect(folders.map(folder => folder.path)).toEqual(["Inbox", "Projects", "Projects/Receipts", "Spam", "Trash"]);
  });

  it("reads a message's headers, body and attachments", async () => {
    const { id, fake } = await alice();
    const mailbox = binding(id);
    expect(ok(await mailbox.run(["getEmail", "e5"], ["getHeaders"])))
      .toEqual([{ name: "From", value: "shop@example.com" }, { name: "Subject", value: "Receipt #42" }]);
    // An HTML-only message has no plain text, though JMAP lists its HTML part as the text body.
    expect(ok(await mailbox.run(["getEmail", "e5"], ["getContent"]))).toEqual({ html: "<p>Thanks</p>" });
    expect(ok(await mailbox.run(["getEmail", "e1"], ["getContent"]))).toEqual({ text: "See you at noon" });
    expect(ok(await mailbox.run(["getEmail", "e5"], ["attachments"], [0], [".attachment"], ["getContent"])))
      .toEqual({ bytes: "PDFBYTES" });
    expect(failure(await mailbox.run(["getEmail", "e5"], ["attachments"], [1], [".attachment"], ["getContent"])))
      .toMatch(/10 MiB/);
    expect(fake.count("download")).toBe(1);
  });

  it("lists send-as addresses only with the submission scope, the mailbox's own first", async () => {
    const { id } = await alice();
    expect(ok(await binding(id).run(["listSendAsAddresses"])))
      .toEqual([{ address: ALICE.username, isPrimary: true }]);

    const sender = { ...ALICE, capabilities: ["urn:ietf:params:jmap:core", MAIL, SUBMISSION] };
    const { id: senderId, fake } = await alice(sender);
    fake.store(ALICE).identities.push(
      { email: "me@alias.example", name: "Alice" }, { email: ALICE.username }, { email: "*@alias.example" });
    expect(ok(await binding(senderId).run(["listSendAsAddresses"]))).toEqual([
      { address: ALICE.username, isPrimary: true },
      { address: "me@alias.example", displayName: "Alice", isPrimary: false },
    ]);
  });

  it("returns nothing the approval queue refused", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    await mailbox.refuseObservations(true);
    expect(failure(await mailbox.run(["getEmail", "e1"], ["getContent"]))).toMatch(/refused/);
    expect(failure(await mailbox.run(["listEmails"], ["next"]))).toMatch(/refused/);
  });

  it("asks for a reconnect once Fastmail refuses the token, and tells the Workshop once", async () => {
    const { id, fake, token } = await alice();
    fake.forget(token);
    const mailbox = binding(id);
    expect(failure(await mailbox.run(["getEmail", "e1"], ["getContent"]))).toMatch(/Reconnect Fastmail/);
    expect(failure(await mailbox.run(["listEmails"], ["next"]))).toMatch(/Reconnect/);
    expect(await hooks().expiredNotices(id)).toBe(1);
  });
});

describe("a folder connection", () => {
  const RECEIPTS = ["Projects", "Receipts"];

  it("sees only the folder's messages, whatever is asked", async () => {
    const { id } = await alice();
    const folder = binding(id, RECEIPTS);
    expect(await ids(folder.run(["listEmails"], ["next"]))).toEqual(["e5"]);
    expect(await ids(folder.run(["searchEmails", { from: "shop" }], ["next"]))).toEqual(["e5"]);
    expect(ok(await folder.run(["getEmail", "e5"], ["getMetadata"]))).toMatchObject({ folderIds: ["mb-receipts"] });
    expect(failure(await folder.run(["getEmail", "e6"]))).toMatch(/can't see/);
    // The conversation also holds e6, in the Inbox, which this connection can't see.
    expect(ok(await folder.run(["listThreads"], ["next"]))).toMatchObject([{ info: { id: "t5", emailCount: 1 } }]);
    expect(ok(await folder.run(["getThread", "t5"], ["emails"]))).toMatchObject([{ info: { id: "e5" } }]);
    expect(failure(await folder.run(["getThread", "t1"]))).toMatch(/can't see/);
    expect(failure(await folder.run(["listFolders"]))).toBeTruthy();
  });

  it("finds nothing in another folder, and still reports the account it asked", async () => {
    const { id, fake } = await alice();
    const folder = binding(id, RECEIPTS);
    const queries = fake.count("Email/query");
    expect(ok(await folder.run(["searchEmails", { folderId: "mb-inbox" }], ["next"]))).toBeNull();
    expect(fake.count("Email/query")).toBe(queries);
    expect((await folder.observations()).map(observation => observation.subresources)).toEqual([[ALICE_ACCOUNT]]);
  });

  it("stays on its folder when the folder is renamed", async () => {
    const { id, fake } = await alice();
    const folder = binding(id, RECEIPTS);
    expect(await ids(folder.run(["listEmails"], ["next"]))).toEqual(["e5"]);
    fake.store(ALICE).mailboxes.find(mailbox => mailbox.id === "mb-receipts")!.name = "Receipts 2026";
    expect(await ids(folder.run(["listEmails"], ["next"]))).toEqual(["e5"]);
    // A new binding by the old path finds no such folder.
    expect(failure(await binding(id, RECEIPTS).run(["listEmails"]))).toMatch(/no folder Projects\/Receipts/);
    // Fastmail's address bar writes each space as `_`.
    expect(await ids(binding(id, ["Projects", "Receipts_2026"]).run(["listEmails"], ["next"]))).toEqual(["e5"]);
  });

  it("matches the top-level Inbox by role, whatever the URL's case", async () => {
    const { id, fake } = await alice();
    fake.store(ALICE).mailboxes.push({ id: "mb-sub", name: "Later", parentId: "mb-inbox", role: null });
    fake.store(ALICE).emails.push({
      id: "e7", threadId: "t7", mailboxIds: ["mb-sub"], from: "dan@example.com", subject: "Later",
      receivedAt: "2026-12-16T09:00:00Z",
    });
    expect(await ids(binding(id, ["inbox", "Later"]).run(["listEmails"], ["next"]))).toEqual(["e7"]);
  });
});

/** A PDF object that tells the fake model what the PDF it is in converts to. */
function converts(markdown: string): string {
  const hex = [...markdown].map(char => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return `<< /FakeAiMarkdown <${hex}> >>`;
}

/** A one-page PDF that has text. */
const TEXT_PDF = imagePdf([faxMarks()], {
  objects: [converts("# file.pdf\n## Contents\n### Page 1\nCover sheet of the ledger\n")],
}).bytes;
/** A one-page scan, stored as fax, which has no text and is drawn by the renderer to be read. */
const FAX_SCAN = imagePdf([faxMarks()]).bytes;

/** The steps to `readPdf()` on e5's first attachment. */
const READ_PDF: Step[] = [["getEmail", "e5"], ["attachments"], [0], [".attachment"], ["readPdf"]];

/** Alice's mail, with e5's PDF attachment holding `bytes`. */
async function aliceWithPdf(bytes: Uint8Array) {
  const setup = await alice();
  const pdf = setup.fake.store(ALICE).emails.find(email => email.id === "e5")!.attachments![0]!;
  Object.assign(pdf, { content: bytes, size: bytes.byteLength });
  return setup;
}

describe("reading a PDF attachment", () => {
  it("returns a PDF's own text, and reports it as a read of the account", async () => {
    const { id } = await aliceWithPdf(TEXT_PDF);
    const mailbox = binding(id);
    const read = ok(await mailbox.run(...READ_PDF)) as { text: string; hasText: boolean; transcribed: boolean };
    expect(read).toMatchObject({ hasText: true, transcribed: false });
    expect(read.text).toContain("### Page 1\nCover sheet of the ledger");
    const last = (await mailbox.observations()).at(-1)!;
    expect(last).toMatchObject({ description: "Read the text of a PDF attachment.", subresources: [ALICE_ACCOUNT] });
  });

  it("transcribes a scan's drawn pages once the session is gone, authorizing the second read", async () => {
    const { id, fake } = await aliceWithPdf(FAX_SCAN);
    const mailbox = binding(id);
    const read = ok(await mailbox.run(...READ_PDF)) as { text: string; hasText: boolean; transcribed: boolean };
    expect(read).toMatchObject({ hasText: false, transcribed: true });
    expect(read.text).toContain("Harbour Ledger");
    // Once to convert, once to draw its pages.
    expect(fake.count("download")).toBe(2);
    expect((await mailbox.observations()).map(observation => observation.description)).toEqual(expect.arrayContaining([
      "Read the text of a PDF attachment.",
      "Read a PDF attachment whole, to draw its pages and transcribe them.",
    ]));
  });

  it("stops reading a scan once its message leaves the bound folder", async () => {
    const { id, fake } = await aliceWithPdf(FAX_SCAN);
    const folder = binding(id, ["Projects", "Receipts"]);
    const e5 = fake.store(ALICE).emails.find(email => email.id === "e5")!;
    // Moved to the Inbox as the first download is answered: after readPdf() saw it in the folder,
    // and before the text opens the file again to draw its pages.
    fake.onDownload = () => { e5.mailboxIds = ["mb-inbox"]; };
    // The text errors; a stream's error loses its message crossing RPC, so the proof it stopped
    // here is that the file was never opened again, nor that read authorized.
    failure(await folder.run(...READ_PDF));
    expect(fake.count("download")).toBe(1);
    expect((await folder.observations()).map(observation => observation.description))
      .not.toContain("Read a PDF attachment whole, to draw its pages and transcribe them.");
  });

  it("refuses a file that is not a PDF", async () => {
    const { id } = await alice();
    const mailbox = binding(id);
    expect(failure(await mailbox.run(["getEmail", "e5"], ["attachments"], [1], [".attachment"], ["readPdf"])))
      .toBe("This attachment is not a PDF.");
  });
});

describe("observers", () => {
  it("admits only an observer whose own mailbox is the reported account", async () => {
    const { id, fake } = await alice();
    const sameAccount = await connected(fake, ALICE);
    const bob = await connected(fake, BOB);
    const mailbox = binding(id);
    expect(ok(await mailbox.verify(
      [{ id: "alice-again", userObjectId: sameAccount }, { id: "bob", userObjectId: bob }], [ALICE_ACCOUNT],
    ))).toEqual({ allowedObserverIds: ["alice-again"] });
  });

  it("refuses an ID it never reports, and throws when an observer's account can't be read", async () => {
    const { id, fake } = await alice();
    const bob = await connected(fake, BOB);
    const mailbox = binding(id);
    expect(failure(await mailbox.verify([{ id: "bob", userObjectId: bob }], ["repo/1"])))
      .toMatch(/Not a Fastmail subresource/);
    fake.outage = 503;
    expect(failure(await mailbox.verify([{ id: "bob", userObjectId: bob }], [ALICE_ACCOUNT])))
      .toMatch(/503/);
  });
});
