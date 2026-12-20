// New-mail hooks, end to end inside the Worker: a facet reached as the overseer reaches it binds
// the hook, TestHooks enables it and answers each firing, the connection's driver finds new mail by
// polling or by Fastmail's pushes, and the facet decides what each hook receives.

import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountSubresourceId } from "../src/resources.js";
import { decryptPush, fromBase64url, type PushKeys } from "../src/webpush.js";
import { ALICE, FakeFastmail, type FakeEmail } from "./fake-fastmail";
import { account, connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

const ALICE_ACCOUNT = accountSubresourceId(ALICE.accountId);
const BASE = "http://localhost:8787/gatekeeper/fastmail";

afterEach(() => {
  vi.unstubAllGlobals();
});

function ok<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(`Expected success, got: ${outcome.error}`);
  return outcome.ok;
}

/** A message, in the conversation of its own name unless `threadId` says otherwise. */
function mail(id: string, mailboxIds: string[], extra: Partial<FakeEmail> = {}): FakeEmail {
  return {
    id, threadId: `t-${id}`, mailboxIds, from: "carol@example.com", subject: `About ${id}`,
    receivedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), text: `Text of ${id}`, ...extra,
  };
}

/** Alice's mailbox, with Drafts, Sent and an Archive, one conversation in the Inbox and one archived. */
async function alice() {
  const fake = new FakeFastmail().install();
  const store = fake.store(ALICE);
  store.mailboxes.push(
    { id: "mb-drafts", name: "Drafts", parentId: null, role: "drafts" },
    { id: "mb-sent", name: "Sent", parentId: null, role: "sent" },
    { id: "mb-archive", name: "Archive", parentId: null, role: "archive" },
  );
  store.emails.push(
    mail("e1", ["mb-inbox"], { threadId: "t1", subject: "Lunch" }),
    mail("old", ["mb-archive"]),
  );
  return { fake, store, id: await connected(fake, ALICE) };
}

function binding(userObjectId: string, folderPath: string[] | null = null, search?: string) {
  const props = { userObjectId, folderPath, ...search === undefined ? {} : { search } };
  const name = crypto.randomUUID();
  return {
    name,
    run: async (...steps: Step[]) => ok(await hooks().run(name, props, steps)),
    runOn: async (branch: string, ...steps: Step[]) => ok(await hooks().run(name, props, steps, { branch })),
    subscribe: async (...steps: Step[]) => ok(await hooks().run(name, props, [...steps, ["subscribeNewEmails"]])),
    enable: async (index = 0) => ok(await hooks().enableHook(name, index)),
    disable: async (index = 0) => ok(await hooks().disableHook(name, index)),
    bound: () => hooks().boundHooks(name),
    received: async () => (await hooks().readHook(name)).received.map(info => info.id),
    firings: async () => (await hooks().readHook(name)).firings,
    behave: (behavior: Parameters<ReturnType<typeof hooks>["setHookBehavior"]>[1]) => hooks().setHookBehavior(name, behavior),
    observations: () => hooks().observations(name),
    actions: () => hooks().actions(name),
  };
}

function driver(userObjectId: string) {
  return env.FASTMAIL_HOOK_DRIVER.get(env.FASTMAIL_HOOK_DRIVER.idFromName(userObjectId));
}

function driverStorage(userObjectId: string): Promise<Record<string, unknown>> {
  return runInDurableObject(driver(userObjectId), (_instance: unknown, state: DurableObjectState) =>
    Object.fromEntries(state.storage.kv.list()));
}

