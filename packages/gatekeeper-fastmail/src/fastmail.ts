// The Fastmail gatekeeper's Worker classes: the vendor, a connected account (`FastmailUser`), a
// mailbox binding, a contacts binding, and the observer oracle.

import * as workers from "cloudflare:workers";
import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { ActionJournal, type BoundActionSet, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  AccountDescription,
  ActionKind,
  AgentCatalog,
  ApplyActionsResult,
  ApprovalQueue,
  BranchView,
  Gatekeeper,
  GitCache,
  GatekeeperConnectCallback,
  GatekeeperConnectOptions,
  GatekeeperUser,
  GatekeeperUserVerifier,
  ResourceConfiguratorFrame,
  ResourceDescription,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { FASTMAIL_PDF, pdfConverter } from "./pdf.js";
import type { FastmailContactsSession, FastmailScopedSession } from "./types.js";
import TYPES from "./types.txt";
import {
  CONTACTS_RESOURCE,
  CONTACTS_URL,
  FASTMAIL_ICON,
  MAILBOX_RESOURCE,
  SUPPORTED_RESOURCES,
  isContactsUrl,
  mailboxUrl,
  parseAccountSubresourceId,
  parseMailboxUrl,
  type MailboxTarget,
} from "./resources.js";
import { JmapConnection } from "./connection.js";
import { readFolders, type Folder } from "./folders.js";
import { findSearchFolder, folderOperands, parseSearch, resolveSearch, type ResolvedSearch, type SearchNode } from "./search.js";
import { FastmailConfiguratorUI, FastmailContactsConfiguratorUI } from "./configurator.js";
import CONFIGURATOR_HTML from "./generated/fastmail-configurator-ui.txt";
import CONTACTS_CONFIGURATOR_HTML from "./generated/fastmail-contacts-configurator-ui.txt";
import { CONTACT_ACTIONS, isProvisionalCard, type ContactActions, type ContactsHost } from "./contacts-actions.js";
import { ContactBook, ContactsSessionImpl } from "./contacts-session.js";
import {
  MailboxContext, MailboxSessionImpl, ScopedSessionImpl, deliverNewEmail, resolveFolderPath,
} from "./session.js";
import type {
  FastmailEmailHookTarget, FastmailHookDelivery, FastmailHookParams, FastmailHookProps,
} from "./hooks.js";
import type { AccountProps } from "./account.js";
import { connectUrl } from "./connect.js";
import { DECLARED_ACTIONS, isProvisionalFolder, type ActionHost, type Actions } from "./actions.js";
import { MAX_FILE_BYTES } from "./compose.js";
import { Outbox } from "./outbox.js";

/** Describes the Fastmail service. */
export function describeFastmailVendor(): VendorDescription {
  return {
    displayName: "Fastmail",
    url: "https://www.fastmail.com/",
    logo: FASTMAIL_ICON,
    color: "#e6f0fa",
    tagline: "Email",
    description: "Read, organize and send your Fastmail mail, and look up and edit your contacts, connected with an API token you create in Fastmail.",
  };
}

// Read off the module: the workers-types this package compiles against lack it.
const restore = (workers as unknown as { restore: symbol }).restore;

/** A JMAP ID (RFC 8620 §1.2). */
const JMAP_ID = /^[A-Za-z0-9_-]{1,255}$/;

/**
 * What a hook's delivery stub restores to: one firing at a time, of a message only if it is new
 * mail the connection would list (in the hook's conversation, for a conversation hook).
 */
@validateRpc()
class FastmailHookDeliveryImpl extends RpcTarget implements FastmailHookDelivery {
  readonly #threadId: string | undefined;
  readonly #open: (queue: RpcStub<ApprovalQueue>, branch: BranchView) => Promise<MailboxContext>;

  constructor(threadId: string | undefined,
    open: (queue: RpcStub<ApprovalQueue>, branch: BranchView) => Promise<MailboxContext>) {
    super();
    this.#threadId = threadId;
    this.#open = open;
  }

  async deliver(callback: RpcStub<FastmailEmailHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
    branch: BranchView, emailId: string): Promise<void> {
    if (!JMAP_ID.test(emailId)) throw new TypeError("Invalid Fastmail message ID.");
    // The firing's own queue and branch: what the hook changes belongs to its chat.
    const context = await this.#open(approvalQueue, branch);
    try {
      await deliverNewEmail(context, this.#threadId, emailId, callback);
    } finally {
      context.queue[Symbol.dispose]();
    }
  }
}

// Each observer is asked, live and with its own token, which account is its own mailbox.
const accountObserverVerifier = observerAccessVerifier({
  hasCollectionAccess: async (verifier: Fetcher<FastmailVerifierApi>, subresources) => {
    const own = await verifier.getPrimaryMailAccountId();
    return subresources.map(id => parseAccountSubresourceId(id) === own);
  },
});

/**
 * Every read, mail or contacts, reports `account/<jmapAccountId>`, and only an observer whose own
 * connection's primary mail account is that one may see it (see `accountSubresourceId`). An
 * observer whose account can't be read now makes the whole call throw, never a denial.
 */
async function verifyAccountObservers(
  observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
  subresources: string[],
): Promise<{ allowedObserverIds: string[] }> {
  // Refuses any ID this gatekeeper never reports before asking anyone.
  subresources.forEach(parseAccountSubresourceId);
  return await accountObserverVerifier(observers, subresources);
}

/** Props a mailbox binding's Durable Object class is created with. */
export type MailboxProps = MailboxTarget & AccountProps;

/** Where a folder binding keeps its folder's ID, pinned the first time it is used. */
const FOLDER_ID_KEY = "folderId";
/** Where a search binding keeps the folder each `in:` of its search names, by the `in:` as written. */
const SEARCH_FOLDERS_KEY = "searchFolders";

/** The verifier `verifyObserverAccess()` receives, which `FastmailUser.getVerifier()` minted. */
type FastmailVerifierApi = GatekeeperUserVerifier & { getPrimaryMailAccountId(): Promise<string> };

@validateRpc()
export class FastmailMailboxGatekeeper extends DurableObject<Cloudflare.Env, MailboxProps>
  implements Gatekeeper<FastmailScopedSession> {
  // A fresh account stub per request: sessions and applies can outlive the call that made them.
  readonly #connection = new JmapConnection(() => {
    const { FastmailAccount } = this.ctx.exports;
    return FastmailAccount.get(FastmailAccount.idFromString(this.ctx.props.userObjectId));
  });

  readonly #journal = new ActionJournal<TaggedAction<Actions>>(this.ctx.storage.kv, { namespace: "actions" });

  readonly #host: ActionHost = {
    connection: this.#connection,
    folders: new ProvisionalIds<string>(this.ctx.storage.kv, { namespace: "folders:", isProvisional: isProvisionalFolder }),
    outbox: new Outbox(this.ctx.storage.kv),
    files: new ActionFileStore(this.ctx.storage, {
      filePrefix: "files:", allocationPrefix: "fileAllocations:",
      maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: 256 * 1024 * 1024,
    }),
    referencedFiles: () => new Set(this.#journal.listPendingAcrossBranches().flatMap(({ action }) =>
      "letter" in action.payload ? action.payload.letter.parts.flatMap(part => "file" in part ? [part.file.handle] : []) : [])),
  };

  readonly #actions: BoundActionSet<Actions> = DECLARED_ACTIONS.bind(this.#journal, this.#host);

  async describe(): Promise<ResourceDescription> {
    const { folderPath, search } = this.ctx.props;
    if (search !== undefined) {
      return {
        url: mailboxUrl({ folderPath: null, search }),
        title: `Fastmail search: ${search}`,
        snippet: "Read and tidy the mail a Fastmail search finds.",
        suggestedBindingName: "FASTMAIL_SEARCH",
        tsType: "FastmailScopedSession",
      };
    }
    return {
      url: mailboxUrl({ folderPath }),
      title: folderPath ? `Fastmail folder ${folderPath.join("/")}` : "Fastmail mailbox",
      snippet: folderPath
        ? "Read and tidy the mail in one Fastmail folder."
        : "Read and organize the mail in a Fastmail mailbox.",
      suggestedBindingName: folderPath ? "FASTMAIL_FOLDER" : "FASTMAIL",
      // A folder connection gets no folder listing, as a Gmail label binding gets no label one.
      tsType: folderPath ? "FastmailScopedSession" : "FastmailMailboxSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return null;
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<FastmailScopedSession> {
    const context = await this.#context(approvalQueue, branch);
    // A folder or search connection gets no folder listing, as `describe()` types it.
    return this.ctx.props.folderPath === null && this.ctx.props.search === undefined
      ? new MailboxSessionImpl(context)
      : new ScopedSessionImpl(context);
  }

  /** What a hook's delivery stub restores to. `params` can only narrow it, to a conversation. */
  [restore](params: FastmailHookParams): FastmailHookDelivery {
    if (params.threadId !== undefined && !JMAP_ID.test(params.threadId)) {
      throw new TypeError("Invalid Fastmail conversation ID.");
    }
    return new FastmailHookDeliveryImpl(params.threadId, (queue, branch) => this.#context(queue, branch));
  }

  /** A session's context, owning its own `dup()` of `approvalQueue`. */
  async #context(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<MailboxContext> {
    const queue = approvalQueue.dup();
    try {
      return new MailboxContext({
        connection: this.#connection,
        queue,
        actions: await this.#actions.session(queue, branch),
        host: this.#host,
        folderId: reader => this.#folderId(reader),
        search: reader => this.#search(reader),
        convertPdf: pdfConverter(this.env, FASTMAIL_PDF),
        subscribe: (context, threadId, hook) => this.#subscribe(context, threadId, hook),
      });
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
  }

  /**
   * Binds a hook for new mail where the connection lists it, or in conversation `threadId`. The
   * controller carries what the driver filters by; the delivery stub, minted here, decides.
   */
  async #subscribe(
    context: MailboxContext, threadId: string | undefined, hook: RpcStub<FastmailEmailHookTarget>,
  ): Promise<void> {
    const { folderPath, search, userObjectId } = this.ctx.props;
    let folderId = await context.folderId();
    // Resolved now, so a search that can't run refuses the hook, and its folders are pinned.
    const bound = await context.search() === null ? undefined : search;
    if (threadId === undefined && folderId === null && bound === undefined) {
      folderId = (await context.roles()).get("inbox") ?? null;
      if (folderId === null) throw new Error("This Fastmail account has no Inbox.");
    }
    const params: FastmailHookParams = threadId === undefined ? {} : { threadId };
    using delivery: RpcStub<FastmailHookDelivery> = await this.ctx.restore(params);
    const props: FastmailHookProps = {
      key: crypto.randomUUID(), userObjectId, folderId, ...params, delivery,
      ...bound === undefined ? {} : {
        search: { query: bound, folders: this.ctx.storage.kv.get<Record<string, string>>(SEARCH_FOLDERS_KEY) ?? {} },
      },
    };
    const controller = this.ctx.exports.FastmailHookController({ props });
    const folder = folderPath === null ? null : `the Fastmail folder ${folderPath.join("/")}`;
    const within = bound !== undefined ? ` that the Fastmail search "${bound}" finds` : folder === null ? "" : ` in ${folder}`;
    const watched = threadId !== undefined ? `arriving in one Fastmail conversation${within}`
      : bound !== undefined ? `arriving${within}` : `arriving in ${folder ?? "the Fastmail Inbox"}`;
    // Worker RPC's mapped types can't relate the controller's hook type to bindHook's.
    await context.queue.bindHook(controller as never, hook, {
      title: "Watch for new Fastmail messages",
      description: `Call this hook with each new message ${watched}, letting it read that message and ` +
        "reply to or change it.",
    });
  }

  /**
   * The bound folder's stable ID, resolved from its path once and kept, so renaming or moving the
   * folder in Fastmail keeps the binding on it. Null for a whole-mailbox binding.
   */
  async #folderId(context: MailboxContext): Promise<string | null> {
    const { folderPath } = this.ctx.props;
    if (folderPath === null) return null;
    const pinned = this.ctx.storage.kv.get<string>(FOLDER_ID_KEY);
    if (pinned !== undefined) return pinned;
    const resolved = await resolveFolderPath(context, folderPath);
    // A concurrent first use resolved the same path; keep whichever landed first.
    const raced = this.ctx.storage.kv.get<string>(FOLDER_ID_KEY);
    if (raced !== undefined) return raced;
    this.ctx.storage.kv.put(FOLDER_ID_KEY, resolved);
    return resolved;
  }

  /**
   * A search binding's search as JMAP conditions now, with each folder an `in:` names found once
   * and kept, so renaming or moving the folder in Fastmail keeps the search on it. Null for any
   * other binding.
   */
  async #search(context: MailboxContext): Promise<ResolvedSearch | null> {
    const { search } = this.ctx.props;
    if (search === undefined) return null;
    const node = parseSearch(search);
    const folders = await readFolders(context.connection);
    return resolveSearch(node, this.#searchFolders(node, folders), folders, Date.now());
  }

  /** The folder each `in:` of `node` names, finding and keeping any not found before. */
  #searchFolders(node: SearchNode, folders: readonly Folder[]): Record<string, string> {
    const kv = this.ctx.storage.kv;
    const pinned = { ...kv.get<Record<string, string>>(SEARCH_FOLDERS_KEY) };
    const missing = folderOperands(node).filter(operand => pinned[operand] === undefined);
    if (missing.length === 0) return pinned;
    for (const operand of missing) pinned[operand] = findSearchFolder(folders, operand);
    kv.put(SEARCH_FOLDERS_KEY, pinned);
    return pinned;
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return await verifyAccountObservers(observers, subresources);
  }

  /** A new gatekeeper: every read reports its subresources, so there is no legacy history. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility only: observers are checked per read, in verifyObserverAccess(). */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  /** Compatibility only: there is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}

  /** Applied under the account pinned at connect, which every action is fenced to. */
  async applyActions(branch: BranchView, actions: number[], _cache: RpcStub<GitCache>): Promise<ApplyActionsResult> {
    return await this.#actions.applyList(branch, actions, { generation: await this.#connection.accountId() });
  }

  stageActions(branch: BranchView, actions: number[]): Promise<void> {
    return this.#actions.stageList(branch, actions);
  }

  rejectAction(action: number) {
    return this.#actions.rejectAction(action);
  }

  /** No action is described as revertible, so the Workshop never asks. */
  revertAction(action: number): Promise<void> {
    throw new Error(`Fastmail changes can't be reverted (${action}).`);
  }
}

