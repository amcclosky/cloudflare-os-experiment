// Fastmail, faked at the `fetch` boundary for the workerd suite. Installed with `vi.stubGlobal`,
// which reaches the gatekeeper because the tests, TestHooks and the Durable Objects all run in one
// isolate. The JMAP session answers for the tokens a test registers and refuses every other one
// with 401, as Fastmail does. The API runs the method calls this gatekeeper makes, back-references
// included, against an in-memory mailbox per account; anything else fails the test.

import { vi } from "vitest";

export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";

export type FakeAccount = { username: string; accountId: string; capabilities?: string[] };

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
};

export type FakeIdentity = { email: string; name?: string; replyTo?: { email: string }[]; bcc?: { email: string }[] };

/** A send Fastmail accepted, as `EmailSubmission/set` was asked for it. */
export type FakeSubmission = {
  identityId: string; emailId: string;
  envelope: { mailFrom: { email: string; parameters: Record<string, string> | null }; rcptTo: { email: string }[] };
};

type Store = { mailboxes: FakeMailbox[]; emails: FakeEmail[]; identities: FakeIdentity[] };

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
  /** Every API method called, in order, and every download. */
  readonly calls: string[] = [];
  /** Runs as each download is asked for, before it is answered. */
  onDownload?: () => void;
  /** The filter each Email/query received. */
  readonly filters: unknown[] = [];
  /** Whether the session reports the mail account read only, as a read-only token's might. */
  readOnly = false;
  /** Every send accepted, in order. */
  readonly submissions: FakeSubmission[] = [];
  /** Uploaded blobs by ID, which Fastmail names by their content. */
  readonly blobs = new Map<string, Uint8Array>();
  #nextMailbox = 1;
  #nextEmail = 1;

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
      store = { mailboxes: standardMailboxes(), emails: [], identities: [] };
      this.#stores.set(owner.accountId, store);
    }
    return store;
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
        primaryAccounts: capabilities.includes(MAIL) ? { [MAIL]: owner.accountId } : {},
        apiUrl: API_URL,
        downloadUrl: `${DOWNLOAD}{accountId}/{blobId}/{name}?type={type}`,
        uploadUrl: `${UPLOAD}{accountId}/`,
      });
    }
    if (request.url === API_URL && request.method === "POST") {
      if (owner === undefined) return new Response("Unauthorized", { status: 401 });
      return json(this.#api(owner, await request.json()));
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
      for (const [key, value] of Object.entries(rawArgs)) {
        if (key.startsWith("#")) {
          const { resultOf, path } = value as { resultOf: string; path: string };
          args[key.slice(1)] = pointer(results.get(resultOf), path);
        } else {
          args[key] = value;
        }
      }
      if (args.accountId !== owner.accountId) {
        methodResponses.push(["error", { type: "accountNotFound" }, callId]);
        continue;
      }
      const result = this.#method(store, name, args, results);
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
        return { ids: matches.slice(position, position + limit).map(email => email.id) };
      }
      case "Email/get": {
        const found = (ids ?? []).flatMap(id => store.emails.find(email => email.id === id) ?? []);
        return {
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
      default:
        throw new Error(`The fake has no ${name}.`);
    }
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
      id, threadId: parent ? parent.threadId : `t-new-${id}`,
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
    return Object.entries(condition).every(([key, value]) => {
      switch (key) {
        case "inMailbox": return email.mailboxIds.includes(value as string);
        case "inMailboxOtherThan": return email.mailboxIds.some(id => !(value as string[]).includes(id));
        case "after": return email.receivedAt >= (value as string);
        case "before": return email.receivedAt < (value as string);
        case "hasKeyword": return email.keywords?.includes(value as string) === true;
        case "notKeyword": return email.keywords?.includes(value as string) !== true;
        case "hasAttachment": return (email.attachments?.length ?? 0) > 0 === value;
        case "from": return words(email.from, value);
        case "subject": return words(email.subject, value);
        case "text": return words(`${email.from} ${email.subject} ${email.text ?? ""}`, value);
        case "body": return words(email.text ?? "", value);
        case "header": {
          const [header, wanted] = value as [string, string];
          if (header.toLowerCase() !== "message-id") throw new Error(`The fake can't filter on header ${header}.`);
          return email.messageId !== undefined && email.messageId === wanted.replace(/^<|>$/g, "");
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
