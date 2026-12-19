// What a binding keeps of the drafts and mail it composes, in its own facet storage.
//
// JMAP messages can't be changed, so every edit of a draft replaces its message. A draft's ID is
// therefore the gatekeeper's own: the Fastmail ID of the message it was first seen as, or
// `new-draft-<n>` for one this binding started, mapped to whichever message holds it now. A sent
// message is known by the Message-ID its letter carries until Fastmail has delivered it.

/** The keyspace this module owns in the facet's KV storage. */
type OutboxKv = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): boolean;
  list<T>(options: { prefix: string }): Iterable<[string, T]>;
};

/**
 * What a draft's message can't carry and the gatekeeper needs of it: the message it answers, a
 * forward's note above the quoted original, and the keys its attachments are known by.
 */
export type DraftExtras = {
  source: { kind: "reply" | "forward"; emailId: string; threadId: string } | null;
  note: { text: string; html: string | null } | null;
  /** Each attachment's key, by the blob Fastmail holds it as. */
  keys: Record<string, string>;
  /** The blobs of a forwarded original's attachments, which can't be removed. */
  forwarded: string[];
};

/** What a binding keeps of a draft it started or changed. */
type DraftRecord = {
  /** The message that holds the draft now, or null until its create applies. */
  emailId: string | null;
  /** The folder of the connection that started it from a message there, or null. */
  folderId: string | null;
  /** Absent until the draft's message was written by this binding. */
  extras?: DraftExtras;
};

const PROVISIONAL_DRAFT = /^new-draft-\d+$/;

/** Whether `id` is a draft this binding started whose create has not applied yet, or once did. */
export function isProvisionalDraft(id: string): boolean {
  return PROVISIONAL_DRAFT.test(id);
}

export class Outbox {
  readonly #kv: OutboxKv;

  constructor(kv: OutboxKv) {
    this.#kv = kv;
  }

  /** A new draft's ID, for a draft started by `folderId`'s connection (null for the whole mailbox). */
  startDraft(folderId: string | null): string {
    const sequence = this.#kv.get<number>("outbox:seq") ?? 1;
    this.#kv.put("outbox:seq", sequence + 1);
    const id = `new-draft-${sequence}`;
    this.#kv.put(`outbox:draft:${id}`, { emailId: null, folderId } satisfies DraftRecord);
    return id;
  }

  /** Remembers that a folder connection started or edited `draftId`, so its listing shows it. */
  adoptDraft(draftId: string, folderId: string | null): void {
    if (this.#kv.get(`outbox:draft:${draftId}`) !== undefined) return;
    this.#kv.put(`outbox:draft:${draftId}`, { emailId: draftId, folderId } satisfies DraftRecord);
  }

  /** The message that holds `draftId` now, or null for a started draft not created yet. */
  current(draftId: string): string | null {
    const record = this.#kv.get<DraftRecord>(`outbox:draft:${draftId}`);
    if (record !== undefined) return record.emailId;
    return isProvisionalDraft(draftId) ? null : draftId;
  }

  /** The draft `emailId` holds. */
  draftOf(emailId: string): string {
    return this.#kv.get<string>(`outbox:message:${emailId}`) ?? emailId;
  }

  /** The folder whose connection started `draftId`, or null. */
  folderOf(draftId: string): string | null {
    return this.#kv.get<DraftRecord>(`outbox:draft:${draftId}`)?.folderId ?? null;
  }

  /** What this binding last wrote of `draftId` that its message can't carry, if it wrote it. */
  extras(draftId: string): DraftExtras | undefined {
    return this.#kv.get<DraftRecord>(`outbox:draft:${draftId}`)?.extras;
  }

  /** Records that `emailId` holds `draftId` now, written with `extras`. */
  moveDraft(draftId: string, emailId: string, extras: DraftExtras): void {
    const record = this.#kv.get<DraftRecord>(`outbox:draft:${draftId}`);
    if (record?.emailId && record.emailId !== emailId) this.#kv.delete(`outbox:message:${record.emailId}`);
    this.#kv.put(`outbox:draft:${draftId}`,
      { emailId, folderId: record?.folderId ?? null, extras } satisfies DraftRecord);
    if (emailId !== draftId) this.#kv.put(`outbox:message:${emailId}`, draftId);
  }

  /** Forgets a draft that was deleted or sent. */
  forgetDraft(draftId: string): void {
    const record = this.#kv.get<DraftRecord>(`outbox:draft:${draftId}`);
    if (record?.emailId) this.#kv.delete(`outbox:message:${record.emailId}`);
    this.#kv.delete(`outbox:draft:${draftId}`);
  }

  /** Every draft a folder connection started or edited. */
  draftsOf(folderId: string): string[] {
    const drafts: string[] = [];
    for (const [key, record] of this.#kv.list<DraftRecord>({ prefix: "outbox:draft:" })) {
      if (record.folderId === folderId) drafts.push(key.slice("outbox:draft:".length));
    }
    return drafts;
  }

  /** Records that this binding sent a message with `messageId`. */
  sending(messageId: string): void {
    this.#kv.put(`outbox:sent:${messageId}`, { emailId: null });
  }

  /** Records the Fastmail message a send became. */
  delivered(messageId: string, emailId: string): void {
    this.#kv.put(`outbox:sent:${messageId}`, { emailId });
  }

  /**
   * What became of a message this binding sent: its Fastmail ID once delivered, null while not,
   * or undefined for a Message-ID it never sent.
   */
  sent(messageId: string): string | null | undefined {
    return this.#kv.get<{ emailId: string | null }>(`outbox:sent:${messageId}`)?.emailId;
  }
}
