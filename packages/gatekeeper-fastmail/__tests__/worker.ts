// Test worker for the workerd suite. Re-exports the production entrypoints and adds what stands in
// for the Workshop: `TestCallback`, the connect callback, and `TestHooks`, which hands an account
// that callback as `connectAccount()` does (a `ctx.exports` entrypoint can only be minted in-worker).

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { ConnectHandoff, GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import type { AccountProps, FastmailAccount } from "../src/account.js";

export { default } from "../src/index.js";
// Named, not `export *`: the pool discovers `ctx.exports` by statically analyzing this entry file
// alone, so every entrypoint and Durable Object class has to be listed by name here.
export {
  FastmailAccount,
  FastmailMailboxGatekeeper,
  FastmailUser,
  FastmailVerifier,
  GatekeeperVendor,
} from "../src/index.js";

/** How many first connects each account has completed with the Workshop. */
const completions = new Map<string, number>();

/** The Workshop's connect callback. A reconnect's handoff carries its stage id as the ticket. */
export class TestCallback extends WorkerEntrypoint<Cloudflare.Env, AccountProps> {
  async credentialsExpired(): Promise<void> {}

  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: `stage:${stageId}` };
  }

  async complete(): Promise<ConnectHandoff> {
    const id = this.ctx.props.userObjectId;
    completions.set(id, (completions.get(id) ?? 0) + 1);
    return { targetOrigin: "http://localhost:8787", ticket: "connected" };
  }
}

type TestExports = {
  TestCallback(options: { props: AccountProps }): Fetcher<GatekeeperConnectCallback>;
  FastmailAccount: DurableObjectNamespace<FastmailAccount>;
};

/** A call's result as plain data: an expected rejection crossing RPC also reports as unhandled. */
export type Outcome<T> = { ok: T } | { error: string };

async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export class TestHooks extends DurableObject<Cloudflare.Env> {
  #account(userObjectId: string) {
    const { FastmailAccount } = this.ctx.exports as unknown as TestExports;
    return FastmailAccount.get(FastmailAccount.idFromString(userObjectId));
  }

  /** Arms a first connect of `userObjectId`, as `GatekeeperVendor.connectAccount()` does. */
  async installCallback(userObjectId: string, linkNonce: string): Promise<void> {
    const exports = this.ctx.exports as unknown as TestExports;
    const callback = exports.TestCallback({ props: { userObjectId } });
    await this.#account(userObjectId).setCallback(callback, linkNonce);
  }

  async primaryMailAccountId(userObjectId: string): Promise<Outcome<string>> {
    return await outcome(() => this.#account(userObjectId).getPrimaryMailAccountId());
  }

  async commitReconnect(userObjectId: string, stageId: string): Promise<Outcome<void>> {
    return await outcome(() => this.#account(userObjectId).commitReconnect(stageId));
  }

  completions(userObjectId: string): number {
    return completions.get(userObjectId) ?? 0;
  }
}
