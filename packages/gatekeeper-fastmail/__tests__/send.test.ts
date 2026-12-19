// Drafts and sending, run through a facet as the overseer runs it, against a fake Fastmail
// mailbox: what each send or draft submits, how reads show it while pending, and what applying it
// makes in Fastmail.

import { afterEach, describe, expect, it, vi } from "vitest";
import { ALICE, FakeFastmail, MAIL, SUBMISSION, type FakeEmail } from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

const MAIL_IN: FakeEmail[] = [
  {
    id: "e1", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", subject: "Lunch",
    to: ["alice@fastmail.com", "dave@example.com"], cc: ["erin@example.com", "alias@alice.dev"],
    replyTo: ["carol.lists@example.com"],
    messageId: "m1@example.com", references: ["m0@example.com"],
    receivedAt: "2026-12-10T09:00:00Z", text: "See you at noon",
    attachments: [{
      partId: "2", blobId: "Gmenu", name: "menu.pdf", type: "application/pdf", size: 9,
      disposition: "attachment", content: "menu text",
    }],
  },
  {
    id: "e5", threadId: "t5", mailboxIds: ["mb-receipts"], from: "shop@example.com", subject: "Receipt #42",
    messageId: "m5@example.com", receivedAt: "2026-12-15T00:00:00Z", keywords: ["$seen"], text: "Thanks",
  },
];

const SENDER = { ...ALICE, capabilities: ["urn:ietf:params:jmap:core", MAIL, SUBMISSION] };

