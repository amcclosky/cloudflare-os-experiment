// Fastmail, faked at the `fetch` boundary for the workerd suite. Installed with `vi.stubGlobal`,
// which reaches the gatekeeper because the tests, TestHooks and the Durable Objects all run in one
// isolate. The JMAP session answers for the tokens a test registers and refuses every other one
// with 401, as Fastmail does. The API runs the method calls this gatekeeper makes, back-references
// included, against an in-memory mailbox per account; anything else fails the test. Push
// subscriptions queue the encrypted pushes Fastmail would send, which `sendPushes()` posts to the
// Worker's own push endpoint.

import { SELF } from "cloudflare:test";
import { vi } from "vitest";

export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";
export const CONTACTS = "urn:ietf:params:jmap:contacts";

/**
 * A test account. `contactsAccountId` puts its contacts in another account than its mail, which
 * a token for a multi-account login can do.
 */
export type FakeAccount = { username: string; accountId: string; capabilities?: string[]; contactsAccountId?: string };

/** A JSContact card as the fake stores it: whatever was created, with its ID. */
export type FakeCard = { id: string; uid: string; [key: string]: unknown };

export const ALICE: FakeAccount = { username: "alice@fastmail.com", accountId: "u1alice" };
export const BOB: FakeAccount = { username: "bob@fastmail.com", accountId: "u2bob" };

export type FakeMailbox = { id: string; name: string; parentId: string | null; role: string | null };

export type FakeAttachment = {
  partId: string; blobId: string; name: string | null; type: string; size: number;
  disposition: "attachment" | "inline"; content?: string | Uint8Array; cid?: string | null;
};

export type FakeEmail = {
  id: string;
  threadId: string;
  mailboxIds: string[];
  from: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string[];
  messageId?: string;
  inReplyTo?: string[];
  references?: string[];
  subject: string;
  receivedAt: string;
  keywords?: string[];
  text?: string;
  html?: string;
  headers?: { name: string; value: string }[];
  attachments?: FakeAttachment[];
  /** The account's `Email` state when it was created: 0 for mail there before the test began. */
  createdState?: number;
};

/** A push subscription, as `PushSubscription/set` was asked to make it. */
export type FakePushSubscription = {
  id: string; url: string; types: string[]; keys: { p256dh: string; auth: string };
  verificationCode: string; verified: boolean;
};

export type FakeIdentity = { email: string; name?: string; replyTo?: { email: string }[]; bcc?: { email: string }[] };

/** A send Fastmail accepted, as `EmailSubmission/set` was asked for it. */
export type FakeSubmission = {
  identityId: string; emailId: string;
  envelope: { mailFrom: { email: string; parameters: Record<string, string> | null }; rcptTo: { email: string }[] };
};

type Store = {
  mailboxes: FakeMailbox[]; emails: FakeEmail[]; identities: FakeIdentity[];
  /** The `Email` state, which each new message advances. */
  state: number;
  /** The oldest state `Email/changes` can still count from, as Fastmail keeps a limited log. */
  oldestState: number;
  pushSubscriptions: FakePushSubscription[];
  cards: FakeCard[];
  /** The `ContactCard` state, and what changed at each state since the test began. */
  cardState: number;
  cardLog: { state: number; id: string; change: "created" | "updated" | "destroyed" }[];
  /** The oldest state `ContactCard/changes` can still count from. */
  oldestCardState: number;
  /** Whether the token may write the address book. */
  cardsReadOnly: boolean;
};

const API_URL = "https://api.fastmail.com/jmap/api/";
const UPLOAD = "https://api.fastmail.com/jmap/upload/";
const DOWNLOAD = "https://www.fastmailusercontent.com/jmap/download/";

