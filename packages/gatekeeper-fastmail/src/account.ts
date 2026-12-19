// The Fastmail account a user connected: its API token, and the connect flow that stores it.
//
// Fastmail has no OAuth flow a gatekeeper can use unregistered, so the connect link opens a form
// on which the user pastes a JMAP API token, following gatekeeper-kit's "A pasted key instead of
// OAuth" recipe (USAGE.md). The token is checked against Fastmail before the attempt is claimed,
// so a refused token spends nothing and the form is shown again.

import { DurableObject } from "cloudflare:workers";
import type { ConnectHandoff, GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import {
  advanceToOAuth, claimOAuth, isCurrentConnectAttempt, peekOAuth, putInitiation,
} from "@gadgets/gatekeeper-kit/connect-handshake";
import { CONNECT_TIMEOUT_MS } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  commitStagedCredentials, discardStagedCredentials, stageCredentials,
} from "@gadgets/gatekeeper-kit/credential-stage";
import {
  clearCredentialExpiryLatch, notifyCredentialsExpiredOnce,
} from "@gadgets/gatekeeper-kit/credential-expiry";
import {
  CredentialCoordinator, CredentialsExpiredError, isConnectionSuperseded, isCredentialsExpired,
  type CredentialsWithIdentity, type RejectionVerdict,
} from "@gadgets/gatekeeper-kit/credentials";
import {
  JmapNoMailError, JmapTokenRefusedError, readJmapMailbox, type JmapMailbox,
} from "./jmap.js";

/** A connection's credentials: the pasted token and the mailbox it was pinned to. */
export type StoredToken = JmapMailbox & { token: string };

/**
 * What a connect link was minted for. `firstConnect` is recorded by `connectAccount()` alone, so
 * any other attempt, a reconnect included, stages its token rather than writing it live.
 */
type ConnectAttempt = { firstConnect?: true; startedUnder: string };

/** A reconnect's token, held until the Workshop confirms it, with the connection it replaces. */
type ReconnectStage = { stored: StoredToken; startedUnder: string };

/** What submitting the form led to: done, or the form again with why. `null` is a dead link. */
export type TokenSubmission = { handoff: ConnectHandoff } | { retry: string } | null;

/** Props every entrypoint that reaches an account carries. */
export type AccountProps = { userObjectId: string };

const CALLBACK_KEY = "callback";
const VENDOR_ID = "fastmail";

/** What a read is told once Fastmail has refused the stored token. */
export const RECONNECT_MESSAGE =
  "Fastmail no longer accepts this connection's API token. Reconnect Fastmail with a new token.";