async function alice(canSend = true) {
  const fake = new FakeFastmail().install();
  const store = fake.store(ALICE);
  store.mailboxes.push(
    { id: "mb-drafts", name: "Drafts", parentId: null, role: "drafts" },
    { id: "mb-sent", name: "Sent", parentId: null, role: "sent" },
  );
  store.identities.push(
    { email: "alice@fastmail.com", name: "Alice" },
    { email: "alias@alice.dev", bcc: [{ email: "archive@alice.dev" }] },
  );
  store.emails.push(...structuredClone(MAIL_IN));
  const id = await connected(fake, ALICE, fake.token(canSend ? SENDER : ALICE));
  return { fake, store, id };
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
  const applied = new Set<number>();
  return {
    run: async <T = unknown>(...steps: Step[]) => ok(await hooks().run(name, props, steps)) as T,
    fails: async (...steps: Step[]) => failure(await hooks().run(name, props, steps)),
    actions: () => hooks().actions(name),
    /** Applies every action not applied yet, as the Workshop does once they are approved. */
    apply: async () => {
      const ids = (await hooks().actions(name)).map(action => action.id).filter(id => !applied.has(id));
      const result = ok(await hooks().apply(name, props, ids));
      for (const id of result.applied) applied.add(id);
      return result;
    },
    autoApprovable: () => hooks().autoApprovable(name, props),
  };
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer;

type Info = { id: string; threadId: string; subject: string; to: { address: string }[]; cc: { address: string }[] };

describe("sending", () => {
  it("sends a new message once approved, readable by the ID it returned before and after", async () => {
    const { fake, store, id } = await alice();
    const mailbox = binding(id);
    const sentId = await mailbox.run<string>(["send", ["Bob <bob@example.com>"], "Plans", "Tuesday?", {
      bcc: ["zed@example.com"], attachments: [{ filename: "plan.txt", mimeType: "text/plain", content: bytes("the plan") }],
    }]);

    // Pending: nothing in Fastmail, but the message reads as sent.
    expect(store.emails.some(email => email.subject === "Plans")).toBe(false);
    expect(await mailbox.run(["getEmail", sentId], ["getContent"])).toEqual({ text: "Tuesday?" });
    expect(await mailbox.run(["getEmail", sentId], ["attachments"], [0], [".attachment"], ["getContent"]))
      .toEqual({ bytes: "the plan" });
    expect(await mailbox.fails(["getEmail", sentId], ["archive"])).toMatch(/hasn't been delivered/);
    const [action] = await mailbox.actions();
    expect(action.description.title).toBe("Send email: Plans");

    expect((await mailbox.apply()).failed).toBeUndefined();
    const sent = store.emails.find(email => email.subject === "Plans")!;
    expect(sent.mailboxIds).toEqual(["mb-sent"]);
    expect(sent.keywords).toEqual(["$seen"]);
    expect(sent.from).toBe("alice@fastmail.com");
    expect(sent.attachments!.map(part => [part.name, new TextDecoder().decode(part.content as Uint8Array)]))
      .toEqual([["plan.txt", "the plan"]]);
    expect(fake.submissions).toEqual([expect.objectContaining({
      identityId: "id0", emailId: sent.id,
      envelope: {
        mailFrom: { email: "alice@fastmail.com", parameters: null },
        rcptTo: [{ email: "bob@example.com", parameters: null }, { email: "zed@example.com", parameters: null }],
      },
    })]);
    // The same ID now opens Fastmail's message, which reports its own ID.
    expect((await mailbox.run<Info>(["getEmail", sentId], ["getMetadata"])).id).toBe(sent.id);
  });

  it("sends from an alias with its Bcc, and holds a send for later", async () => {
    const { fake, id } = await alice();
    const mailbox = binding(id);
    const later = new Date(Date.now() + 3 * 86_400_000);
    await mailbox.run(["send", ["bob@example.com"], "Later", "", { from: "alias@alice.dev", sendAt: later.toISOString() }]);
    expect(await mailbox.fails(["send", ["bob@example.com"], "x", "", { from: "nobody@else.com" }]))
      .toMatch(/can't send as nobody@else.com/);
    expect(await mailbox.fails(["send", ["bob@example.com"], "x", "", { sendAt: "2020-01-01T00:00:00Z" }]))
      .toMatch(/in the past/);
    await mailbox.apply();
    const [submission] = fake.submissions;
    expect(submission!.identityId).toBe("id1");
    expect(submission!.envelope.mailFrom).toEqual({
      email: "alias@alice.dev",
      parameters: { HOLDUNTIL: new Date(Math.floor(later.getTime() / 1000) * 1000).toISOString().replace(".000Z", "Z") },
    });
    expect(submission!.envelope.rcptTo.map(each => each.email)).toEqual(["bob@example.com", "archive@alice.dev"]);
  });

  it("replies to Reply-To in the conversation, and reply-all leaves out the mailbox's own addresses", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    const replyId = await mailbox.run<string>(["getEmail", "e1"], ["reply", "Noon works"]);
    const reply = await mailbox.run<Info>(["getEmail", replyId], ["getMetadata"]);
    expect(reply).toMatchObject({ subject: "Re: Lunch", threadId: "t1", to: [{ address: "carol.lists@example.com" }], cc: [] });
    // Pending, it already shows in its conversation.
    const thread = await mailbox.run<{ info: Info }[]>(["getThread", "t1"], ["emails"]);
    expect(thread.map(entry => entry.info.id)).toEqual(["e1", replyId]);

    const allId = await mailbox.run<string>(["getEmail", "e1"], ["replyAll", "All of us"]);
    const all = await mailbox.run<Info>(["getEmail", allId], ["getMetadata"]);
    expect(all.to.map(each => each.address)).toEqual(["carol.lists@example.com", "dave@example.com"]);
    expect(all.cc.map(each => each.address)).toEqual(["erin@example.com"]);

    await mailbox.apply();
    const made = store.emails.filter(email => email.subject === "Re: Lunch");
    expect(made.map(email => [email.threadId, email.inReplyTo, email.references])).toEqual([
      ["t1", ["m1@example.com"], ["m0@example.com", "m1@example.com"]],
      ["t1", ["m1@example.com"], ["m0@example.com", "m1@example.com"]],
    ]);
  });

  it("forwards the original's attachments with a note above it", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    await mailbox.run(["getEmail", "e1"], ["forward", ["frank@example.com"], "FYI"]);
    await mailbox.apply();
    const forward = store.emails.find(email => email.subject === "Fwd: Lunch")!;
    expect(forward.text).toMatch(/^FYI\n\n---------- Forwarded message ---------\nFrom: carol@example.com\n/);
    expect(forward.text).toMatch(/See you at noon$/);
    expect(forward.attachments!.map(part => part.blobId)).toEqual(["Gmenu"]);
  });

  it("refuses to send on a token without permission to send", async () => {
    const { id } = await alice(false);
    const mailbox = binding(id);
    expect(await mailbox.fails(["send", ["bob@example.com"], "Hi", "Hi"])).toMatch(/can't send mail/);
    expect(await mailbox.fails(["getEmail", "e1"], ["reply", "Hi"])).toMatch(/can't send mail/);
    expect(await mailbox.actions()).toEqual([]);
  });
});

describe("drafts", () => {
  it("keeps a draft's ID through every edit, and sends it from Drafts", async () => {
    const { fake, store, id } = await alice();
    const mailbox = binding(id);
    const info = await mailbox.run<{ id: string }>(["createDraft", {
      to: ["bob@example.com"], subject: "Draft", text: "v1",
      attachments: [{ filename: "a.txt", mimeType: "text/plain", content: bytes("aaa") }],
    }], ["getMetadata"]);
    const draftId = info.id;
    expect((await mailbox.run<{ info: { id: string } }[]>(["listDrafts"], ["next"])).map(entry => entry.info.id))
      .toEqual([draftId]);

    await mailbox.apply();
    const first = store.emails.find(email => email.subject === "Draft")!;
    expect(first.mailboxIds).toEqual(["mb-drafts"]);
    expect(first.keywords).toEqual(["$draft", "$seen"]);

    // Read from Fastmail now, by the same ID; an edit replaces its message.
    await mailbox.run(["getDraft", draftId], ["update", { text: "v2", cc: ["carol@example.com"] }]);
    expect(await mailbox.run(["getDraft", draftId],
      ["addAttachment", { filename: "b.txt", mimeType: "text/plain", content: bytes("bb") }], ["getMetadata"]))
      .toEqual({ name: "b.txt", type: "text/plain", size: 2, isInline: false });
    await mailbox.run(["getDraft", draftId], ["attachments"], [0], [".attachment"], ["remove"]);
    await mailbox.apply();
    const drafts = store.emails.filter(email => email.mailboxIds.includes("mb-drafts"));
    expect(drafts.map(email => [email.text, email.cc, email.attachments!.map(part => part.name)]))
      .toEqual([["v2", ["carol@example.com"], ["b.txt"]]]);
    expect(await mailbox.run(["getDraft", draftId], ["getContent"])).toEqual({ text: "v2" });

    const sentId = await mailbox.run<string>(["getDraft", draftId], ["send"]);
    expect(await mailbox.fails(["getDraft", draftId])).toMatch(/can't see that Fastmail draft/);
    await mailbox.apply();
    expect(store.emails.filter(email => email.mailboxIds.includes("mb-drafts"))).toEqual([]);
    const sent = store.emails.find(email => email.mailboxIds.includes("mb-sent"))!;
    expect([sent.text, sent.attachments!.map(part => part.name)]).toEqual(["v2", ["b.txt"]]);
    expect(fake.submissions.map(each => each.emailId)).toEqual([sent.id]);
    expect((await mailbox.run<Info>(["getEmail", sentId], ["getMetadata"])).id).toBe(sent.id);
  });

  it("locks a reply draft's subject and a forward's original", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    const reply = await mailbox.run<{ id: string }>(["getEmail", "e1"], ["createReplyDraft", "Sure"], ["getMetadata"]);
    expect(await mailbox.fails(["getDraft", reply.id], ["update", { subject: "Other" }])).toMatch(/subject can't change/);

    const forward = await mailbox.run<{ id: string }>(["getEmail", "e1"], ["createForwardDraft", ["frank@example.com"], "first"],
      ["getMetadata"]);
    expect(await mailbox.fails(["getDraft", forward.id], ["attachments"], [0], [".attachment"], ["remove"]))
      .toMatch(/can't be removed/);
    await mailbox.apply();
    // Its text is the note above the original, which stays.
    await mailbox.run(["getDraft", forward.id], ["update", { text: "second" }]);
    await mailbox.apply();
    const draft = store.emails.find(email => email.subject === "Fwd: Lunch")!;
    expect(draft.text).toMatch(/^second\n\n---------- Forwarded message/);
    expect(draft.attachments!.map(part => part.blobId)).toEqual(["Gmenu"]);
    expect(await mailbox.fails(["getDraft", forward.id], ["attachments"], [0], [".attachment"], ["remove"]))
      .toMatch(/can't be removed/);
  });

  it("shows a folder connection only the drafts it started", async () => {
    const { store, id } = await alice();
    store.emails.push({
      id: "d0", threadId: "td", mailboxIds: ["mb-drafts"], from: "alice@fastmail.com", subject: "Old draft",
      receivedAt: "2026-12-01T00:00:00Z", keywords: ["$draft"],
    });
    const folder = binding(id, ["Projects", "Receipts"]);
    const draft = await folder.run<{ id: string }>(["getEmail", "e5"], ["createReplyDraft", "Thanks"], ["getMetadata"]);
    const listed = async (b: ReturnType<typeof binding>) =>
      (await b.run<{ info: { id: string } }[]>(["listDrafts"], ["next"])).map(entry => entry.info.id);
    expect(await listed(folder)).toEqual([draft.id]);
    await folder.apply();
    expect(await listed(folder)).toEqual([draft.id]);
    expect(await folder.fails(["getDraft", "d0"])).toMatch(/can't see/);
    // A draft's ID is the binding's that started it: the whole mailbox sees every draft, by
    // Fastmail's ID.
    const made = store.emails.find(email => email.subject === "Re: Receipt #42")!;
    expect((await listed(binding(id))).toSorted()).toEqual(["d0", made.id].toSorted());
  });

  it("deletes a draft", async () => {
    const { store, id } = await alice();
    const mailbox = binding(id);
    const draft = await mailbox.run<{ id: string }>(["createDraft", { subject: "Gone" }], ["getMetadata"]);
    await mailbox.apply();
    await mailbox.run(["getDraft", draft.id], ["delete"]);
    expect(await mailbox.run(["listDrafts"], ["next"])).toEqual(null);
    await mailbox.apply();
    expect(store.emails.some(email => email.subject === "Gone")).toBe(false);
  });
});

describe("conversations", () => {
  it("lists the messages one person has seen", async () => {
    const { store, id } = await alice();
    store.emails.push({
      id: "e2", threadId: "t1", mailboxIds: ["mb-inbox"], from: "carol@example.com", to: ["alice@fastmail.com"],
      subject: "Re: Lunch", receivedAt: "2026-12-11T09:00:00Z",
    });
    const seen = await binding(id).run<{ info: Info }[]>(["getThread", "t1"], ["emailsVisibleTo", "Dave@Example.com"]);
    expect(seen.map(entry => entry.info.id)).toEqual(["e1"]);
  });
});

describe("approval", () => {
  it("never auto-approves a send", async () => {
    const { id } = await alice();
    const kinds = (await binding(id).autoApprovable()).map(kind => kind.tag);
    expect(kinds).toEqual(expect.arrayContaining(["draftCreate", "draftUpdate", "draftDelete"]));
    expect(kinds).not.toContain("send");
  });
});
