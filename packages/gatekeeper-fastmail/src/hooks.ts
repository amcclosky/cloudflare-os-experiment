// New-mail hooks: `subscribeNewEmails()` binds a `FastmailHookController`, and once the user
// enables it, the connection's `FastmailHookDriver` finds new mail and delivers it.
//
// One driver per connection, named by its account Durable Object's ID, reads with that connection's
// own token. It learns of new mail from `Email/changes`: polled every minute, or, where the
// deployment sets `FASTMAIL_HOOK_DELIVERY` to `push`, prompted by Fastmail's encrypted pushes to a
// JMAP `PushSubscription` (see `webpush.ts`), with an hourly poll for any push lost. It queues each
// new message for every hook that watches for it, and delivers it through the hook's delivery
// stub: the connection's facet, which decides whether the connection would list the message and
// builds the capability the hook receives. As upstream's Gmail controller is, the controller is a
// loopback entrypoint, so that removing a connection, which deletes the facet, still reaches it.

import { DurableObject, RpcTarget, WorkerEntrypoint, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { HookDeliveryQueue, disposeStubs } from "@gadgets/gatekeeper-kit/hook-delivery-queue";
import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import type {
  ApprovalQueue, BranchView, HookController, HookInitiator, HookTargetMetadata,
} from "@gadgets/workshop-shared/gatekeeper";
import { getBaseUrl } from "./connect.js";
import { JmapConnection } from "./connection.js";
import { UNDELIVERED_ROLES } from "./folders.js";
import { JmapError, type JmapCall } from "./jmap.js";
import {
  checkWords, parseSearch, resolveSearch, settle, type SearchFolder, type WordCheck,
} from "./search.js";
import type { FastmailEmailEntry } from "./types.js";
import { MAX_PUSH_BYTES, decryptPush, generatePushKeys, type PushKeys } from "./webpush.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** How often new mail is looked for without pushes, or while Fastmail hasn't verified one. */
const POLL_INTERVAL_MS = MINUTE_MS;
/** How often new mail is looked for while pushes arrive: only what a lost push missed. */
const PUSHED_POLL_INTERVAL_MS = HOUR_MS;
/**
 * When a search hook asks Fastmail again about a new message its words didn't match, after it
 * was first asked: Fastmail's search index may not have new mail yet.
 */
const RECHECK_AFTER_MS = [30_000, 2 * MINUTE_MS, 10 * MINUTE_MS];
/** A push subscription Fastmail hasn't verified in this long is made again. */
const PUSH_VERIFY_TIMEOUT_MS = HOUR_MS;
/** Changes one poll reads; a poll that leaves more polls again at once. */
const MAX_CHANGES = 256;

/** A hook's target: a gadget's `FastmailEmailHook`. */
export type FastmailEmailHookTarget = RpcTarget & {
  receiveEmail(entry: FastmailEmailEntry): Promise<void>;
};

/**
 * Where a hook delivers, sealed into its delivery stub by the facet's `ctx.restore()`: one
 * conversation, or (`{}`) what the connection lists.
 */
export type FastmailHookParams = { threadId?: string };

/** What a hook's delivery stub reaches: the connection's facet, narrowed to delivering. */
export interface FastmailHookDelivery extends RpcTarget {
  /**
   * Deliver message `emailId` to one firing of the hook, through the queue and branch
   * `HookInitiator.startHook()` returned, if the connection would list it as new mail the hook
   * watches for; otherwise return without calling the hook. A throw is retried.
   */
  deliver(callback: RpcStub<FastmailEmailHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
    branch: BranchView, emailId: string): Promise<void>;
}

/** What the driver filters new mail by for one hook. Grants nothing: the facet decides. */
export type HookRegistration = {
  /** The connection: its account Durable Object's ID, which names the driver. */
  userObjectId: string;
  /** The folder new mail must arrive in, or null for a conversation hook on a whole mailbox. */
  folderId: string | null;
  /** The conversation new mail must belong to, for a conversation hook. */
  threadId?: string;
  /**
   * A search connection's search, which new mail must match: as the binding's props hold it, with
   * the folder each of its `in:` names was found to be.
   */
  search?: { query: string; folders: Record<string, string> };
};

/** Everything a hook needs once enabled, captured when the facet binds it. */
export type FastmailHookProps = HookRegistration & {
  key: string;
  delivery: RpcStub<FastmailHookDelivery>;
};

/** How this deployment learns of new mail. */
export type HookDeliveryMode = "poll" | "push";

/** `FASTMAIL_HOOK_DELIVERY`: `push`, or `poll` (the default). Anything else polls, and says so. */
export function hookDeliveryMode(env: Cloudflare.Env): HookDeliveryMode {
  const setting = String(env.FASTMAIL_HOOK_DELIVERY ?? "").trim().toLowerCase();
  if (setting === "push") return "push";
  if (setting !== "" && setting !== "poll") {
    console.warn({ event: "fastmail.hooks.mode.unknown", message: "FASTMAIL_HOOK_DELIVERY is neither poll nor push; polling." });
  }
  return "poll";
}

function driver(exports: Cloudflare.Exports, userObjectId: string) {
  return exports.FastmailHookDriver.getByName(userObjectId);
}

@validateRpc()
export class FastmailHookController extends WorkerEntrypoint<Cloudflare.Env, FastmailHookProps>
  implements HookController<FastmailEmailHookTarget> {
  async enable(initiator: Fetcher<HookInitiator<FastmailEmailHookTarget>>,
    _target: HookTargetMetadata): Promise<void> {
    const { key, delivery, ...registration } = this.ctx.props;
    await driver(this.ctx.exports, registration.userObjectId).register(key, registration, {
      // @ts-expect-error Worker RPC's mapped types can't relate a stub taking an ApprovalQueue to itself.
      delivery,
      initiator,
    });
  }

  async disable(): Promise<void> {
    await driver(this.ctx.exports, this.ctx.props.userObjectId).unregister(this.ctx.props.key);
  }
}

/** Whether `email`, as it was created, is new mail `registration` watches for. */
export function watches(
  registration: Omit<HookRegistration, "userObjectId">, email: CreatedEmail, roles: Map<string, string>,
): boolean {
  if (email.keywords?.$draft === true) return false;
  const folders = Object.keys(email.mailboxIds).filter(id => email.mailboxIds[id]);
  if (folders.some(id => UNDELIVERED_ROLES.includes(roles.get(id) ?? ""))) return false;
  if (registration.threadId !== undefined && registration.threadId !== email.threadId) return false;
  return registration.folderId === null || email.mailboxIds[registration.folderId] === true;
}

// -- Driver ---------------------------------------------------------------------------------

/** What a poll reads of each new message, to choose the hooks it is queued for. */
export type CreatedEmail = {
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords?: Record<string, boolean>;
  receivedAt: string;
  size: number;
  hasAttachment?: boolean;
  from?: { email?: string | null }[] | null;
};

const CREATED_PROPERTIES = ["id", "threadId", "mailboxIds", "keywords", "receivedAt", "size", "hasAttachment", "from"];

/** A new message a search hook asks Fastmail about again, and when. */
type Recheck = { due: number; attempt: number };

/** The stubs stored for one enabled hook. */
type Capabilities = {
  delivery: RpcStub<FastmailHookDelivery>;
  initiator: Fetcher<HookInitiator<FastmailEmailHookTarget>>;
};

/** The same stubs as a delivery calls them: Worker RPC's mapped stub types don't resolve here. */
type Held = Disposable & {
  delivery: Pick<FastmailHookDelivery, "deliver">;
  initiator: { startHook(): Promise<Disposable & Awaited<ReturnType<HookInitiator<FastmailEmailHookTarget>["startHook"]>>> };
};

/**
 * A push subscription made for this driver's hooks. `slot` names it in its URL, so pushes to an
 * earlier one are told apart. `verification` is the code Fastmail sent, which may arrive before
 * the call creating the subscription returns its `id`.
 */
type PushRecord = {
  slot: string;
  keys: PushKeys;
  createdAt: number;
  id?: string;
  verification?: { id: string; code: string };
  verified: boolean;
};

const REGISTRATIONS = "reg:";
const CAPABILITIES = "caps:";
const RECHECKS = "recheck:";

/**
 * One per connection, named by its account Durable Object's ID. Storage: `reg:`/`caps:` per hook,
 * the delivery queue's rows (each message is a Fastmail message ID), `recheck:<hook>:<message>`
 * (a `Recheck`), `userObjectId`, `cursor` (the `Email` state read through), `pollAt` (when to
 * read next), and `push` (a `PushRecord`).
 *
 * Every `await` here opens the input gate, so a write after one re-reads what it depends on.
 */
export class FastmailHookDriver extends DurableObject<Cloudflare.Env> {
  readonly #polling = new SingleFlight();
  readonly #queue = new HookDeliveryQueue<string>(this.ctx.storage.kv, () => {
    console.warn({ event: "fastmail.hooks.delivery.dropped", message: "Dropped a new message after repeated delivery failures." });
  });
  #running?: Promise<void>;

  /**
   * Enable hook `key`, from the mail that arrives after this call: it reads what is new first, so
   * nothing already there reaches the hook.
   * @throws When the connection can't read Fastmail now, so the hook stays disabled.
   */
  async register(key: string, registration: HookRegistration, capabilities: Capabilities): Promise<void> {
    if (key.includes(":")) throw new TypeError("A hook key must not contain ':'.");
    const kv = this.ctx.storage.kv;
    const owner = kv.get<string>("userObjectId");
    if (owner !== undefined && owner !== registration.userObjectId) throw new Error("This hook belongs to another connection.");
    kv.put("userObjectId", registration.userObjectId);
    await this.#poll();
    // Nothing from here on awaits, so no poll comes between reading up to now and the registration.
    const replaced = kv.get<object>(CAPABILITIES + key);
    try {
      this.ctx.storage.transactionSync(() => {
        kv.put(CAPABILITIES + key, capabilities);
        kv.put(REGISTRATIONS + key, registration);
      });
    } finally {
      disposeStubs(replaced);
    }
    if (kv.get("pollAt") === undefined) kv.put("pollAt", Date.now() + POLL_INTERVAL_MS);
    // At once, so that a push subscription is made now.
    await this.#wakeBy(Date.now());
  }

  /** Disable hook `key`: forget it, release its stubs, and end its queued deliveries. */
  async unregister(key: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    disposeStubs(kv.get<object>(CAPABILITIES + key));
    kv.delete(CAPABILITIES + key);
    kv.delete(REGISTRATIONS + key);
    for (const [recheck] of kv.list({ prefix: `${RECHECKS}${key}:` })) kv.delete(recheck);
    this.#queue.cancel(key);
    if (this.#registrations().length === 0) {
      kv.delete("cursor");
      kv.delete("pollAt");
    }
    await this.#reschedule();
  }

  /**
   * Drop every hook, as the connection is disconnected (see `FastmailAccount.revoke()`), deleting
   * the push subscription while the token still works.
   */
  async forgetAll(): Promise<void> {
    const kv = this.ctx.storage.kv;
    for (const [key] of kv.list({ prefix: CAPABILITIES })) disposeStubs(kv.get<object>(key));
    const push = kv.get<PushRecord>("push");
    if (push !== undefined) {
      try {
        await this.#destroyPush(push);
      } catch (error) {
        console.warn({ event: "fastmail.hooks.push.destroy-failed", message: String(error) });
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /**
   * One push Fastmail sent to `slot`: a verification to answer, or a change that may be new mail.
   * A push these keys can't decrypt is ignored: it can only ask for a poll anyway.
   * @returns Whether `slot` is this driver's current subscription.
   */
  async push(slot: string, body: Uint8Array): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const record = kv.get<PushRecord>("push");
    if (record === undefined || record.slot !== slot) return false;
    let message: { "@type"?: unknown; pushSubscriptionId?: unknown; verificationCode?: unknown; changed?: unknown };
    try {
      message = JSON.parse(new TextDecoder().decode(await decryptPush(record.keys, body)));
    } catch {
      console.warn({ event: "fastmail.hooks.push.undecryptable", message: "Ignored a push these keys can't decrypt." });
      return true;
    }
    if (message["@type"] === "PushVerification") {
      const { pushSubscriptionId: id, verificationCode: code } = message;
      if (typeof id !== "string" || typeof code !== "string") return true;
      const current = kv.get<PushRecord>("push");
      if (current?.slot !== slot) return true;
      kv.put<PushRecord>("push", { ...current, verification: { id, code } });
      await this.#verifyPush();
    } else if (message["@type"] === "StateChange") {
      const userObjectId = kv.get<string>("userObjectId");
      if (userObjectId === undefined || this.#registrations().length === 0) return true;
      const accountId = await this.#connection(userObjectId).accountId();
      const changed = (message.changed as Record<string, Record<string, unknown> | undefined> | undefined)?.[accountId];
      if (typeof changed?.Email === "string" && changed.Email !== kv.get("cursor")) {
        kv.put("pollAt", Date.now());
        await this.#wakeBy(Date.now());
      }
    }
    return true;
  }

  /**
   * The driver's one alarm, which #wakeBy() and #reschedule() set for the earliest time any of
   * these is due:
   * - making, verifying again or deleting the push subscription, as the setting and hooks ask;
   * - reading new mail, when a push reported some or the interval is up, and queueing it;
   * - delivering each queued message whose (re)try time has come, and forgetting finished ones.
   */
  async alarm(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const userObjectId = kv.get<string>("userObjectId");
    if (userObjectId === undefined) return;
    try {
      await this.#maintainPush(userObjectId);
    } catch (error) {
      console.warn({ event: "fastmail.hooks.push.failed", message: String(error) });
    }
    const startedPollAt = kv.get<number>("pollAt");
    if (this.#registrations().length > 0 && (startedPollAt ?? 0) <= Date.now()) {
      let next: number;
      try {
        next = await this.#poll() ? Date.now() : Date.now() + this.#interval();
      } catch (error) {
        if (await this.#disconnected(userObjectId)) {
          await this.forgetAll();
          return;
        }
        console.warn({ event: "fastmail.hooks.poll.failed", message: String(error) });
        next = Date.now() + POLL_INTERVAL_MS;
      }
      // A push during the poll set its own time, which must stand.
      if (kv.get("pollAt") === startedPollAt && this.#registrations().length > 0) kv.put("pollAt", next);
    }
    try {
      await this.#recheck(userObjectId);
    } catch (error) {
      console.warn({ event: "fastmail.hooks.recheck.failed", message: String(error) });
    }
    // After the poll, so what it just queued is delivered in this same run.
    await (this.#running ??= this.#queue.run(Date.now(), (key, emailId) => this.#deliver(key, emailId))
      .finally(() => { this.#running = undefined; }));
    await this.#reschedule();
  }

  /**
   * Read the mail created since the cursor, queue each message for the hooks that watch for it,
   * and advance the cursor; with no cursor yet, only set it to now.
   * @returns Whether Fastmail has more changes to read at once.
   */
  #poll(): Promise<boolean> {
    return this.#polling.run("poll", async () => {
      const kv = this.ctx.storage.kv;
      const connection = this.#connection(kv.get<string>("userObjectId")!);
      const cursor = kv.get<string>("cursor");
      if (cursor === undefined) {
        const results = await connection.request(accountId => [["Email/get", { accountId, ids: [], properties: ["id"] }, "s"]]);
        kv.put("cursor", results.get("s")!.state as string);
        return false;
      }
      const push = kv.get<PushRecord>("push");
      const checkPush = push?.verified ? push.id : undefined;
      let results: Map<string, Record<string, unknown>>;
      try {
        results = await connection.request(accountId => [
          ["Email/changes", { accountId, sinceState: cursor, maxChanges: MAX_CHANGES }, "c"],
          ["Email/get", {
            accountId, "#ids": { resultOf: "c", name: "Email/changes", path: "/created" },
            properties: CREATED_PROPERTIES,
          }, "e"],
          ["Mailbox/get", { accountId, ids: null, properties: ["id", "name", "parentId", "role"] }, "m"],
          // Fastmail sets no expiry, but a user can delete a subscription; it is made again if so.
          ...checkPush === undefined ? [] : [["PushSubscription/get", { ids: [checkPush], properties: ["id"] }, "p"] satisfies JmapCall],
        ]);
      } catch (error) {
        if (!(error instanceof JmapError && error.type === "cannotCalculateChanges")) throw error;
        // Mail that arrived in the gap is not delivered.
        console.warn({ event: "fastmail.hooks.changes.lost", message: "Fastmail can't list changes since the cursor; watching from now." });
        kv.delete("cursor");
        return true;
      }
      const changes = results.get("c") as { newState: string; hasMoreChanges?: boolean };
      const created = (results.get("e") as { list: CreatedEmail[] }).list;
      const folders = mailboxFolders(results.get("m")!);
      const roles = new Map(folders.flatMap(folder => folder.role ? [[folder.id, folder.role] as const] : []));
      const candidates: [string, HookRegistration, CreatedEmail][] = [];
      for (const email of created) {
        for (const [key, registration] of this.#registrations()) {
          if (watches(registration, email, roles)) candidates.push([key, registration, email]);
        }
      }
      // Asked before the cursor moves on, so a failure reads these messages again.
      const outcomes = await searchOutcomes(connection, folders, candidates);
      const now = Date.now();
      outcomes.forEach((outcome, index) => {
        const [key, , email] = candidates[index];
        // A hook disabled while Fastmail was asked gets nothing.
        if (outcome === "no" || kv.get(REGISTRATIONS + key) === undefined) return;
        if (outcome === "yes") this.#queue.enqueue(key, email.id, email.id, now);
        else kv.put<Recheck>(`${RECHECKS}${key}:${email.id}`, { due: now + RECHECK_AFTER_MS[0], attempt: 0 });
      });
      kv.put("cursor", changes.newState);
      const gone = (results.get("p") as { notFound?: string[] } | undefined)?.notFound ?? [];
      if (checkPush !== undefined && gone.includes(checkPush) && kv.get<PushRecord>("push")?.id === checkPush) {
        kv.delete("push");
      }
      return changes.hasMoreChanges === true;
    });
  }

  /**
   * Asks Fastmail again, for each new message a search hook's words didn't match whose time has
   * come, whether they match now: queued for the hook if so, asked again later or dropped if not.
   */
  async #recheck(userObjectId: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const due = Array.from(kv.list<Recheck>({ prefix: RECHECKS }), ([name, recheck]) => {
      const [key, emailId] = name.slice(RECHECKS.length).split(":");
      return { name, key: key!, emailId: emailId!, recheck };
    }).filter(each => each.recheck.due <= now);
    if (due.length === 0) return;
    const results = await this.#connection(userObjectId).request(accountId => [
      ["Email/get", { accountId, ids: [...new Set(due.map(each => each.emailId))], properties: CREATED_PROPERTIES }, "e"],
      ["Mailbox/get", { accountId, ids: null, properties: ["id", "name", "parentId", "role"] }, "m"],
    ]);
    const emails = new Map((results.get("e") as { list: CreatedEmail[] }).list.map(email => [email.id, email]));
    const candidates: [string, HookRegistration, CreatedEmail][] = [];
    const names: string[] = [];
    for (const { name, key, emailId } of due) {
      const registration = kv.get<HookRegistration>(REGISTRATIONS + key);
      const email = emails.get(emailId);
      // A message deleted since, or a hook disabled since, ends its rechecks.
      if (registration === undefined || email === undefined) {
        kv.delete(name);
        continue;
      }
      candidates.push([key, registration, email]);
      names.push(name);
    }
    const outcomes = await searchOutcomes(this.#connection(userObjectId), mailboxFolders(results.get("m")!), candidates);
    outcomes.forEach((outcome, index) => {
      const [key, , email] = candidates[index];
      const name = names[index];
      const recheck = kv.get<Recheck>(name);
      if (recheck === undefined || kv.get(REGISTRATIONS + key) === undefined) return;
      const attempt = recheck.attempt + 1;
      if (outcome === "yes") this.#queue.enqueue(key, email.id, email.id, Date.now());
      if (outcome === "unknown" && attempt < RECHECK_AFTER_MS.length) {
        kv.put<Recheck>(name, { due: Date.now() + RECHECK_AFTER_MS[attempt] - RECHECK_AFTER_MS[attempt - 1], attempt });
      } else {
        kv.delete(name);
      }
    });
  }

  /** Make, remake or delete the push subscription, as the setting and the hooks here ask. */
  async #maintainPush(userObjectId: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    const wanted = hookDeliveryMode(this.env) === "push" && this.#registrations().length > 0;
    const current = kv.get<PushRecord>("push");
    if (current !== undefined) {
      const unverified = !current.verified && current.createdAt + PUSH_VERIFY_TIMEOUT_MS <= Date.now();
      if (wanted && !unverified) return;
      if (unverified) {
        console.warn({ event: "fastmail.hooks.push.unverified", message: "Fastmail never verified the push subscription; is the push path reachable past Cloudflare Access?" });
      }
      // Forgotten even if Fastmail can't be told: pushes to its slot are refused from now on.
      kv.delete("push");
      await this.#destroyPush(current);
    }
    if (!wanted) return;
    const record: PushRecord = {
      slot: [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join(""),
      keys: await generatePushKeys(),
      createdAt: Date.now(),
      verified: false,
    };
    // Stored first: Fastmail sends its verification before the create returns.
    kv.put<PushRecord>("push", record);
    const results = await this.#connection(userObjectId).request(() => [["PushSubscription/set", {
      create: { p: {
        deviceClientId: `cloudflare-os-${record.slot}`,
        url: `${getBaseUrl(this.env)}/push/${userObjectId}/${record.slot}`,
        types: ["Email"],
        keys: { p256dh: record.keys.p256dh, auth: record.keys.auth },
      } },
    }, "p"]]);
    const set = results.get("p") as { created?: { p?: { id: string } }; notCreated?: { p?: { type?: string } } };
    const id = set.created?.p?.id;
    if (id === undefined) {
      if (kv.get<PushRecord>("push")?.slot === record.slot) kv.delete("push");
      throw new Error(`Fastmail refused a push subscription (${set.notCreated?.p?.type ?? "unknown"}).`);
    }
    const now = kv.get<PushRecord>("push");
    if (now?.slot !== record.slot) return;
    kv.put<PushRecord>("push", { ...now, id });
    await this.#verifyPush();
  }

  /** Send Fastmail the verification code it pushed, once the subscription's ID is known too. */
  async #verifyPush(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const record = kv.get<PushRecord>("push");
    if (record?.id === undefined || record.verified || record.verification?.id !== record.id) return;
    const { id, code } = record.verification;
    const results = await this.#connection(kv.get<string>("userObjectId")!).request(() => [
      ["PushSubscription/set", { update: { [id]: { verificationCode: code } } }, "v"],
    ]);
    const updated = (results.get("v") as { updated?: Record<string, unknown> }).updated ?? {};
    if (!(id in updated)) throw new Error("Fastmail refused the push subscription's verification code.");
    const now = kv.get<PushRecord>("push");
    if (now?.id === id) kv.put<PushRecord>("push", { ...now, verified: true });
  }

  async #destroyPush(record: PushRecord): Promise<void> {
    const userObjectId = this.ctx.storage.kv.get<string>("userObjectId");
    if (record.id === undefined || userObjectId === undefined) return;
    await this.#connection(userObjectId).request(() => [["PushSubscription/set", { destroy: [record.id!] }, "d"]]);
  }

  async #deliver(key: string, emailId: string): Promise<void> {
    // A disabled hook's rows are finished, and it gets no new ones.
    const capabilities = this.ctx.storage.kv.get<Held & Capabilities>(CAPABILITIES + key);
    if (capabilities === undefined) return;
    try {
      // A refused firing is retried like a failed one, being indistinguishable from a transient
      // failure; disabling the hook ends the retries.
      using firing = await capabilities.initiator.startHook();
      await capabilities.delivery.deliver(
        firing.callback as never, firing.approvalQueue as never, firing.branch, emailId);
    } finally {
      disposeStubs(capabilities);
    }
  }

  #interval(): number {
    const verified = this.ctx.storage.kv.get<PushRecord>("push")?.verified === true;
    return verified && hookDeliveryMode(this.env) === "push" ? PUSHED_POLL_INTERVAL_MS : POLL_INTERVAL_MS;
  }

  /** Whether the connection is gone, so its hooks can never deliver again. */
  async #disconnected(userObjectId: string): Promise<boolean> {
    try {
      return await this.#account(userObjectId).getIdentity() === null;
    } catch {
      return false;
    }
  }

  #account(userObjectId: string) {
    const { FastmailAccount } = this.ctx.exports;
    return FastmailAccount.get(FastmailAccount.idFromString(userObjectId));
  }

  #connection(userObjectId: string): JmapConnection {
    return new JmapConnection(() => this.#account(userObjectId));
  }

  #registrations(): [string, HookRegistration][] {
    return Array.from(this.ctx.storage.kv.list<HookRegistration>({ prefix: REGISTRATIONS }),
      ([key, registration]) => [key.slice(REGISTRATIONS.length), registration]);
  }

  async #wakeBy(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || time < current) await this.ctx.storage.setAlarm(time);
  }

  async #reschedule(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const times: number[] = [];
    const due = this.#queue.nextDue();
    if (due !== undefined) times.push(due);
    for (const [, recheck] of kv.list<Recheck>({ prefix: RECHECKS })) times.push(recheck.due);
    if (this.#registrations().length > 0) times.push(kv.get<number>("pollAt") ?? Date.now());
    // With no hook left, a push subscription is deleted at once.
    else if (kv.get("push") !== undefined) times.push(Date.now());
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }
}