export class FastmailAccount extends DurableObject<Cloudflare.Env> {
  // A token is not refreshed and does not expire: it works until the user deletes it.
  readonly #creds = new CredentialCoordinator<StoredToken>(this.ctx.storage.kv, {
    // The token's capabilities are its grant, so a reconnect with other scopes repartitions caches.
    authority: token => token.capabilities.join(" "),
    vendorId: VENDOR_ID,
  });

  /** Tells the Workshop, once, that the token stopped working and the user must reconnect. */
  readonly #notifyExpired = () => notifyCredentialsExpiredOnce(this.ctx.storage.kv,
    this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY), VENDOR_ID);

  /** Arms a first connect for the Workshop's `callback`. Abandoned, it deletes itself. */
  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, linkNonce: string): Promise<void> {
    if (this.#creds.stored() === undefined) {
      await this.ctx.storage.setAlarm(Date.now() + CONNECT_TIMEOUT_MS);
    }
    this.ctx.storage.kv.put(CALLBACK_KEY, callback);
    putInitiation<Pick<ConnectAttempt, "firstConnect">>(
      this.ctx.storage.kv, linkNonce, Date.now(), { firstConnect: true });
  }

  /** Arms a reconnect of this account. */
  async prepareReconnect(linkNonce: string): Promise<void> {
    clearCredentialExpiryLatch(this.ctx.storage.kv);
    putInitiation(this.ctx.storage.kv, linkNonce, Date.now());
  }

  /**
   * Spends the connect link's nonce on showing the form.
   * @returns The nonce the form carries, or null for a link that is spent or expired.
   */
  async openForm(linkNonce: string): Promise<string | null> {
    return advanceToOAuth<ConnectAttempt>(this.ctx.storage.kv, linkNonce, Date.now(),
      () => ({ startedUnder: this.#creds.connectionGeneration() }));
  }

  /**
   * Checks a pasted token with Fastmail and, once it works, connects it or stages it as a reconnect.
   * @param formNonce The nonce the submitted form carried.
   * @param token What the user pasted.
   */
  async submitToken(formNonce: string, token: string): Promise<TokenSubmission> {
    const kv = this.ctx.storage.kv;
    const opened = peekOAuth<ConnectAttempt>(kv, formNonce, Date.now());
    if (opened === null) return null;

    let mailbox: JmapMailbox;
    try {
      mailbox = await readJmapMailbox(token.trim());
    } catch (error) {
      const retry = error instanceof JmapTokenRefusedError
        ? "Fastmail didn't accept that token. Check you copied all of it, and that it's a JMAP token."
        : error instanceof JmapNoMailError
          ? "That token can't read mail. Create one with the Email scope."
          : undefined;
      if (retry === undefined) throw error;
      // The attempt may have ended meanwhile, and its form could not be posted again.
      return peekOAuth(kv, formNonce, Date.now()) === null ? null : { retry };
    }
    const current = this.#creds.stored();
    if (!opened.firstConnect && current !== undefined && current.accountId !== mailbox.accountId) {
      return peekOAuth(kv, formNonce, Date.now()) === null ? null : {
        retry: `That token is for ${mailbox.username}, but this connection is to ${current.username}. ` +
          "Paste a token for the same account, or connect the other account separately.",
      };
    }

    const attempt = claimOAuth<ConnectAttempt>(kv, formNonce, Date.now());
    if (attempt === null) return null;
    const callback = kv.get<Fetcher<GatekeeperConnectCallback>>(CALLBACK_KEY);
    if (callback === undefined) {
      throw new Error("This Fastmail connection was removed while it was being set up. Connect it again.");
    }
    const stored: StoredToken = { ...mailbox, token: token.trim() };

    let handoff: ConnectHandoff;
    if (!attempt.firstConnect) {
      if (!isCurrentConnectAttempt(kv, formNonce) || !this.#creds.isCurrentConnection(attempt.startedUnder)) {
        throw new Error("This Fastmail connection changed while it was being reconnected. Start again.");
      }
      // A reconnect link is a bearer capability, so the token is only staged until the Workshop
      // has confirmed the browser that finished the flow is the owner's (see commitReconnect).
      discardStagedCredentials<ReconnectStage>(kv);
      const stage: ReconnectStage = { stored, startedUnder: attempt.startedUnder };
      handoff = await callback.reconnectComplete(stageCredentials(kv, stage, Date.now()));
    } else {
      try {
        this.#creds.connect(stored, { ifGeneration: attempt.startedUnder });
      } catch (error) {
        if (!isConnectionSuperseded(error)) throw error;
        throw new Error("This Fastmail connection changed while it was being set up. Start again.",
          { cause: error });
      }
      try {
        const props: AccountProps = { userObjectId: this.ctx.id.toString() };
        handoff = await callback.complete(this.ctx.exports.FastmailUser({ props }));
      } catch (error) {
        this.#creds.clear();
        throw error;
      }
    }
    await this.ctx.storage.deleteAlarm();
    return { handoff };
  }

  /** Makes the token staged under `stageId` live; see `GatekeeperUser.commitReconnect`. */
  async commitReconnect(stageId: string): Promise<void> {
    const staged = commitStagedCredentials<ReconnectStage>(this.ctx.storage.kv, Date.now(), stageId);
    if (staged === null) throw new Error("No Fastmail reconnect is waiting to be confirmed. Start again.");
    try {
      this.#creds.connect(staged.stored, { ifGeneration: staged.startedUnder });
    } catch (error) {
      if (!isConnectionSuperseded(error)) throw error;
      throw new Error("This Fastmail connection changed while it was being reconnected. Start again.",
        { cause: error });
    }
  }

  /**
   * The token a binding reads with, for the kit's `CredentialSource`. A token is never refreshed,
   * so this serves the stored one until Fastmail refuses it.
   * @throws `CredentialsExpiredError` once a refusal was reported, until a reconnect.
   */
  async getCredentials(): Promise<CredentialsWithIdentity<StoredToken>> {
    try {
      return await this.#creds.snapshot(async current => current, { notify: this.#notifyExpired });
    } catch (error) {
      // The kit's own message doesn't say what to do; this one does, and keeps the expiry mark.
      if (isCredentialsExpired(error) && this.#creds.stored() !== undefined) {
        throw new CredentialsExpiredError(RECONNECT_MESSAGE, { cause: error });
      }
      throw error;
    }
  }

  /**
   * A binding saw Fastmail refuse the token `identity` names. A token has nothing to refresh, so
   * the refusal is its death: the Workshop is told to have the user reconnect.
   */
  async reportCredentialsRejected(identity: string): Promise<RejectionVerdict> {
    return await this.#creds.adjudicateRejection(identity, { notify: this.#notifyExpired });
  }

  /** Who the connection is, for the Workshop's account list. Nothing secret. */
  async getIdentity(): Promise<{ username: string; accountId: string } | null> {
    const stored = this.#creds.stored();
    return stored === undefined ? null : { username: stored.username, accountId: stored.accountId };
  }

  /**
   * The connection's primary mail account, checked live with its own token, as the observer
   * oracle asks. The token's current account must still be the one pinned at connect.
   * @throws When the token is refused or Fastmail can't be reached: indeterminate, never a denial.
   */
  async getPrimaryMailAccountId(): Promise<string> {
    const stored = this.#creds.stored();
    if (stored === undefined) throw new Error("This Fastmail account is not connected.");
    const live = await readJmapMailbox(stored.token);
    if (live.accountId !== stored.accountId) {
      throw new Error("This Fastmail token now opens a different account. Reconnect it.");
    }
    return live.accountId;
  }

  /** A first connect never finished: forget the half-made account. */
  async alarm(): Promise<void> {
    if (this.#creds.stored() === undefined) await this.ctx.storage.deleteAll();
  }

  /**
   * Disconnects. Fastmail has no endpoint to revoke an API token, so it keeps working until the
   * user deletes it in Fastmail's settings.
   */
  async revoke(): Promise<void> {
    // Hooks first, while the token can still delete their push subscription. A driver this can't
    // reach drops them itself once it finds the connection gone.
    try {
      await this.ctx.exports.FastmailHookDriver.getByName(this.ctx.id.toString()).forgetAll();
    } catch (error) {
      console.warn({ event: "fastmail.hooks.forget.failed", message: String(error) });
    }
    // Then fence, so nothing in flight can store into the wiped account.
    this.#creds.clear();
    discardStagedCredentials<ReconnectStage>(this.ctx.storage.kv);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