/** The folders every fake account starts with. */
export function standardMailboxes(): FakeMailbox[] {
  return [
    { id: "mb-inbox", name: "Inbox", parentId: null, role: "inbox" },
    { id: "mb-junk", name: "Spam", parentId: null, role: "junk" },
    { id: "mb-trash", name: "Trash", parentId: null, role: "trash" },
    { id: "mb-projects", name: "Projects", parentId: null, role: null },
    { id: "mb-receipts", name: "Receipts", parentId: "mb-projects", role: null },
  ];
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

/** Resolves a JSON pointer with `*` over arrays, flattening arrays of arrays (RFC 8620 §3.7). */
function pointer(value: unknown, path: string): unknown {
  let current: unknown[] = [value];
  let flatten = false;
  for (const token of path.split("/").slice(1)) {
    if (token === "*") {
      current = current.flatMap(item => item as unknown[]);
      flatten = true;
    } else {
      current = current.map(item => (item as Record<string, unknown>)[token]);
    }
  }
  return flatten ? current.flat() : current[0];
}

/** Whether `needle` appears in `haystack`, ignoring case: the fake's stand-in for word search. */
function words(haystack: string, needle: unknown): boolean {
  return haystack.toLowerCase().includes(String(needle).toLowerCase());
}

function address(value: string) {
  return { name: null, email: value };
}

export class FakeFastmail {
  readonly #tokens = new Map<string, FakeAccount>();
  readonly #stores = new Map<string, Store>();
  /** While set, every request fails with this status whatever the token. */
  outage?: number;
  /** The next request calling this method is carried out, but its answer is lost (a 502). */
  loseReplyTo?: string;
  /** Every API method called, in order, and every download. */
  readonly calls: string[] = [];
  /** Runs as each download is asked for, before it is answered. */
  onDownload?: () => void;
  /** The filter each Email/query received. */
  readonly filters: unknown[] = [];
  /**
   * Messages Fastmail's search index doesn't have yet: no word or header condition finds them,
   * as Fastmail's own search may not find mail that has only just arrived.
   */
  readonly unindexed = new Set<string>();
  /** Whether the session reports the mail account read only, as a read-only token's might. */
  readOnly = false;
  /** Every send accepted, in order. */
  readonly submissions: FakeSubmission[] = [];
  /** Uploaded blobs by ID, which Fastmail names by their content. */
  readonly blobs = new Map<string, Uint8Array>();
  /** Pushes Fastmail has yet to send, oldest first. */
  readonly pushes: { url: string; keys: { p256dh: string; auth: string }; payload: object }[] = [];
  #nextMailbox = 1;
  #nextEmail = 1;
  #nextPush = 1;
  #nextCard = 1;

  install(): this {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      await this.#handle(new Request(input, init)));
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

  /** The mailbox of `owner`, which tests fill in. */
  store(owner: FakeAccount): Store {
    let store = this.#stores.get(owner.accountId);
    if (store === undefined) {
      store = {
        mailboxes: standardMailboxes(), emails: [], identities: [], state: 0, oldestState: 0, pushSubscriptions: [],
        cards: [], cardState: 0, cardLog: [], oldestCardState: 0, cardsReadOnly: false,
      };
      this.#stores.set(owner.accountId, store);
    }
    return store;
  }

  /** A message reaching `owner`'s mailbox now, as a newly created one, pushed to subscribers. */
  arrive(owner: FakeAccount, email: FakeEmail): void {
    const store = this.store(owner);
    store.emails.push({ ...email, createdState: ++store.state });
    this.#stateChanged(owner, store);
  }

  /** A card the user adds, or changes, in Fastmail's own app: replaces the card with its ID. */
  putCard(owner: FakeAccount, card: FakeCard): void {
    const store = this.store(owner);
    const exists = store.cards.some(each => each.id === card.id);
    store.cards = [...store.cards.filter(each => each.id !== card.id), structuredClone(card)];
    store.cardLog.push({ state: ++store.cardState, id: card.id, change: exists ? "updated" : "created" });
  }

  /** Posts every queued push to its URL, encrypted, returning each response's status. */
  async sendPushes(): Promise<number[]> {
    const statuses: number[] = [];
    for (const push of this.pushes.splice(0)) {
      const body = await encryptPush(push.keys, new TextEncoder().encode(JSON.stringify(push.payload)));
      const response = await SELF.fetch(push.url, { method: "POST", body, headers: { "Content-Encoding": "aes128gcm", TTL: "60" } });
      await response.arrayBuffer();
      statuses.push(response.status);
    }
    return statuses;
  }

  #stateChanged(owner: FakeAccount, store: Store): void {
    for (const subscription of store.pushSubscriptions) {
      if (!subscription.verified || !subscription.types.includes("Email")) continue;
      this.pushes.push({
        url: subscription.url, keys: subscription.keys,
        payload: { "@type": "StateChange", changed: { [owner.accountId]: { Email: String(store.state) } } },
      });
    }
  }

  count(name: string): number {
    return this.calls.filter(call => call === name).length;
  }

  async #handle(request: Request): Promise<Response> {
    if (this.outage !== undefined) return new Response("down", { status: this.outage });
    const owner = this.#tokens.get(request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "");
    if (request.url === "https://api.fastmail.com/jmap/session") {
      this.calls.push("session");
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      const capabilities = owner.capabilities ?? ["urn:ietf:params:jmap:core", MAIL];
      return json({
        username: owner.username,
        capabilities: Object.fromEntries(capabilities.map(name => [name, {}])),
        accounts: { [owner.accountId]: {
          name: owner.username, isReadOnly: this.readOnly,
          accountCapabilities: capabilities.includes(SUBMISSION) ? { [SUBMISSION]: { maxDelayedSend: 44236800 } } : {},
        } },
        primaryAccounts: {
          ...(capabilities.includes(MAIL) ? { [MAIL]: owner.accountId } : {}),
          ...(capabilities.includes(CONTACTS) ? { [CONTACTS]: owner.contactsAccountId ?? owner.accountId } : {}),
        },
        apiUrl: API_URL,
        downloadUrl: `${DOWNLOAD}{accountId}/{blobId}/{name}?type={type}`,
        uploadUrl: `${UPLOAD}{accountId}/`,
      });
    }
    if (request.url === API_URL && request.method === "POST") {
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      const body = await request.json<{ methodCalls: [string, Record<string, unknown>, string][] }>();
      const answer = this.#api(owner, body);
      if (this.loseReplyTo !== undefined && body.methodCalls.some(([name]) => name === this.loseReplyTo)) {
        this.loseReplyTo = undefined;
        return new Response("Bad gateway", { status: 502 });
      }
      return json(answer);
    }
    if (request.url.startsWith(UPLOAD) && request.method === "POST") {
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      this.calls.push("upload");
      if (request.url !== `${UPLOAD}${owner.accountId}/`) return new Response("Not found", { status: 404 });
      const bytes = new Uint8Array(await request.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
      const blobId = `G${[...digest].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
      this.blobs.set(blobId, bytes);
      return json({ accountId: owner.accountId, blobId, type: request.headers.get("Content-Type"), size: bytes.byteLength });
    }
    if (request.url.startsWith(DOWNLOAD)) {
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      this.calls.push("download");
      this.onDownload?.();
      const [accountId, blobId] = new URL(request.url).pathname.split("/").slice(3);
      const part = this.store(owner).emails.flatMap(email => email.attachments ?? [])
        .find(attachment => attachment.blobId === blobId);
      const uploaded = this.blobs.get(blobId!);
      if (accountId !== owner.accountId || part === undefined && uploaded === undefined) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(part?.content ?? uploaded ?? "x".repeat(part!.size));
    }
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  }

  #api(owner: FakeAccount, body: { methodCalls: [string, Record<string, unknown>, string][] }) {
    const store = this.store(owner);
    const results = new Map<string, unknown>();
    const methodResponses: unknown[] = [];
    for (const [name, rawArgs, callId] of body.methodCalls) {
      this.calls.push(name);
      const args: Record<string, unknown> = {};
      let unresolved = false;
      for (const [key, value] of Object.entries(rawArgs)) {
        if (key.startsWith("#")) {
          const { resultOf, path } = value as { resultOf: string; path: string };
          // A reference to a call that failed, as Fastmail answers it.
          if (!results.has(resultOf)) unresolved = true;
          else args[key.slice(1)] = pointer(results.get(resultOf), path);
        } else {
          args[key] = value;
        }
      }
      if (unresolved) {
        methodResponses.push(["error", { type: "invalidResultReference" }, callId]);
        continue;
      }
      if (args.accountId !== owner.accountId && !name.startsWith("PushSubscription/")) {
        methodResponses.push(["error", { type: "accountNotFound" }, callId]);
        continue;
      }
      if (name === "ContactCard/changes" && Number(args.sinceState) < store.oldestCardState) {
        methodResponses.push(["error", { type: "cannotCalculateChanges" }, callId]);
        continue;
      }
      if (name === "Email/changes" && Number(args.sinceState) < store.oldestState) {
        methodResponses.push(["error", { type: "cannotCalculateChanges" }, callId]);
        continue;
      }
      const result = name.startsWith("PushSubscription/")
        ? this.#push(store, name, args)
        : this.#method(store, name, args, results);
      if (name === "Email/set" && Object.keys((args.create ?? {}) as object).length > 0) this.#stateChanged(owner, store);
      results.set(callId, result);
      methodResponses.push([name, result, callId]);
      // As Fastmail does, the update a successful send implies answers under the send's call ID.
      if (name === "EmailSubmission/set" && args.onSuccessUpdateEmail) {
        methodResponses.push(["Email/set", { updated: {} }, callId]);
      }
    }
    return { methodResponses };
  }

  #method(store: Store, name: string, args: Record<string, unknown>, results: Map<string, unknown>): unknown {
    const ids = args.ids as string[] | null | undefined;
    switch (name) {
      case "Mailbox/get":
        return {
          list: store.mailboxes.filter(mailbox => !ids || ids.includes(mailbox.id)).map(mailbox => ({
            ...mailbox,
            totalEmails: store.emails.filter(email => email.mailboxIds.includes(mailbox.id)).length,
            unreadEmails: store.emails.filter(email =>
              email.mailboxIds.includes(mailbox.id) && !email.keywords?.includes("$seen")).length,
          })),
        };
      case "Email/query": {
        this.filters.push(args.filter);
        let matches = store.emails.filter(email => this.#matches(email, args.filter))
          .toSorted((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        if (args.collapseThreads) {
          const seen = new Set<string>();
          matches = matches.filter(email => !seen.has(email.threadId) && seen.add(email.threadId));
        }
        const position = (args.position as number | undefined) ?? 0;
        const limit = (args.limit as number | undefined) ?? matches.length;
        return {
          ids: matches.slice(position, position + limit).map(email => email.id),
          ...args.calculateTotal ? { total: matches.length } : {},
        };
      }
      case "Email/changes": {
        const since = Number(args.sinceState);
        const created = store.emails.filter(email => (email.createdState ?? 0) > since)
          .toSorted((a, b) => a.createdState! - b.createdState!);
        const taken = created.slice(0, (args.maxChanges as number | undefined) ?? created.length);
        const hasMoreChanges = taken.length < created.length;
        return {
          oldState: String(since),
          newState: String(hasMoreChanges ? taken.at(-1)!.createdState : store.state),
          hasMoreChanges, created: taken.map(email => email.id), updated: [], destroyed: [],
        };
      }
      case "Email/get": {
        const found = (ids ?? []).flatMap(id => store.emails.find(email => email.id === id) ?? []);
        return {
          state: String(store.state),
          list: found.map(email => this.#emailObject(email, args.properties as string[])),
          notFound: (ids ?? []).filter(id => !found.some(email => email.id === id)),
        };
      }
      case "Thread/get":
        return {
          list: [...new Set(ids ?? [])].flatMap(id => {
            const members = store.emails.filter(email => email.threadId === id)
              .toSorted((a, b) => a.receivedAt.localeCompare(b.receivedAt));
            return members.length === 0 ? [] : [{ id, emailIds: members.map(email => email.id) }];
          }),
        };
      case "Email/set": {
        const created: Record<string, { id: string }> = {};
        const notCreated: Record<string, { type: string }> = {};
        for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, Record<string, unknown>>)) {
          created[key] = { id: this.#create(store, value) };
        }
        const notUpdated = this.#update(store, (args.update ?? {}) as Record<string, Record<string, unknown>>);
        const destroyed: string[] = [];
        const notDestroyed: Record<string, { type: string }> = {};
        for (const id of (args.destroy ?? []) as string[]) {
          if (store.emails.some(email => email.id === id)) {
            store.emails = store.emails.filter(email => email.id !== id);
            destroyed.push(id);
          } else {
            notDestroyed[id] = { type: "notFound" };
          }
        }
        return { created, notCreated, notUpdated, destroyed, notDestroyed };
      }
      case "EmailSubmission/set": {
        const created: Record<string, { id: string }> = {};
        const notCreated: Record<string, { type: string }> = {};
        const updates: Record<string, Record<string, unknown>> = {};
        for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, FakeSubmission>)) {
          let emailId = value.emailId;
          if (emailId.startsWith("#")) {
            const made = [...results.values()].flatMap(result =>
              (result as { created?: Record<string, { id: string }> }).created?.[emailId.slice(1)] ?? []);
            emailId = made[0]?.id ?? emailId;
          }
          const index = Number(value.identityId.replace(/^id/, ""));
          if (!/^id\d+$/.test(value.identityId) || store.identities[index] === undefined
            || !store.emails.some(email => email.id === emailId)) {
            notCreated[key] = { type: "invalidProperties" };
            continue;
          }
          this.submissions.push({ ...value, emailId });
          created[key] = { id: `sub-${this.submissions.length}` };
          const patch = (args.onSuccessUpdateEmail as Record<string, Record<string, unknown>> | undefined)?.[`#${key}`];
          if (patch) updates[emailId] = patch;
        }
        this.#update(store, updates);
        return { created, notCreated };
      }
      case "Mailbox/set": {
        const created: Record<string, { id: string }> = {};
        const notUpdated: Record<string, { type: string }> = {};
        const notDestroyed: Record<string, { type: string }> = {};
        for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, { name: string; parentId: string | null }>)) {
          const id = `mb-new-${this.#nextMailbox++}`;
          store.mailboxes.push({ id, name: value.name, parentId: value.parentId, role: null });
          created[key] = { id };
        }
        for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, { name: string }>)) {
          const mailbox = store.mailboxes.find(each => each.id === id);
          if (mailbox === undefined) notUpdated[id] = { type: "notFound" };
          else mailbox.name = patch.name;
        }
        for (const id of (args.destroy ?? []) as string[]) {
          if (args.onDestroyRemoveEmails !== false) throw new Error("The fake only destroys folders keeping their mail.");
          if (store.emails.some(email => email.mailboxIds.includes(id))) notDestroyed[id] = { type: "mailboxHasEmail" };
          else store.mailboxes = store.mailboxes.filter(mailbox => mailbox.id !== id);
        }
        return { created, notUpdated, notDestroyed };
      }
      case "Identity/get":
        return { list: store.identities.map((identity, index) => ({ id: `id${index}`, ...identity })) };
      case "AddressBook/get":
        return { list: [{
          id: "ab-personal", name: "Personal", isDefault: true, isSubscribed: true,
          myRights: { mayRead: true, mayWrite: !store.cardsReadOnly, mayDelete: false, mayShare: false },
        }] };
      case "ContactCard/get": {
        const found = ids === null || ids === undefined ? store.cards : ids.flatMap(id => store.cards.find(card => card.id === id) ?? []);
        return {
          state: String(store.cardState), list: structuredClone(found),
          notFound: (ids ?? []).filter(id => !found.some(card => card.id === id)),
        };
      }
      case "ContactCard/query": {
        const filter = (args.filter ?? {}) as { uid?: string; kind?: string };
        const matches = store.cards.filter(card => (filter.uid === undefined || card.uid === filter.uid)
          && (filter.kind === undefined || (card.kind ?? "individual") === filter.kind));
        const limit = (args.limit as number | undefined) ?? matches.length;
        return { ids: matches.slice(0, limit).map(card => card.id), ...(args.calculateTotal ? { total: matches.length } : {}) };
      }
      case "ContactCard/changes": {
        const since = Number(args.sinceState);
        const log = store.cardLog.filter(entry => entry.state > since);
        const taken = log.slice(0, (args.maxChanges as number | undefined) ?? log.length);
        const hasMoreChanges = taken.length < log.length;
        const pick = (change: string) => [...new Set(taken.filter(entry => entry.change === change).map(entry => entry.id))];
        return {
          oldState: String(since), newState: String(hasMoreChanges ? taken.at(-1)!.state : store.cardState), hasMoreChanges,
          created: pick("created"), updated: pick("updated"), destroyed: pick("destroyed"),
        };
      }
      case "ContactCard/set":
        return this.#setCards(store, args);
      default:
        throw new Error(`The fake has no ${name}.`);
    }
  }

  /** `ContactCard/set` (RFC 9610 §3.5): whole cards created, patched by JSON pointer, destroyed. */
  #setCards(store: Store, args: Record<string, unknown>): unknown {
    const log = (id: string, change: "created" | "updated" | "destroyed") =>
      store.cardLog.push({ state: ++store.cardState, id, change });
    const created: Record<string, { id: string }> = {};
    const notCreated: Record<string, { type: string }> = {};
    const notUpdated: Record<string, { type: string }> = {};
    const notDestroyed: Record<string, { type: string }> = {};
    for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, FakeCard>)) {
      if (store.cardsReadOnly) {
        notCreated[key] = { type: "forbidden" };
      } else if (!value.uid || store.cards.some(card => card.uid === value.uid)) {
        notCreated[key] = { type: "invalidProperties" };
      } else {
        const id = `card-${this.#nextCard++}`;
        store.cards.push({ ...structuredClone(value), id });
        created[key] = { id };
        log(id, "created");
      }
    }
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
      const card = store.cards.find(each => each.id === id);
      if (card === undefined) {
        notUpdated[id] = { type: "notFound" };
        continue;
      }
      for (const [path, value] of Object.entries(patch)) {
        const keys = path.split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
        let target = card as Record<string, unknown>;
        for (const key of keys.slice(0, -1)) target = (target[key] ??= {}) as Record<string, unknown>;
        if (value === null) delete target[keys.at(-1)!];
        else target[keys.at(-1)!] = structuredClone(value);
      }
      log(id, "updated");
    }
    for (const id of (args.destroy ?? []) as string[]) {
      if (store.cards.some(card => card.id === id)) {
        store.cards = store.cards.filter(card => card.id !== id);
        log(id, "destroyed");
      } else {
        notDestroyed[id] = { type: "notFound" };
      }
    }
    return { created, notCreated, updated: {}, notUpdated, destroyed: [], notDestroyed };
  }

  /** `PushSubscription/get` and `/set` (RFC 8620 §7.2), which name no account. */
  #push(store: Store, name: string, args: Record<string, unknown>): unknown {
    const ids = args.ids as string[] | null | undefined;
    if (name === "PushSubscription/get") {
      const found = store.pushSubscriptions.filter(each => !ids || ids.includes(each.id));
      return {
        list: found.map(({ id, url, types }) => ({ id, url, types })),
        notFound: (ids ?? []).filter(id => !found.some(each => each.id === id)),
      };
    }
    if (name !== "PushSubscription/set") throw new Error(`The fake has no ${name}.`);
    const created: Record<string, { id: string }> = {};
    const notCreated: Record<string, { type: string }> = {};
    for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, Omit<FakePushSubscription, "id">>)) {
      if (!value.keys) {
        notCreated[key] = { type: "invalidProperties" };
        continue;
      }
      const subscription: FakePushSubscription = {
        id: `ps-${this.#nextPush++}`, url: value.url, types: value.types, keys: value.keys,
        verificationCode: crypto.randomUUID(), verified: false,
      };
      store.pushSubscriptions.push(subscription);
      created[key] = { id: subscription.id };
      this.pushes.push({ url: subscription.url, keys: subscription.keys, payload: {
        "@type": "PushVerification", pushSubscriptionId: subscription.id, verificationCode: subscription.verificationCode,
      } });
    }
    const updated: Record<string, null> = {};
    const notUpdated: Record<string, { type: string }> = {};
    for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, { verificationCode?: string }>)) {
      const subscription = store.pushSubscriptions.find(each => each.id === id);
      if (subscription === undefined || patch.verificationCode !== subscription.verificationCode) {
        notUpdated[id] = { type: "invalidProperties" };
      } else {
        subscription.verified = true;
        updated[id] = null;
      }
    }
    const destroyed: string[] = [];
    for (const id of (args.destroy ?? []) as string[]) {
      if (store.pushSubscriptions.some(each => each.id === id)) destroyed.push(id);
      store.pushSubscriptions = store.pushSubscriptions.filter(each => each.id !== id);
    }
    return { created, notCreated, updated, notUpdated, destroyed };
  }

  /** Applies `Email/set` updates, returning the ones refused. */
  #update(store: Store, update: Record<string, Record<string, unknown>>): Record<string, { type: string }> {
    const notUpdated: Record<string, { type: string }> = {};
    for (const [id, patch] of Object.entries(update)) {
      const email = store.emails.find(each => each.id === id);
      if (email === undefined) {
        notUpdated[id] = { type: "notFound" };
        continue;
      }
      const mailboxes = new Set(email.mailboxIds);
      const keywords = new Set(email.keywords ?? []);
      for (const [path, value] of Object.entries(patch)) {
        if (path === "mailboxIds") {
          mailboxes.clear();
          for (const each of Object.keys(value as object)) mailboxes.add(each);
          continue;
        }
        const [property, key] = path.split("/");
        const target = property === "mailboxIds" ? mailboxes : keywords;
        if (value === true) target.add(key!);
        else target.delete(key!);
      }
      if ([...mailboxes].some(each => !store.mailboxes.some(mailbox => mailbox.id === each))) {
        notUpdated[id] = { type: "invalidProperties" };
        continue;
      }
      email.mailboxIds = [...mailboxes];
      email.keywords = [...keywords];
    }
    return notUpdated;
  }

  /** Creates a message from an `Email/set` create, as Fastmail stores it. */
  #create(store: Store, value: Record<string, unknown>): string {
    const id = `e-new-${this.#nextEmail++}`;
    const list = (key: string) => ((value[key] ?? []) as { email: string }[]).map(each => each.email);
    type Part = { type: string; partId?: string; blobId?: string; name?: string; disposition?: string; cid?: string; subParts?: Part[] };
    const leaves: Part[] = [];
    const walk = (part: Part) => part.subParts ? part.subParts.forEach(walk) : leaves.push(part);
    walk(value.bodyStructure as Part);
    const values = value.bodyValues as Record<string, { value: string }>;
    const inReplyTo = value.inReplyTo as string[] | undefined;
    const parent = inReplyTo && store.emails.find(email => email.messageId === inReplyTo[0]);
    const attachments = leaves.filter(part => part.blobId).map((part, index) => {
      const known = store.emails.flatMap(email => email.attachments ?? []).find(each => each.blobId === part.blobId);
      const uploaded = this.blobs.get(part.blobId!);
      if (known === undefined && uploaded === undefined) throw new Error(`The fake has no blob ${part.blobId}.`);
      return {
        partId: `p${index + 1}`, blobId: part.blobId!, name: part.name ?? null, type: part.type,
        size: uploaded?.byteLength ?? known!.size, disposition: (part.disposition ?? "attachment") as "attachment" | "inline",
        cid: part.cid ?? null, ...(uploaded ? { content: uploaded } : known?.content ? { content: known.content } : {}),
      };
    });
    store.emails.push({
      id, threadId: parent ? parent.threadId : `t-new-${id}`, createdState: ++store.state,
      mailboxIds: Object.keys(value.mailboxIds as object),
      keywords: Object.keys((value.keywords ?? {}) as object),
      from: list("from")[0] ?? "", to: list("to"), cc: list("cc"), bcc: list("bcc"), replyTo: list("replyTo"),
      messageId: (value.messageId as string[] | undefined)?.[0], inReplyTo, references: value.references as string[] | undefined,
      subject: (value.subject as string | undefined) ?? "",
      receivedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      ...(leaves.some(part => part.partId === "text") ? { text: values.text?.value } : {}),
      ...(leaves.some(part => part.partId === "html") ? { html: values.html?.value } : {}),
      attachments,
    });
    return id;
  }

  #matches(email: FakeEmail, filter: unknown): boolean {
    if (filter === null || filter === undefined) return true;
    const condition = filter as Record<string, unknown>;
    if (condition.operator === "AND") {
      return (condition.conditions as unknown[]).every(inner => this.#matches(email, inner));
    }
    if (condition.operator === "OR") {
      return (condition.conditions as unknown[]).some(inner => this.#matches(email, inner));
    }
    if (condition.operator === "NOT") {
      return !(condition.conditions as unknown[]).some(inner => this.#matches(email, inner));
    }
    const indexed = !this.unindexed.has(email.id);
    return Object.entries(condition).every(([key, value]) => {
      switch (key) {
        case "inMailbox": return email.mailboxIds.includes(value as string);
        case "inMailboxOtherThan": return email.mailboxIds.some(id => !(value as string[]).includes(id));
        case "after": return email.receivedAt >= (value as string);
        case "before": return email.receivedAt < (value as string);
        case "hasKeyword": return email.keywords?.includes(value as string) === true;
        case "notKeyword": return email.keywords?.includes(value as string) !== true;
        case "hasAttachment": return (email.attachments?.length ?? 0) > 0 === value;
        case "minSize": return (email.text ?? "").length + 500 >= (value as number);
        case "maxSize": return (email.text ?? "").length + 500 < (value as number);
        case "from": return indexed && words(email.from, value);
        case "to": return indexed && words((email.to ?? []).join(" "), value);
        case "cc": return indexed && words((email.cc ?? []).join(" "), value);
        case "bcc": return indexed && words((email.bcc ?? []).join(" "), value);
        case "subject": return indexed && words(email.subject, value);
        case "text": return indexed && words(`${email.from} ${email.subject} ${email.text ?? ""}`, value);
        case "body": return indexed && words(email.text ?? "", value);
        case "header": {
          const [header, wanted] = value as [string, string?];
          if (header.toLowerCase() === "message-id") {
            return email.messageId !== undefined && email.messageId === wanted?.replace(/^<|>$/g, "");
          }
          const found = (email.headers ?? []).filter(each => each.name.toLowerCase() === header.toLowerCase());
          return indexed && found.length > 0 && (wanted === undefined || found.some(each => words(each.value, wanted)));
        }
        default: throw new Error(`The fake can't filter on ${key}.`);
      }
    });
  }

  #emailObject(email: FakeEmail, properties: string[]): Record<string, unknown> {
    const parts = { text: { partId: "t", type: "text/plain" }, html: { partId: "h", type: "text/html" } };
    const full: Record<string, unknown> = {
      id: email.id,
      threadId: email.threadId,
      mailboxIds: Object.fromEntries(email.mailboxIds.map(id => [id, true])),
      from: [address(email.from)],
      to: (email.to ?? []).map(address),
      cc: (email.cc ?? []).map(address),
      bcc: (email.bcc ?? []).map(address),
      replyTo: email.replyTo?.length ? email.replyTo.map(address) : null,
      messageId: email.messageId === undefined ? null : [email.messageId],
      inReplyTo: email.inReplyTo ?? null,
      references: email.references ?? null,
      subject: email.subject,
      receivedAt: email.receivedAt,
      sentAt: email.receivedAt.replace("Z", "+00:00"),
      preview: (email.text ?? "").slice(0, 256),
      size: (email.text ?? "").length + 500,
      keywords: Object.fromEntries((email.keywords ?? []).map(keyword => [keyword, true])),
      hasAttachment: (email.attachments?.length ?? 0) > 0,
      headers: email.headers ?? [{ name: "Subject", value: ` ${email.subject}` }],
      // As JMAP does, each body list falls back to the other kind when a message has only one.
      textBody: email.text !== undefined ? [parts.text] : email.html !== undefined ? [parts.html] : [],
      htmlBody: email.html !== undefined ? [parts.html] : email.text !== undefined ? [parts.text] : [],
      bodyValues: {
        ...(email.text !== undefined ? { t: { value: email.text } } : {}),
        ...(email.html !== undefined ? { h: { value: email.html } } : {}),
      },
      attachments: email.attachments ?? [],
    };
    return Object.fromEntries(properties.map(property => [property, full[property]]));
  }
}

