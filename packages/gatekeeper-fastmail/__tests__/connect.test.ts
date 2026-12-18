// Connecting a Fastmail account with a pasted API token, driven through the connect pages as a
// browser would, with Fastmail faked at `fetch`.

import { runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALICE, BOB, FakeFastmail } from "./fake-fastmail";
import { account, connected, firstConnectLink, hooks, open, reconnectLink, submit } from "./harness";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a first connect", () => {
  it("stores a token Fastmail accepts and hands the account to the Workshop once", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const form = await open(link);
    expect(form.status).toBe(200);
    expect(form.formNonce).toBeDefined();

    const token = fake.token(ALICE);
    // Pasted tokens often carry the whitespace around them.
    const done = await submit(id, form.formNonce!, `  ${token}\n`);
    expect(done.status).toBe(200);
    expect(done.html).toContain("connected");
    expect(done.html).not.toContain(token);
    expect(await hooks().completions(id)).toBe(1);
    expect(await account(id).getIdentity()).toEqual({ username: ALICE.username, accountId: ALICE.accountId });

    // Neither the link nor the form can be used again.
    expect((await open(link)).status).toBe(400);
    expect((await submit(id, form.formNonce!, fake.token(BOB))).status).toBe(400);
    expect(await hooks().completions(id)).toBe(1);
    expect(await account(id).getIdentity()).toMatchObject({ accountId: ALICE.accountId });
  });

  it("shows the form again for a refused token, spending nothing, and never echoes the token", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const { formNonce } = await open(link);

    const refused = await submit(id, formNonce!, "fmu1-not-a-token");
    expect(refused.status).toBe(400);
    expect(refused.html).toMatch(/didn(?:'|&#39;|&#x27;)t accept that token/);
    expect(refused.html).toContain(formNonce);
    expect(refused.html).not.toContain("fmu1-not-a-token");
    expect(await account(id).getIdentity()).toBeNull();

    expect((await submit(id, formNonce!, fake.token(ALICE))).status).toBe(200);
    expect(await account(id).getIdentity()).toMatchObject({ accountId: ALICE.accountId });
  });

  it("refuses a token that can't read mail", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const { formNonce } = await open(link);
    const contactsOnly = fake.token({ ...ALICE, capabilities: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:contacts"] });

    const refused = await submit(id, formNonce!, contactsOnly);
    expect(refused.status).toBe(400);
    expect(refused.html).toContain("Email scope");
    expect(await account(id).getIdentity()).toBeNull();
  });

  it("keeps the attempt open when Fastmail can't be reached", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const { formNonce } = await open(link);

    fake.outage = 503;
    expect((await submit(id, formNonce!, fake.token(ALICE))).status).toBe(502);
    fake.outage = undefined;
    expect((await submit(id, formNonce!, fake.token(ALICE))).status).toBe(200);
  });

  it("refuses a post from another origin", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const { formNonce } = await open(link);
    expect((await submit(id, formNonce!, fake.token(ALICE), "https://evil.example")).status).toBe(403);
    expect(fake.calls).toEqual([]);
  });

  it("forgets an account whose connect never finished", async () => {
    new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    await open(link);
    expect(await runDurableObjectAlarm(account(id))).toBe(true);
    expect((await open(link)).status).toBe(400);
  });
});

describe("a reconnect", () => {
  it("stages a new token for the same account until the Workshop commits it", async () => {
    const fake = new FakeFastmail().install();
    const { id, link } = await firstConnectLink();
    const first = await open(link);
    const oldToken = fake.token(ALICE);
    await submit(id, first.formNonce!, oldToken);
    const { formNonce } = await open(await reconnectLink(id));

    const done = await submit(id, formNonce!, fake.token(ALICE));
    expect(done.status).toBe(200);
    const stageId = /stage:([0-9a-zA-Z_-]+)/.exec(done.html)?.[1];
    expect(stageId).toBeDefined();
    expect(await hooks().completions(id)).toBe(1);

    // The user deleted the old token in Fastmail: until the commit the connection still uses it.
    fake.forget(oldToken);
    expect(await hooks().primaryMailAccountId(id)).toMatchObject({ error: expect.stringMatching(/refused/) });
    expect(await hooks().commitReconnect(id, stageId!)).toEqual({ ok: undefined });
    expect(await hooks().primaryMailAccountId(id)).toEqual({ ok: ALICE.accountId });
    expect(await hooks().commitReconnect(id, stageId!))
      .toMatchObject({ error: expect.stringMatching(/No Fastmail reconnect/) });
  });

  it("refuses a token for a different Fastmail account, keeping the connection", async () => {
    const fake = new FakeFastmail().install();
    const id = await connected(fake, ALICE);
    const { formNonce } = await open(await reconnectLink(id));

    const refused = await submit(id, formNonce!, fake.token(BOB));
    expect(refused.status).toBe(400);
    expect(refused.html).toContain(BOB.username);
    expect(await account(id).getIdentity()).toMatchObject({ accountId: ALICE.accountId });

    expect((await submit(id, formNonce!, fake.token(ALICE))).status).toBe(200);
  });
});

describe("the verifier oracle", () => {
  it("answers with the account's primary mail account, read live", async () => {
    const fake = new FakeFastmail().install();
    const id = await connected(fake, ALICE);
    const before = fake.count("session");
    expect(await hooks().primaryMailAccountId(id)).toEqual({ ok: ALICE.accountId });
    expect(fake.count("session")).toBe(before + 1);
  });

  it("throws, never answers, when Fastmail can't say", async () => {
    const fake = new FakeFastmail().install();
    const id = await connected(fake, ALICE);
    fake.outage = 500;
    expect(await hooks().primaryMailAccountId(id)).toMatchObject({ error: expect.stringMatching(/answered 500/) });
  });

  it("throws once the account is disconnected", async () => {
    const fake = new FakeFastmail().install();
    const id = await connected(fake, ALICE);
    await account(id).revoke();
    expect(await hooks().primaryMailAccountId(id)).toMatchObject({ error: expect.stringMatching(/not connected/) });
    expect(await account(id).getIdentity()).toBeNull();
  });
});
