// Helpers the workerd suites share: the hooks, accounts, and the connect pages driven as a browser
// would.

import { SELF, env } from "cloudflare:test";
import { expect } from "vitest";
import { CONNECT_FORM_NONCE_FIELD } from "@gadgets/gatekeeper-kit/connect-pages";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import type { FakeAccount, FakeFastmail } from "./fake-fastmail";

const BASE = "http://localhost:8787/gatekeeper/fastmail";

export function hooks() {
  return env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("hooks"));
}

export function account(id: string) {
  return env.FASTMAIL_ACCOUNT.get(env.FASTMAIL_ACCOUNT.idFromString(id));
}

/** A connect link for a new account, as `connectAccount()` mints it. */
export async function firstConnectLink(): Promise<{ id: string; link: string }> {
  const id = env.FASTMAIL_ACCOUNT.newUniqueId().toString();
  const linkNonce = generateNonce();
  await hooks().installCallback(id, linkNonce);
  return { id, link: `${BASE}/${id}/${linkNonce}` };
}

/** A reconnect link for `id`, as `FastmailUser.reconnect()` mints it. */
export async function reconnectLink(id: string): Promise<string> {
  const linkNonce = generateNonce();
  await account(id).prepareReconnect(linkNonce);
  return `${BASE}/${id}/${linkNonce}`;
}

/** Opens a connect link, returning the page and the nonce its form carries. */
export async function open(link: string): Promise<{ status: number; html: string; formNonce?: string }> {
  const response = await SELF.fetch(link);
  const html = await response.text();
  const formNonce = new RegExp(`name="${CONNECT_FORM_NONCE_FIELD}" value="([0-9a-f]+)"`).exec(html)?.[1];
  return { status: response.status, html, formNonce };
}

/** Posts the form as the browser would, from the deployment's own origin. */
export async function submit(id: string, formNonce: string, token: string, origin = "http://localhost:8787") {
  const response = await SELF.fetch(`${BASE}/${id}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: new URLSearchParams({ [CONNECT_FORM_NONCE_FIELD]: formNonce, token }),
  });
  return { status: response.status, html: await response.text() };
}

/** Connects a new account to `who` and returns its id. */
export async function connected(fake: FakeFastmail, who: FakeAccount, token = fake.token(who)): Promise<string> {
  const { id, link } = await firstConnectLink();
  const { formNonce } = await open(link);
  expect((await submit(id, formNonce!, token)).status).toBe(200);
  return id;
}

