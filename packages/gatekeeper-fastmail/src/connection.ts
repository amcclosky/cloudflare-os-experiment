// Reading Fastmail with a connection's token: what a session and the configurator share.

import { CredentialSource, type AccountCredentialStub } from "@gadgets/gatekeeper-kit/credentials";
import { RECONNECT_MESSAGE, type StoredToken } from "./account.js";
import {
  JmapTokenRefusedError, jmapRequest, readJmapMailbox, type JmapCall, type JmapEndpoint, type JmapMailbox,
} from "./jmap.js";

/**
 * A connection's token, read through the kit's `CredentialSource`, so a token Fastmail refuses is
 * reported once and every later read asks for a reconnect. Not an `RpcTarget`: it never crosses
 * to a caller.
 */
export class JmapConnection {
  readonly #source: CredentialSource<StoredToken>;
  // The live JMAP session each token opens, read once per token for this connection's lifetime.
  readonly #sessions = new Map<string, Promise<JmapMailbox>>();

  /** @param account The account Durable Object holding the token; a fresh stub per read. */
  constructor(account: () => AccountCredentialStub<StoredToken>) {
    this.#source = new CredentialSource<StoredToken>({
      account,
      isAuthError: error => error instanceof JmapTokenRefusedError,
      expiredMessage: RECONNECT_MESSAGE,
      vendorId: "fastmail",
    });
  }

  /**
   * Runs `operation` with the token and the endpoints its live JMAP session names. The session
   * must still open the account pinned at connect.
   */
  async run<T>(operation: (endpoint: JmapEndpoint, mailbox: JmapMailbox) => Promise<T>): Promise<T> {
    return await this.#source.run(async stored => {
      let session = this.#sessions.get(stored.token);
      if (session === undefined) {
        session = readJmapMailbox(stored.token);
        this.#sessions.set(stored.token, session);
        session.catch(() => this.#sessions.delete(stored.token));
      }
      const mailbox = await session;
      if (mailbox.accountId !== stored.accountId) {
        throw new Error("This Fastmail token now opens a different account. Reconnect Fastmail.");
      }
      return await operation({ ...mailbox, token: stored.token }, mailbox);
    }, { replayable: true });
  }

  /** One JMAP request against the connection's account. */
  async request(calls: (accountId: string) => JmapCall[], using?: string[]) {
    return await this.run(endpoint => jmapRequest(endpoint, calls(endpoint.accountId), using));
  }

  /** The account pinned at connect, which a reconnect keeps. */
  async accountId(): Promise<string> {
    return (await this.#source.get()).accountId;
  }
}
