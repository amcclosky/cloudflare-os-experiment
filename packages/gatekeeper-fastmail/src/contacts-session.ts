// The contacts session an agent or Gadget holds, and the copy of the address book it reads.
//
// Every read syncs the binding's copy of the account's cards with `ContactCard/changes`, then
// answers from it with the session's pending changes replayed over it (`foldCards`). The copy holds
// only what Fastmail has, never a pending change, so every branch reads it alike. Searching the
// copy lets a search match the start of a word, as Fastmail's own search box does, where JMAP's
// `text` filter matches whole words only.

import { RpcTarget, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type { ActionSession } from "@gadgets/gatekeeper-kit/actions";
import { ArrayCursor } from "@gadgets/gatekeeper-kit/cursors";
import type { ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { JmapConnection } from "./connection.js";
import {
  applyCardPatch, byName, cardPatch, contactInfo, groupInfo, groupName, isGroup, matchesSearch, newCard,
  newGroupCard, summary, type JmapCard,
} from "./contacts.js";
import {
  foldCards, isProvisionalCard, provisionalContactId, provisionalGroupId,
  type ContactActions, type ContactsHost,
} from "./contacts-actions.js";
import { CONTACTS_CAPABILITY, JmapError } from "./jmap.js";
import { accountSubresourceId } from "./resources.js";
import type {
  Cursor, FastmailContactGroup, FastmailContactInfo, FastmailContactInput, FastmailContactPatch,
  FastmailContactsSession,
} from "./types.js";

const PAGE_SIZE = 50;
/** Cards asked for per `ContactCard/get`, well under any server's `maxObjectsInGet`. */
const GET_CHUNK = 250;

/** Why a connection can't reach contacts, written for the agent and the user. */
export const NO_CONTACTS_MESSAGE = "This Fastmail connection's API token has no access to contacts. "
  + "Reconnect Fastmail with a token that has the Contacts scope.";

const READ_ONLY_MESSAGE = "This Fastmail connection can't change contacts: its token has read-only access to them. "
  + "Reconnect Fastmail with a token that has full Contacts access.";

/** A read the shared type allows without `subresources`; every read here must name them. */
type Observation = ObservationDescription & { subresources: string[] };

type GetResponse = { state: string; list: JmapCard[] };
type ChangesResponse = { newState: string; hasMoreChanges: boolean; created: string[]; updated: string[]; destroyed: string[] };

/**
 * The binding's copy of the account's cards, contacts and groups alike, kept in its storage with
 * the JMAP state it was read at. Not an `RpcTarget`: it never crosses to a caller.
 */
export class ContactBook {
  readonly #kv: SyncKvStorage;
  #syncing?: Promise<void>;

  constructor(kv: SyncKvStorage) {
    this.#kv = kv;
  }

  /** Every card, as Fastmail has them now. */
  async cards(connection: JmapConnection): Promise<Map<string, JmapCard>> {
    // One sync at a time: concurrent ones would write older cards over newer.
    this.#syncing ??= this.#sync(connection).finally(() => { this.#syncing = undefined; });
    await this.#syncing;
    return new Map([...this.#kv.list<JmapCard>({ prefix: "card:" })].map(([, card]) => [card.id, card]));
  }

  async #sync(connection: JmapConnection): Promise<void> {
    let since = this.#kv.get<string>("contacts:state");
    if (since === undefined) return await this.#reload(connection);
    for (;;) {
      let results: Map<string, Record<string, unknown>>;
      try {
        results = await connection.request(accountId => [
          ["ContactCard/changes", { accountId, sinceState: since, maxChanges: GET_CHUNK }, "c"],
          ["ContactCard/get", { accountId, "#ids": { resultOf: "c", name: "ContactCard/changes", path: "/created" } }, "n"],
          ["ContactCard/get", { accountId, "#ids": { resultOf: "c", name: "ContactCard/changes", path: "/updated" } }, "u"],
        ], [CONTACTS_CAPABILITY]);
      } catch (error) {
        // Fastmail no longer keeps changes that far back: read every card afresh.
        if (error instanceof JmapError && error.type === "cannotCalculateChanges") return await this.#reload(connection);
        throw error;
      }
      const changes = results.get("c") as ChangesResponse;
      for (const card of [...(results.get("n") as GetResponse).list, ...(results.get("u") as GetResponse).list]) {
        this.#kv.put(`card:${card.id}`, card);
      }
      for (const id of changes.destroyed) this.#kv.delete(`card:${id}`);
      since = changes.newState;
      this.#kv.put("contacts:state", since);
      if (!changes.hasMoreChanges) return;
    }
  }

  async #reload(connection: JmapConnection): Promise<void> {
    // The state first: a change made while the cards are read is read again at the next sync.
    const first = await connection.request(accountId => [
      ["ContactCard/get", { accountId, ids: [] }, "s"],
      ["ContactCard/query", { accountId }, "q"],
    ], [CONTACTS_CAPABILITY]);
    const state = (first.get("s") as GetResponse).state;
    const ids = (first.get("q") as { ids: string[] }).ids;
    const cards: JmapCard[] = [];
    for (let start = 0; start < ids.length; start += GET_CHUNK) {
      const chunk = ids.slice(start, start + GET_CHUNK);
      const results = await connection.request(accountId => [["ContactCard/get", { accountId, ids: chunk }, "g"]],
        [CONTACTS_CAPABILITY]);
      cards.push(...(results.get("g") as GetResponse).list);
    }
    // Keys gathered first, so the listing isn't changed while it is read.
    const stale = Array.from(this.#kv.list({ prefix: "card:" }), ([key]) => key);
    for (const key of stale) this.#kv.delete(key);
    for (const card of cards) this.#kv.put(`card:${card.id}`, card);
    this.#kv.put("contacts:state", state);
  }
}

/** What a contacts session needs from the binding that opened it. */
export type ContactsOptions = {
  connection: JmapConnection;
  /** The session's approval queue, owned by the session. */
  queue: RpcStub<ApprovalQueue>;
  actions: ActionSession<ContactActions>;
  host: ContactsHost;
  book: ContactBook;
};

/** The address book as the session sees it: Fastmail's cards with its pending changes replayed. */
type Snapshot = {
  cards: Map<string, JmapCard>;
  contacts: FastmailContactInfo[];
  groups: FastmailContactGroup[];
};

/** What every method of one session shares. Not an `RpcTarget`, so it never crosses to the caller. */
class ContactsContext {
  readonly queue: RpcStub<ApprovalQueue>;
  readonly #options: ContactsOptions;

  constructor(options: ContactsOptions) {
    this.queue = options.queue;
    this.#options = options;
  }

  /** A provisional ID as Fastmail's, once its create was applied. */
  resolve(id: string): string {
    return this.#options.host.ids.resolve(id);
  }

  /**
   * The account's own contacts must live in the mail account the connection pinned, which is
   * what every read reports and every observer is checked against.
   * @throws When the token lacks the Contacts scope, or its contacts are another account's.
   */
  async #account(): Promise<{ accountId: string; readOnly: boolean }> {
    const mailbox = await this.#options.connection.run(async (_, session) => session);
    if (mailbox.contactsAccountId === null) throw new Error(NO_CONTACTS_MESSAGE);
    if (mailbox.contactsAccountId !== mailbox.accountId) {
      throw new Error("This Fastmail token's contacts are in a different account from its mail, which this connection doesn't support.");
    }
    return { accountId: mailbox.accountId, readOnly: mailbox.contactsReadOnly };
  }

  async snapshot(): Promise<Snapshot> {
    await this.#account();
    const cards = foldCards(await this.#options.book.cards(this.#options.connection), this.#options.actions.pending(),
      id => this.resolve(id));
    const all = [...cards.values()];
    const groupCards = all.filter(isGroup);
    const personCards = all.filter(card => !isGroup(card));
    const idsByUid = new Map(personCards.map(card => [card.uid, card.id]));
    return {
      cards,
      contacts: personCards.map(card => contactInfo(card, groupCards)).toSorted(byName),
      groups: groupCards.map(card => groupInfo(card, idsByUid))
        .toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    };
  }

  /** The address book new contacts and groups go in: the default one, if the token may write it. */
  async addressBookId(): Promise<string> {
    const results = await this.#options.connection.request(accountId => [["AddressBook/get", { accountId }, "b"]],
      [CONTACTS_CAPABILITY]);
    const books = (results.get("b") as { list: { id: string; isDefault?: boolean; myRights?: { mayWrite?: boolean } }[] }).list
      .filter(book => book.myRights?.mayWrite !== false);
    const book = books.find(each => each.isDefault) ?? books[0];
    if (book === undefined) throw new Error(READ_ONLY_MESSAGE);
    return book.id;
  }

  /** Allocates the ID a created contact or group has until Fastmail makes it. */
  allocate(kind: "contact" | "group"): string {
    return this.#options.host.ids.allocate(kind === "contact" ? provisionalContactId : provisionalGroupId, { kind });
  }

  /**
   * Submits a change, fenced to the account pinned at connect.
   * @throws When the token can't change contacts, before anything is submitted.
   */
  async submit<K extends keyof ContactActions>(kind: K, payload: ContactActions[K]): Promise<void> {
    const { accountId, readOnly } = await this.#account();
    if (readOnly) throw new Error(READ_ONLY_MESSAGE);
    await this.#options.actions.submit(kind, payload, { fence: { generation: accountId } });
  }

  /** Authorizes a read with the account it came from. */
  async observe(title: string, description: string): Promise<void> {
    const accountId = await this.#options.connection.accountId();
    const observation: Observation = { title, description, subresources: [accountSubresourceId(accountId)] };
    await this.queue.authorizeObservation(observation);
  }
}

function people(count: number): string {
  return count === 1 ? "1 contact" : `${count} contacts`;
}

/** The contact with `id`, as the session sees it. */
function contactIn(snapshot: Snapshot, context: ContactsContext, id: string): { card: JmapCard; info: FastmailContactInfo } {
  const card = snapshot.cards.get(context.resolve(id));
  const info = card && !isGroup(card) ? snapshot.contacts.find(each => each.id === card.id) : undefined;
  if (card === undefined || info === undefined) throw new Error(`There is no Fastmail contact ${id}.`);
  return { card, info };
}

function groupIn(snapshot: Snapshot, context: ContactsContext, id: string): { card: JmapCard; group: FastmailContactGroup } {
  const card = snapshot.cards.get(context.resolve(id));
  const group = card && isGroup(card) ? snapshot.groups.find(each => each.id === card.id) : undefined;
  if (card === undefined || group === undefined) throw new Error(`There is no Fastmail contact group ${id}.`);
  return { card, group };
}

/** What `patch` changes, as the approver reads it. */
const CHANGED: Record<string, string> = {
  name: "Name", nicknames: "Nicknames", emails: "Email addresses", phones: "Phone numbers",
  addresses: "Postal addresses", links: "Links", organizations: "Company and department", titles: "Job title",
  anniversaries: "Birthday", notes: "Notes",
};

/** The account's contacts and contact groups. */
@validateRpc()
export class ContactsSessionImpl extends RpcTarget implements FastmailContactsSession {
  readonly #context: ContactsContext;

  constructor(options: ContactsOptions) {
    super();
    this.#context = new ContactsContext(options);
  }

  [Symbol.dispose](): void {
    this.#context.queue[Symbol.dispose]();
  }

  /** The whole listing is read, and authorized, once; the cursor only pages it. */
  async listContacts(groupId?: string): Promise<Cursor<FastmailContactInfo>> {
    const snapshot = await this.#context.snapshot();
    let contacts = snapshot.contacts;
    if (groupId !== undefined) {
      const { group } = groupIn(snapshot, this.#context, groupId);
      contacts = contacts.filter(contact => contact.groupIds.includes(group.id));
      await this.#context.observe("List Fastmail contacts", `Read the ${people(contacts.length)} in the group ${group.name}.`);
    } else {
      await this.#context.observe("List Fastmail contacts", `Read all ${people(contacts.length)} in the address book.`);
    }
    return new ArrayCursor(contacts, PAGE_SIZE);
  }

  async searchContacts(query: string): Promise<Cursor<FastmailContactInfo>> {
    if (query.length > 200) throw new Error("That search is too long.");
    const found = (await this.#context.snapshot()).contacts.filter(contact => matchesSearch(contact, query));
    await this.#context.observe("Search Fastmail contacts", `Found ${people(found.length)} matching "${query}".`);
    return new ArrayCursor(found, PAGE_SIZE);
  }

  async findContactsByEmail(address: string): Promise<FastmailContactInfo[]> {
    const wanted = address.trim().toLowerCase();
    const found = (await this.#context.snapshot()).contacts
      .filter(contact => contact.emails.some(email => email.address.toLowerCase() === wanted));
    await this.#context.observe("Look up a Fastmail contact", `Found ${people(found.length)} with the address ${address}.`);
    return found;
  }

  async getContact(id: string): Promise<FastmailContactInfo> {
    const { info } = contactIn(await this.#context.snapshot(), this.#context, id);
    await this.#context.observe("Read a Fastmail contact", `Read the contact ${summary(info)}.`);
    return info;
  }

  /** Returns only what the caller wrote, with the new contact's ID, so no read is authorized. */
  async createContact(contact: FastmailContactInput): Promise<FastmailContactInfo> {
    const snapshot = await this.#context.snapshot();
    const groups = [...new Set(contact.groupIds ?? [])].map(id => groupIn(snapshot, this.#context, id));
    const uid = `urn:uuid:${crypto.randomUUID()}`;
    const card = newCard(contact, uid, await this.#context.addressBookId());
    const ref = this.#context.allocate("contact");
    const info = contactInfo({ ...card, id: ref } as JmapCard, []);
    await this.#context.submit("contactCreate", { ref, card, summary: summary(info), memberNames: [], memberRefs: [] });
    for (const { group } of groups) {
      await this.#context.submit("groupMembers", {
        groupId: group.id, groupName: group.name, add: true, uids: [uid], names: [summary(info)], memberRefs: [ref],
      });
    }
    return { ...info, groupIds: groups.map(({ group }) => group.id) };
  }

  async updateContact(id: string, patch: FastmailContactPatch): Promise<FastmailContactInfo> {
    const snapshot = await this.#context.snapshot();
    const { card, info } = contactIn(snapshot, this.#context, id);
    const changes = cardPatch(card, patch);
    if (Object.keys(changes).length > 0) {
      await this.#context.submit("contactUpdate", {
        contactId: card.id, patch: changes, summary: summary(info),
        changed: [...new Set(Object.keys(changes).flatMap(key => CHANGED[key] ?? []))],
      });
    }
    const updated = contactInfo(applyCardPatch(card, changes), [...snapshot.cards.values()].filter(isGroup));
    await this.#context.observe("Edit a Fastmail contact", `Read the contact ${summary(updated)} as changed.`);
    return updated;
  }

  async deleteContact(id: string): Promise<void> {
    const { card, info } = contactIn(await this.#context.snapshot(), this.#context, id);
    await this.#context.submit("contactDelete", { cardId: card.id, summary: summary(info) });
  }

  async listGroups(): Promise<FastmailContactGroup[]> {
    const { groups } = await this.#context.snapshot();
    await this.#context.observe("List Fastmail contact groups",
      `Read the ${groups.length === 1 ? "1 contact group" : `${groups.length} contact groups`} and their members.`);
    return groups;
  }

  /** Returns only what the caller wrote, with the new group's ID, so no read is authorized. */
  async createGroup(name: string, memberIds?: string[]): Promise<FastmailContactGroup> {
    const wanted = groupName(name);
    const snapshot = await this.#context.snapshot();
    const members = [...new Set(memberIds ?? [])].map(id => contactIn(snapshot, this.#context, id));
    const ref = this.#context.allocate("group");
    const groupCard = newGroupCard(wanted, `urn:uuid:${crypto.randomUUID()}`, await this.#context.addressBookId(),
      members.map(({ card }) => card.uid));
    await this.#context.submit("groupCreate", {
      ref, card: groupCard, summary: wanted, memberNames: members.map(({ info }) => summary(info)),
      memberRefs: members.map(({ card }) => card.id).filter(isProvisionalCard),
    });
    return { id: ref, name: wanted, memberIds: members.map(({ card }) => card.id) };
  }

  async renameGroup(groupId: string, name: string): Promise<FastmailContactGroup> {
    const wanted = groupName(name);
    const { card, group } = groupIn(await this.#context.snapshot(), this.#context, groupId);
    if (wanted !== group.name) {
      await this.#context.submit("groupRename", { groupId: card.id, name: wanted, oldName: group.name });
    }
    await this.#context.observe("Rename a Fastmail contact group", `Read the members of the group ${wanted}.`);
    return { ...group, name: wanted };
  }

  async deleteGroup(groupId: string): Promise<void> {
    const { card, group } = groupIn(await this.#context.snapshot(), this.#context, groupId);
    await this.#context.submit("groupDelete", { cardId: card.id, summary: group.name });
  }

  async addToGroup(groupId: string, contactIds: string[]): Promise<FastmailContactGroup> {
    return await this.#changeMembers(groupId, contactIds, true);
  }

  async removeFromGroup(groupId: string, contactIds: string[]): Promise<FastmailContactGroup> {
    return await this.#changeMembers(groupId, contactIds, false);
  }

  async #changeMembers(groupId: string, contactIds: string[], add: boolean): Promise<FastmailContactGroup> {
    const snapshot = await this.#context.snapshot();
    const { card: groupCard, group } = groupIn(snapshot, this.#context, groupId);
    const members = [...new Set(contactIds)].map(id => contactIn(snapshot, this.#context, id))
      .filter(({ card }) => (groupCard.members?.[card.uid] === true) !== add);
    let memberIds = group.memberIds;
    if (members.length > 0) {
      await this.#context.submit("groupMembers", {
        groupId: groupCard.id, groupName: group.name, add, uids: members.map(({ card }) => card.uid),
        names: members.map(({ info }) => summary(info)),
        memberRefs: members.map(({ card }) => card.id).filter(isProvisionalCard),
      });
      const changed = new Set(members.map(({ card }) => card.id));
      memberIds = add ? [...memberIds, ...changed] : memberIds.filter(id => !changed.has(id));
    }
    await this.#context.observe(add ? "Add to a Fastmail contact group" : "Remove from a Fastmail contact group",
      `Read the members of the group ${group.name}.`);
    return { ...group, memberIds };
  }
}