/** The folders a `Mailbox/get` of `id`, `name`, `parentId` and `role` returned. */
function mailboxFolders(response: Record<string, unknown>): SearchFolder[] {
  return (response as { list: Partial<SearchFolder>[] }).list.map(folder => ({
    id: folder.id!, name: folder.name ?? "", parentId: folder.parentId ?? null, role: folder.role ?? null,
  }));
}

/**
 * Whether each new message matches its hook's search: `yes` for a hook with none, `no` when it
 * doesn't, and `unknown` when its words didn't match and Fastmail's index may not have it yet.
 * The index has it if a search for its own sender finds it, which is asked alongside, so a miss
 * on an indexed message is final. Every check goes to Fastmail together.
 */
async function searchOutcomes(
  connection: JmapConnection, folders: readonly SearchFolder[], candidates: readonly [string, HookRegistration, CreatedEmail][],
): Promise<("yes" | "no" | "unknown")[]> {
  const outcomes: ("yes" | "no" | "unknown")[] = [];
  const checks: WordCheck[] = [];
  /** For each check of a search, the candidate's index, and that of its indexing probe if it has one. */
  const asked: { index: number; probe?: number }[] = [];
  const now = Date.now();
  candidates.forEach(([, registration, email], index) => {
    if (registration.search === undefined) {
      outcomes.push("yes");
      return;
    }
    let settled: boolean | Record<string, unknown>;
    try {
      settled = settle(resolveSearch(parseSearch(registration.search.query), registration.search.folders, folders, now), email);
    } catch (error) {
      console.warn({ event: "fastmail.hooks.search.unusable", message: String(error) });
      settled = false;
    }
    if (typeof settled === "boolean") {
      outcomes.push(settled ? "yes" : "no");
      return;
    }
    outcomes.push("unknown");
    checks.push({ id: email.id, receivedAt: email.receivedAt, filter: settled });
    // Without a sender to look for, a miss stays unknown until the rechecks run out.
    const sender = email.from?.find(each => each.email)?.email;
    if (sender) checks.push({ id: email.id, receivedAt: email.receivedAt, filter: { from: sender } });
    asked.push({ index, ...sender ? { probe: checks.length - 1 } : {} });
  });
  if (checks.length === 0) return outcomes;
  const found = await checkWords(calls => connection.request(calls), checks);
  let at = 0;
  for (const { index, probe } of asked) {
    if (found[at]) outcomes[index] = "yes";
    else if (probe !== undefined && found[probe]) outcomes[index] = "no";
    at = (probe ?? at) + 1;
  }
  return outcomes;
}

