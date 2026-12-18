// Connecting a Fastmail account with a pasted API token, driven through the connect pages as a
// browser would. Fastmail is faked at `fetch`: its JMAP session answers for the tokens the test
// registers and refuses every other one, as Fastmail does with 401.

import { SELF, env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONNECT_FORM_NONCE_FIELD } from "@gadgets/gatekeeper-kit/connect-pages";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";

const BASE = "http://localhost:8787/gatekeeper/fastmail";
const MAIL = "urn:ietf:params:jmap:mail";

type FakeAccount = { username: string; accountId: string; capabilities?: string[] };

const ALICE: FakeAccount = { username: "alice@fastmail.com", accountId: "u1alice" };
const BOB: FakeAccount = { username: "bob@fastmail.com", accountId: "u2bob" };

class FakeFastmail {
  readonly #tokens = new Map<string, FakeAccount>();
  /** While set, the session endpoint fails with this status whatever the token. */
  outage?: number;
  sessionReads = 0;

  install(): this {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url !== "https://api.fastmail.com/jmap/session") {
        throw new Error(`Unexpected request to ${request.url}`);
      }
      this.sessionReads++;
      if (this.outage !== undefined) return new Response("down", { status: this.outage });
      const owner = this.#tokens.get(request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "");
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      const capabilities = owner.capabilities ?? ["urn:ietf:params:jmap:core", MAIL];
      return Response.json({
        username: owner.username,
        capabilities: Object.fromEntries(capabilities.map(name => [name, {}])),
        accounts: { [owner.accountId]: { name: owner.username, isReadOnly: false } },
        primaryAccounts: capabilities.includes(MAIL) ? { [MAIL]: owner.accountId } : {},
      });
    });
    return this;
  }

  /** Fastmail stops accepting `token`, as when the user deletes it. */
  forget(token: string): void {
    this.#tokens.delete(token);
  }

  /** A token Fastmail accepts for `owner`. */
  token(owner: FakeAccount): string {
    const token = `fmu1-${owner.accountId}-${crypto.randomUUID()}`;
    this.#tokens.set(token, owner);
    return token;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function hooks() {
  return env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("hooks"));
}

function account(id: string) {
  return env.FASTMAIL_ACCOUNT.get(env.FASTMAIL_ACCOUNT.idFromString(id));
}

/** A connect link for a new account, as `connectAccount()` mints it. */
async function firstConnectLink(): Promise<{ id: string; link: string }> {
  const id = env.FASTMAIL_ACCOUNT.newUniqueId().toString();
  const linkNonce = generateNonce();
  await hooks().installCallback(id, linkNonce);
  return { id, link: `${BASE}/${id}/${linkNonce}` };
}

/** A reconnect link for `id`, as `FastmailUser.reconnect()` mints it. */
async function reconnectLink(id: string): Promise<string> {
  const linkNonce = generateNonce();
  await account(id).prepareReconnect(linkNonce);
  return `${BASE}/${id}/${linkNonce}`;
}

/** Opens a connect link, returning the page and the nonce its form carries. */
async function open(link: string): Promise<{ status: number; html: string; formNonce?: string }> {
  const response = await SELF.fetch(link);
  const html = await response.text();
  const formNonce = new RegExp(`name="${CONNECT_FORM_NONCE_FIELD}" value="([0-9a-f]+)"`).exec(html)?.[1];
  return { status: response.status, html, formNonce };
}

/** Posts the form as the browser would, from the deployment's own origin. */
async function submit(id: string, formNonce: string, token: string, origin = "http://localhost:8787") {
  const response = await SELF.fetch(`${BASE}/${id}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams({ [CONNECT_FORM_NONCE_FIELD]: formNonce, token }),
  });
  return { status: response.status, html: await response.text() };
}

/** Connects a new account to `who` and returns its id. */
async function connected(fake: FakeFastmail, who: FakeAccount): Promise<string> {
  const { id, link } = await firstConnectLink();
  const { formNonce } = await open(link);
  expect((await submit(id, formNonce!, fake.token(who))).status).toBe(200);
  return id;
}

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
    expect(fake.sessionReads).toBe(0);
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
    const before = fake.sessionReads;
    expect(await hooks().primaryMailAccountId(id)).toEqual({ ok: ALICE.accountId });
    expect(fake.sessionReads).toBe(before + 1);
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