const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), char => char.charCodeAt(0));

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: string | Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const infoBytes = typeof info === "string" ? new TextEncoder().encode(info) : info;
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: infoBytes }, key, bytes * 8));
}

/** Encrypts a push to `keys` as Fastmail does: one `aes128gcm` record (RFC 8291 §3.4). */
export async function encryptPush(keys: { p256dh: string; auth: string }, plaintext: Uint8Array): Promise<Uint8Array> {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const sender = await crypto.subtle.generateKey(curve, true, ["deriveBits"]) as CryptoKeyPair;
  const senderPublic = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey) as ArrayBuffer);
  const receiverPublic = fromBase64url(keys.p256dh);
  const receiver = await crypto.subtle.importKey("raw", receiverPublic, curve, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: receiver } as unknown as SubtleCryptoDeriveKeyAlgorithm, sender.privateKey, 256));
  const info = new Uint8Array([...new TextEncoder().encode("WebPush: info\0"), ...receiverPublic, ...senderPublic]);
  const ikm = await hkdf(fromBase64url(keys.auth), shared, info, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16);
  const nonce = await hkdf(salt, ikm, "Content-Encoding: nonce\0", 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key,
    new Uint8Array([...plaintext, 2])));
  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = senderPublic.length;
  return new Uint8Array([...header, ...senderPublic, ...ciphertext]);
}

