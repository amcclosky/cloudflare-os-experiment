// The Fastmail gatekeeper's Worker classes. Scaffold: descriptions and resource URLs are real;
// connecting, sessions and observer checks are not built yet and refuse, so nothing can read mail
// or admit an observer before the reviewed implementation lands.

import { DurableObject, RpcStub, WorkerEntrypoint } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  AgentCatalog,
  ApprovalQueue,
  Gatekeeper,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUser,
  GatekeeperUserVerifier,
  ResourceConfiguratorFrame,
  ResourceDescription,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { FastmailScopedSession } from "./types.js";
import TYPES from "./types.txt";
import {
  FASTMAIL_ICON,
  MAILBOX_RESOURCE,
  SUPPORTED_RESOURCES,
  mailboxUrl,
  parseMailboxUrl,
  type MailboxTarget,
} from "./resources.js";

const NOT_BUILT = "Fastmail connections are not available yet.";

/** Describes the Fastmail service. */
export function describeFastmailVendor(): VendorDescription {
  return {
    displayName: "Fastmail",
    url: "https://www.fastmail.com/",
    logo: FASTMAIL_ICON,
    color: "#e6f0fa",
    tagline: "Email",
    description: "Read your Fastmail mail, connected with an API token you create in Fastmail.",
  };
}

/** Props a mailbox binding's Durable Object class is created with. */
export type MailboxProps = MailboxTarget;

@validateRpc()
export class FastmailMailboxGatekeeper extends DurableObject<Cloudflare.Env, MailboxProps>
  implements Gatekeeper<FastmailScopedSession> {
  async describe(): Promise<ResourceDescription> {
    const { folderPath } = this.ctx.props;
    return {
      url: mailboxUrl({ folderPath }),
      title: folderPath ? `Fastmail folder ${folderPath.join("/")}` : "Fastmail mailbox",
      snippet: folderPath
        ? "Read the mail in one Fastmail folder."
        : "Read the mail in a Fastmail mailbox.",
      suggestedBindingName: folderPath ? "FASTMAIL_FOLDER" : "FASTMAIL",
      // A folder connection gets no folder listing, as a Gmail label binding gets no label one.
      tsType: folderPath ? "FastmailScopedSession" : "FastmailMailboxSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES;
  }

  /** Read only: no actions. */
  async getAutoApprovableActions(): Promise<[]> {
    return [];
  }

  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return null;
  }

  startSession(_approvalQueue: RpcStub<ApprovalQueue>): Promise<FastmailScopedSession> {
    throw new Error(NOT_BUILT);
  }

  /**
   * Every read reports `account/<jmapAccountId>`, and only an observer whose own connection's
   * primary mail account is that one may see it (see `accountSubresourceId`). Until that check is built, this
   * refuses outright: an error, never an empty allow list, so nothing is mistaken for a denial.
   */
  verifyObserverAccess(
    _observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    _subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    throw new Error(NOT_BUILT);
  }

  /** A new gatekeeper: every read reports its subresources, so there is no legacy history. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility only: observers are checked per read, in verifyObserverAccess(). */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  /** Compatibility only: there is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}

  rejectAction(action: number): Promise<void> {
    throw new Error(`Fastmail has no actions yet (${action}).`);
  }

  revertAction(action: number): Promise<void> {
    throw new Error(`Fastmail has no actions yet (${action}).`);
  }
}

@validateRpc()
export class FastmailUser extends WorkerEntrypoint<Cloudflare.Env> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    return { displayName: "Fastmail", avatar: FASTMAIL_ICON };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<FastmailScopedSession>>;
    resource: SupportedResource;
  }> {
    const target = parseMailboxUrl(url);
    return {
      class: this.ctx.exports.FastmailMailboxGatekeeper({ props: target }),
      resource: MAILBOX_RESOURCE,
    };
  }

  startResourceConfigurator(_resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    throw new Error(NOT_BUILT);
  }

  ensureResources(_resourceTypeIds: string[]): Promise<{ url?: string }> {
    throw new Error(NOT_BUILT);
  }

  revoke(): Promise<void> {
    throw new Error(NOT_BUILT);
  }

  reconnect(): Promise<{ url: string }> {
    throw new Error(NOT_BUILT);
  }

  commitReconnect(_stageId: string): Promise<void> {
    throw new Error(NOT_BUILT);
  }

  getAuthenticatedEmail(): Promise<string | null> {
    throw new Error(NOT_BUILT);
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.FastmailVerifier({});
  }
}

/**
 * The same-vendor access oracle `verifyObserverAccess()` asks about each observer. It will answer
 * with the observer's own primary mail account (`primaryAccounts["urn:ietf:params:jmap:mail"]`),
 * never any account merely shared with them, since JMAP shares folder by folder.
 */
@validateRpc()
export class FastmailVerifier extends WorkerEntrypoint<Cloudflare.Env> implements GatekeeperUserVerifier {
  getPrimaryMailAccountId(): Promise<string> {
    throw new Error(NOT_BUILT);
  }
}

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  async describe(): Promise<VendorDescription> {
    return describeFastmailVendor();
  }

  connectAccount(
    _callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    throw new Error(NOT_BUILT);
  }

  /** Empty until connecting works, which hides Fastmail from the Workshop's connectors. */
  async getSupportedResources(_options?: { userId?: string }): Promise<SupportedResource[]> {
    return [];
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES;
  }
}