// -- Push endpoint ------------------------------------------------------------------------------

const DURABLE_OBJECT_ID = /^[0-9a-f]{64}$/;
const SLOT = /^[0-9a-f]{32}$/;

/**
 * Serves `POST <base>/push/<account>/<slot>`, where Fastmail sends a connection's pushes. A push
 * carries no mail, and one these keys didn't encrypt is ignored, so a forged one can at most make
 * the driver read Fastmail with its own token.
 * @returns The response, or `null` for another path.
 */
export async function handlePush(
  req: Request, env: Cloudflare.Env, exports: Cloudflare.Exports,
): Promise<Response | null> {
  const base = new URL(getBaseUrl(env)).pathname.replace(/\/$/, "");
  const url = new URL(req.url);
  if (!url.pathname.startsWith(`${base}/push/`)) return null;
  const [userObjectId, slot, ...rest] = url.pathname.slice(base.length + "/push/".length).split("/");
  if (rest.length > 0 || !DURABLE_OBJECT_ID.test(userObjectId ?? "") || !SLOT.test(slot ?? "")) return null;
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  let body: Uint8Array;
  try {
    body = await readBytesCapped(req, MAX_PUSH_BYTES);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return new Response("Too large", { status: 413 });
    throw error;
  }
  const known = await driver(exports, userObjectId!).push(slot!, body);
  // 404 for a subscription that is gone, so Fastmail stops sending to it.
  return new Response(null, { status: known ? 201 : 404 });
}