/** A contacts binding: the account's own address book and contact groups. */
@validateRpc()
export class FastmailContactsGatekeeper extends DurableObject<Cloudflare.Env, AccountProps>
  implements Gatekeeper<FastmailContactsSession> {
  // A fresh account stub per request: sessions and applies can outlive the call that made them.
  readonly #connection = new JmapConnection(() => {
    const { FastmailAccount } = this.ctx.exports;
    return FastmailAccount.get(FastmailAccount.idFromString(this.ctx.props.userObjectId));
  });

  readonly #journal = new ActionJournal<TaggedAction<ContactActions>>(this.ctx.storage.kv, { namespace: "actions" });

  readonly #host: ContactsHost = {
    connection: this.#connection,
    ids: new ProvisionalIds<string>(this.ctx.storage.kv, { namespace: "ids:", isProvisional: isProvisionalCard }),
  };

  readonly #actions: BoundActionSet<ContactActions> = CONTACT_ACTIONS.bind(this.#journal, this.#host);

  readonly #book = new ContactBook(this.ctx.storage.kv);

  async describe(): Promise<ResourceDescription> {
    return {
      url: CONTACTS_URL,
      title: "Fastmail contacts",
      snippet: "Look up, search and edit the contacts and contact groups of a Fastmail account.",
      suggestedBindingName: "FASTMAIL_CONTACTS",
      tsType: "FastmailContactsSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return null;
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<FastmailContactsSession> {
    const queue = approvalQueue.dup();
    try {
      return new ContactsSessionImpl({
        connection: this.#connection, queue, actions: await this.#actions.session(queue, branch),
        host: this.#host, book: this.#book,
      });
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return await verifyAccountObservers(observers, subresources);
  }

  /** A new gatekeeper: every read reports its subresources, so there is no legacy history. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Compatibility only: observers are checked per read, in verifyObserverAccess(). */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  /** Compatibility only: there is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}

  /** Applied under the account pinned at connect, which every action is fenced to. */
  async applyActions(branch: BranchView, actions: number[], _cache: RpcStub<GitCache>): Promise<ApplyActionsResult> {
    return await this.#actions.applyList(branch, actions, { generation: await this.#connection.accountId() });
  }

  stageActions(branch: BranchView, actions: number[]): Promise<void> {
    return this.#actions.stageList(branch, actions);
  }

  rejectAction(action: number) {
    return this.#actions.rejectAction(action);
  }

  /** No action is described as revertible, so the Workshop never asks. */
  revertAction(action: number): Promise<void> {
    throw new Error(`Fastmail changes can't be reverted (${action}).`);
  }
}

@validateRpc()
export class FastmailUser extends WorkerEntrypoint<Cloudflare.Env, AccountProps>
  implements GatekeeperUser {
  #account() {
    const { FastmailAccount } = this.ctx.exports;
    return FastmailAccount.get(FastmailAccount.idFromString(this.ctx.props.userObjectId));
  }

  async describe(): Promise<AccountDescription> {
    const identity = await this.#account().getIdentity();
    return {
      displayName: identity?.username ?? "Fastmail",
      uniqueName: identity?.username,
      avatar: FASTMAIL_ICON,
    };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<FastmailScopedSession | FastmailContactsSession>>;
    resource: SupportedResource;
  }> {
    const { userObjectId } = this.ctx.props;
    if (isContactsUrl(url)) {
      return { class: this.ctx.exports.FastmailContactsGatekeeper({ props: { userObjectId } }), resource: CONTACTS_RESOURCE };
    }
    const target = parseMailboxUrl(url);
    return {
      class: this.ctx.exports.FastmailMailboxGatekeeper({ props: { ...target, userObjectId } }),
      resource: MAILBOX_RESOURCE,
    };
  }

  /**
   * The folder picker, or for contacts a confirmation that the token reaches them. Older
   * Workshops name the type by its URL pattern rather than its ID.
   */
  async startResourceConfigurator(resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    const { FastmailAccount } = this.ctx.exports;
    const connection = new JmapConnection(
      () => FastmailAccount.get(FastmailAccount.idFromString(this.ctx.props.userObjectId)));
    if (resourceTypeId === CONTACTS_RESOURCE.id || resourceTypeId === CONTACTS_RESOURCE.urlPattern) {
      return { iframeHtml: CONTACTS_CONFIGURATOR_HTML, ui: new RpcStub(new FastmailContactsConfiguratorUI(connection)) };
    }
    if (resourceTypeId !== MAILBOX_RESOURCE.id && resourceTypeId !== MAILBOX_RESOURCE.urlPattern) {
      throw new Error(`Fastmail has no resource type ${resourceTypeId}.`);
    }
    return { iframeHtml: CONFIGURATOR_HTML, ui: new RpcStub(new FastmailConfiguratorUI(connection)) };
  }

  /** The token's scopes are its grant, and a connected token always reaches mail. */
  async ensureResources(_resourceTypeIds: string[]): Promise<{ url?: string }> {
    return {};
  }

  async revoke(): Promise<void> {
    await this.#account().revoke();
  }

  async reconnect(): Promise<{ url: string }> {
    const linkNonce = generateNonce();
    await this.#account().prepareReconnect(linkNonce);
    return { url: connectUrl(this.env, this.ctx.props.userObjectId, linkNonce) };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await this.#account().commitReconnect(stageId);
  }

  /** Fastmail is not offered as a sign-in identity provider. */
  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.FastmailVerifier({ props: { userObjectId: this.ctx.props.userObjectId } });
  }
}

/**
 * The same-vendor access oracle `verifyObserverAccess()` asks about each observer. It answers
 * with the observer's own primary mail account (`primaryAccounts["urn:ietf:params:jmap:mail"]`),
 * never any account merely shared with them, since JMAP shares folder by folder.
 */
@validateRpc()
export class FastmailVerifier extends WorkerEntrypoint<Cloudflare.Env, AccountProps>
  implements GatekeeperUserVerifier {
  /** Asked live with the observer's own token; throws when that can't be answered. */
  async getPrimaryMailAccountId(): Promise<string> {
    const { FastmailAccount } = this.ctx.exports;
    return FastmailAccount.get(FastmailAccount.idFromString(this.ctx.props.userObjectId))
      .getPrimaryMailAccountId();
  }
}

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  async describe(): Promise<VendorDescription> {
    return describeFastmailVendor();
  }

  async connectAccount(
    callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    const { FastmailAccount } = this.ctx.exports;
    const id = FastmailAccount.newUniqueId();
    const linkNonce = generateNonce();
    await FastmailAccount.get(id).setCallback(callback, linkNonce);
    return { url: connectUrl(this.env, id.toString(), linkNonce) };
  }

  async getSupportedResources(_options?: { userId?: string }): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES;
  }
}