/** Runs the driver's alarm with its poll due, as a minute passing does. */
async function tick(userObjectId: string): Promise<void> {
  await runInDurableObject(driver(userObjectId), async (_instance: unknown, state: DurableObjectState) => {
    if (state.storage.kv.get("pollAt") !== undefined) state.storage.kv.put("pollAt", 0);
    await state.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(driver(userObjectId));
}

/** Sets how this connection's driver learns of new mail, as the deployment's setting does. */
async function deliveryMode(userObjectId: string, mode: "poll" | "push"): Promise<void> {
  await runInDurableObject(driver(userObjectId), (instance: unknown) => {
    const object = instance as { env: Cloudflare.Env };
    object.env = { ...object.env, FASTMAIL_HOOK_DELIVERY: mode };
  });
}

describe("polling", () => {
  it("delivers mail arriving in the Inbox once, from when the hook is enabled, and nothing else", async () => {
    const { fake, store, id } = await alice();
    const inbox = binding(id);
    await inbox.subscribe();
    expect(await inbox.bound()).toEqual([{
      title: "Watch for new Fastmail messages",
      description: "Call this hook with each new message arriving in the Fastmail Inbox, letting it read " +
        "that message and reply to or change it.",
    }]);
    fake.arrive(ALICE, mail("before", ["mb-inbox"]));
    await inbox.enable();

    fake.arrive(ALICE, mail("n1", ["mb-inbox"], { from: "bob@example.com", subject: "Hello" }));
    fake.arrive(ALICE, mail("junk", ["mb-junk"]));
    fake.arrive(ALICE, mail("filed", ["mb-projects"]));
    fake.arrive(ALICE, mail("draft", ["mb-inbox"], { keywords: ["$draft"] }));
    fake.arrive(ALICE, mail("sent", ["mb-inbox", "mb-sent"]));
    // Moved into the Inbox after it arrived elsewhere: not new mail.
    store.emails.find(email => email.id === "old")!.mailboxIds = ["mb-inbox"];
    await tick(id);

    expect(await inbox.received()).toEqual(["n1"]);
    // Only the one message started a firing: the driver's filter spares the workspace the rest.
    expect(await inbox.firings()).toBe(1);
    expect((await inbox.observations()).at(-1)).toEqual({
      title: "Read a new Fastmail message",
      description: "Read the details of a new message this hook watches for.",
      subresources: [ALICE_ACCOUNT],
    });

    // Polling again finds nothing new, and the message isn't delivered twice.
    await tick(id);
    expect(await inbox.received()).toEqual(["n1"]);

    await inbox.disable();
    fake.arrive(ALICE, mail("after", ["mb-inbox"]));
    await tick(id);
    expect(await inbox.received()).toEqual(["n1"]);
    expect(Object.keys(await driverStorage(id)).filter(key => /^(reg|caps):|^cursor$/.test(key))).toEqual([]);
  });

  it("files what the hook changes on its firing's branch", async () => {
    const { fake, id } = await alice();
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();
    await inbox.behave({ flag: true, branch: { branch: "chat-a" } });
    fake.arrive(ALICE, mail("n1", ["mb-inbox"]));
    await tick(id);

    expect(await inbox.received()).toEqual(["n1"]);
    expect(await inbox.actions()).toHaveLength(1);
    const flagged = async (branch: string) =>
      (await inbox.runOn(branch, ["getEmail", "n1"], ["getMetadata"]) as { isFlagged: boolean }).isFlagged;
    expect(await flagged("chat-a")).toBe(true);
    expect(await flagged("chat-b")).toBe(false);
  });

  it("delivers a folder connection's new mail in its folder, and a conversation hook's in its conversation", async () => {
    const { fake, id } = await alice();
    const receipts = binding(id, ["Projects", "Receipts"]);
    await receipts.subscribe();
    const lunch = binding(id);
    await lunch.subscribe(["getThread", "t1"]);
    expect((await lunch.bound())[0]!.description).toContain("arriving in one Fastmail conversation,");
    await receipts.enable();
    await lunch.enable();

    fake.arrive(ALICE, mail("r1", ["mb-receipts"]));
    fake.arrive(ALICE, mail("i1", ["mb-inbox"]));
    // A reply in the conversation, wherever it arrives, but not one in another conversation.
    fake.arrive(ALICE, mail("t1-reply", ["mb-archive"], { threadId: "t1" }));
    fake.arrive(ALICE, mail("elsewhere", ["mb-archive"]));
    await tick(id);

    expect(await receipts.received()).toEqual(["r1"]);
    expect(await lunch.received()).toEqual(["t1-reply"]);
  });

  it("delivers nothing the session sees elsewhere now, or that its queue refuses to show", async () => {
    const { fake, id } = await alice();
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();

    // Trashed by a change still pending, which every chat sees once staged.
    fake.arrive(ALICE, mail("trashed", ["mb-inbox"]));
    await inbox.run(["getEmail", "trashed"], ["trash"]);
    await tick(id);
    expect(await inbox.received()).toEqual([]);

    await hooks().refuseObservations(inbox.name, true);
    fake.arrive(ALICE, mail("refused", ["mb-inbox"]));
    await tick(id);
    expect(await inbox.received()).toEqual([]);
    expect(await inbox.firings()).toBe(2);
  });

  it("watches from now when Fastmail can no longer list changes since the last poll", async () => {
    const { fake, store, id } = await alice();
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();
    fake.arrive(ALICE, mail("lost", ["mb-inbox"]));
    store.oldestState = store.state;
    await tick(id);
    await tick(id);
    fake.arrive(ALICE, mail("found", ["mb-inbox"]));
    await tick(id);
    expect(await inbox.received()).toEqual(["found"]);
  });
});

describe("a search connection's hook", () => {
  /** Makes every recheck the driver holds due, and runs its alarm, as minutes passing do. */
  async function recheckNow(userObjectId: string): Promise<void> {
    await runInDurableObject(driver(userObjectId), async (_instance: unknown, state: DurableObjectState) => {
      for (const [key, value] of state.storage.kv.list<{ due: number }>({ prefix: "recheck:" })) {
        state.storage.kv.put(key, { ...value, due: 0 });
      }
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(driver(userObjectId));
  }

  it("delivers new mail its search finds in any folder, asking again while Fastmail's index lacks it", async () => {
    const { fake, id } = await alice();
    const fromBob = binding(id, null, "from:bob");
    await fromBob.subscribe();
    expect((await fromBob.bound())[0]!.description).toBe(
      "Call this hook with each new message arriving that the Fastmail search \"from:bob\" finds, letting it read " +
      "that message and reply to or change it.");
    await fromBob.enable();

    fake.arrive(ALICE, mail("filed", ["mb-projects"], { from: "bob@example.com" }));
    fake.arrive(ALICE, mail("carol", ["mb-inbox"]));
    fake.arrive(ALICE, mail("spam", ["mb-junk"], { from: "bob@example.com" }));
    fake.arrive(ALICE, mail("late", ["mb-inbox"], { from: "bob@example.com" }));
    fake.unindexed.add("late");
    await tick(id);
    expect(await fromBob.received()).toEqual(["filed"]);
    expect(Object.keys(await driverStorage(id)).filter(key => key.startsWith("recheck:"))).toHaveLength(1);

    // Still not indexed: asked again later, not dropped yet.
    await recheckNow(id);
    expect(await fromBob.received()).toEqual(["filed"]);
    fake.unindexed.delete("late");
    await recheckNow(id);
    expect(await fromBob.received()).toEqual(["filed", "late"]);
    // Only the matches started firings.
    expect(await fromBob.firings()).toBe(2);
    expect(Object.keys(await driverStorage(id)).filter(key => key.startsWith("recheck:"))).toEqual([]);
  });

  it("gives up on a message Fastmail's index never gets, after three more tries", async () => {
    const { fake, id } = await alice();
    const fromBob = binding(id, null, "from:bob");
    await fromBob.subscribe();
    await fromBob.enable();
    fake.arrive(ALICE, mail("never", ["mb-inbox"], { from: "bob@example.com" }));
    fake.unindexed.add("never");
    await tick(id);
    const rechecks = async () => Object.keys(await driverStorage(id)).filter(key => key.startsWith("recheck:"));
    for (let i = 0; i < 2; i++) {
      await recheckNow(id);
      expect(await rechecks()).toHaveLength(1);
    }
    await recheckNow(id);
    expect(await rechecks()).toEqual([]);
    expect(await fromBob.firings()).toBe(0);
  });
});

describe("push", () => {
  it("subscribes, verifies, polls when pushed and hourly, and unsubscribes with the last hook", async () => {
    const { fake, store, id } = await alice();
    await deliveryMode(id, "push");
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();
    await tick(id);

    const [subscription] = store.pushSubscriptions;
    expect(subscription).toMatchObject({ types: ["Email"], verified: false });
    expect(subscription!.url).toMatch(new RegExp(`^${BASE}/push/${id}/[0-9a-f]{32}$`));
    expect(await fake.sendPushes()).toEqual([201]);
    expect(store.pushSubscriptions[0]!.verified).toBe(true);

    fake.arrive(ALICE, mail("n1", ["mb-inbox"]));
    expect(await fake.sendPushes()).toEqual([201]);
    await vi.waitFor(async () => expect(await inbox.received()).toEqual(["n1"]));
    const { pollAt } = await driverStorage(id) as { pollAt: number };
    expect(pollAt).toBeGreaterThan(Date.now() + 30 * 60_000);

    // A push to another slot is refused, and one these keys didn't encrypt is ignored.
    const other = await SELF.fetch(`${BASE}/push/${id}/${"0".repeat(32)}`, { method: "POST", body: "x" });
    expect(other.status).toBe(404);
    const forged = await SELF.fetch(subscription!.url, { method: "POST", body: crypto.getRandomValues(new Uint8Array(200)) });
    expect(forged.status).toBe(201);

    await inbox.disable();
    await runDurableObjectAlarm(driver(id));
    await vi.waitFor(() => expect(store.pushSubscriptions).toEqual([]));
  });

  it("keeps polling every minute while Fastmail can't reach the push path", async () => {
    const { fake, store, id } = await alice();
    await deliveryMode(id, "push");
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();
    await tick(id);
    fake.pushes.length = 0;

    fake.arrive(ALICE, mail("n1", ["mb-inbox"]));
    await tick(id);
    expect(await inbox.received()).toEqual(["n1"]);
    expect(store.pushSubscriptions[0]!.verified).toBe(false);
    const { pollAt } = await driverStorage(id) as { pollAt: number };
    expect(pollAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("drops a disconnected connection's hooks and its push subscription", async () => {
    const { fake, store, id } = await alice();
    await deliveryMode(id, "push");
    const inbox = binding(id);
    await inbox.subscribe();
    await inbox.enable();
    await tick(id);
    await fake.sendPushes();

    await account(id).revoke();
    expect(store.pushSubscriptions).toEqual([]);
    expect(await driverStorage(id)).toEqual({});
  });
});

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("Web Push decryption", () => {
  // RFC 8291 Appendix A.
  const receiverPublic = fromBase64url("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
  const keys: PushKeys = {
    privateKey: {
      kty: "EC", crv: "P-256", d: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
      x: encode(receiverPublic.subarray(1, 33)), y: encode(receiverPublic.subarray(33)),
    },
    p256dh: encode(receiverPublic),
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  };
  const message = fromBase64url("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");

  it("decrypts the RFC's example, and refuses it altered", async () => {
    expect(new TextDecoder().decode(await decryptPush(keys, message))).toBe("When I grow up, I want to be a watermelon");
    const altered = message.slice();
    altered[altered.length - 1]! ^= 1;
    await expect(decryptPush(keys, altered)).rejects.toThrow();
  });
});
