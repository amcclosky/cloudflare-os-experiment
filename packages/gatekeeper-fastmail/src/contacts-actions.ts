// The changes a contacts session can make, as the kit's action set: what each records when it is
// submitted, how it is described to the approver, how it is applied, and how a pending one
// changes what reads show (`foldCards`).
//
// Every apply is idempotent: an edit replaces whole properties, membership sets or clears one
// member, and a delete of a card already gone succeeds. Creating looks first, by the UID chosen
// at submit, for a card an earlier attempt made.

import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { ActionApplyError, defineActions, type JournalEntry, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import type { JmapConnection } from "./connection.js";
import { applyCardPatch, contactInfo, type CardPatch, type JmapCard } from "./contacts.js";
import { CONTACTS_CAPABILITY } from "./jmap.js";

/** What every contacts action is applied through. */
export type ContactsHost = {
  connection: JmapConnection;
  /** Created contacts' and groups' provisional IDs, and Fastmail's once they exist. */
  ids: ProvisionalIds<string>;
};

const PROVISIONAL = /^new-(?:contact|group)-\d+$/;

/** Whether `id` names a contact or group a pending action creates, not one of Fastmail's. */
export function isProvisionalCard(id: string): boolean {
  return PROVISIONAL.test(id);
}

export function provisionalContactId(sequence: number): string {
  return `new-contact-${sequence}`;
}

export function provisionalGroupId(sequence: number): string {
  return `new-group-${sequence}`;
}

/**
 * A card made new: a contact or a group, under its provisional ID until Fastmail has it. A
 * group's members are named for the approver, and those a pending action creates must exist first.
 */
export type CardCreate = { ref: string; card: Omit<JmapCard, "id">; summary: string; memberNames: string[]; memberRefs: string[] };
/** Replacing some of a contact's properties; `changed` names them for the approver. */
export type ContactUpdate = { contactId: string; patch: CardPatch; summary: string; changed: string[] };
export type CardDelete = { cardId: string; summary: string };
export type GroupRename = { groupId: string; name: string; oldName: string };
/** Adding members to a group, or taking them out, by their UIDs. */
export type GroupMembers = {
  groupId: string; groupName: string; add: boolean; uids: string[]; names: string[];
  /** Members a pending action creates, which must exist first. */
  memberRefs: string[];
};

/** Every action, by the name its definition is declared under. Stored records resolve by it. */
export type ContactActions = {
  contactCreate: CardCreate;
  contactUpdate: ContactUpdate;
  contactDelete: CardDelete;
  groupCreate: CardCreate;
  groupRename: GroupRename;
  groupMembers: GroupMembers;
  groupDelete: CardDelete;
};

export type PendingContactAction = JournalEntry<TaggedAction<ContactActions>>;

type SetResponse = {
  created?: Record<string, { id: string }> | null;
  notCreated?: Record<string, { type?: string; description?: string }> | null;
  notUpdated?: Record<string, { type?: string; description?: string }> | null;
  notDestroyed?: Record<string, { type?: string }> | null;
};

async function setCards(host: ContactsHost, args: Record<string, unknown>): Promise<SetResponse> {
  const results = await host.connection.request(accountId => [["ContactCard/set", { accountId, ...args }, "s"]],
    [CONTACTS_CAPABILITY]);
  return results.get("s") as SetResponse;
}

function refusal(what: string, error: { type?: string; description?: string } | undefined): ActionApplyError {
  return new ActionApplyError(`Fastmail refused to ${what} (${error?.type ?? "serverFail"}${error?.description ? `: ${error.description}` : ""}).`);
}

/** Creates a card, or finds the one an earlier attempt whose reply was lost made. */
async function createCard(host: ContactsHost, create: CardCreate, what: string): Promise<void> {
  const found = await host.connection.request(accountId => [
    ["ContactCard/query", { accountId, filter: { uid: create.card.uid } }, "q"],
  ], [CONTACTS_CAPABILITY]);
  const made = (found.get("q") as { ids: string[] }).ids[0];
  if (made !== undefined) {
    host.ids.bind(create.ref, made);
    return;
  }
  const result = await setCards(host, { create: { c: create.card } });
  const id = result.created?.c?.id;
  if (id === undefined) throw refusal(what, result.notCreated?.c);
  host.ids.bind(create.ref, id);
}

async function updateCard(host: ContactsHost, cardId: string, patch: CardPatch, what: string): Promise<void> {
  const id = host.ids.requireResolved(cardId);
  const error = (await setCards(host, { update: { [id]: patch } })).notUpdated?.[id];
  if (error) {
    throw error.type === "notFound" ? new ActionApplyError(`The ${what.split(" ").at(-1)} is no longer in Fastmail.`) : refusal(what, error);
  }
}

/** A JSON pointer segment (RFC 6901), as a JMAP patch key names one (RFC 8620 §5.3). */
function segment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function describeCard(intro: string, card: Omit<JmapCard, "id">) {
  const info = contactInfo({ ...card, id: "" } as JmapCard, []);
  const builder = buildDescription(intro);
  if (info.name) builder.inline("Name", info.name);
  if (info.emails.length > 0) builder.list("Email", info.emails.map(each => each.address));
  if (info.phones.length > 0) builder.list("Phone", info.phones.map(each => each.number));
  if (info.addresses.length > 0) builder.list("Address", info.addresses.map(each => each.text));
  if (info.company) builder.inline("Company", info.company);
  if (info.jobTitle) builder.inline("Job title", info.jobTitle);
  if (info.birthday) builder.inline("Birthday", info.birthday);
  if (info.notes) builder.verbatim("Notes", info.notes);
  return builder;
}

function refs(ids: string[]): string[] {
  return ids.filter(isProvisionalCard);
}

const EDIT_CONTACTS = { tag: "contactEdit", label: "Add and edit contacts" };
const EDIT_GROUPS = { tag: "contactGroupEdit", label: "Edit contact groups" };
const DELETE = { tag: "contactDelete", label: "Delete contacts and contact groups" };

export const CONTACT_ACTIONS = defineActions<ContactsHost, ContactActions>({
  contactCreate: {
    kind: EDIT_CONTACTS,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: create => ({
      title: sanitizeTitle(`Add a Fastmail contact: ${create.summary}`),
      ...describeCard("Adds this contact.", create.card).finish(),
      implementsRevert: false,
    }),
    provides: create => [create.ref],
    apply: async (create, host) => await createCard(host, create, "add the contact"),
  },
  contactUpdate: {
    kind: EDIT_CONTACTS,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: update => ({
      title: sanitizeTitle(`Edit a Fastmail contact: ${update.summary}`),
      ...describeCard("Changes this contact's details. Each listed detail is replaced by what is shown.",
        applyCardPatch({ id: "", uid: "" }, update.patch)).list("Details changed", update.changed).finish(),
      implementsRevert: false,
    }),
    dependsOn: update => refs([update.contactId]),
    apply: async (update, host) => await updateCard(host, update.contactId, update.patch, "edit the contact"),
  },
  contactDelete: {
    kind: DELETE,
    // Rule 1: deletes content, which Fastmail can't restore.
    autoApprovable: false,
    delivery: "continue-with-simulation",
    describe: remove => ({
      title: sanitizeTitle(`Delete a Fastmail contact: ${remove.summary}`),
      ...buildDescription("Deletes this contact from the address book. Mail is untouched.")
        .inline("Contact", remove.summary).finish(),
      implementsRevert: false,
    }),
    dependsOn: remove => refs([remove.cardId]),
    apply: async (remove, host) => {
      const id = host.ids.requireResolved(remove.cardId);
      const error = (await setCards(host, { destroy: [id] })).notDestroyed?.[id];
      if (error && error.type !== "notFound") throw refusal("delete the contact", error);
    },
  },
  groupCreate: {
    kind: EDIT_GROUPS,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: create => ({
      title: sanitizeTitle(`Create a Fastmail contact group: ${create.summary}`),
      ...buildDescription("Creates a contact group.").inline("Name", create.summary)
        .list("Members", create.memberNames).finish(),
      implementsRevert: false,
    }),
    provides: create => [create.ref],
    dependsOn: create => create.memberRefs,
    apply: async (create, host) => await createCard(host, create, "create the contact group"),
  },
  groupRename: {
    kind: EDIT_GROUPS,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: rename => ({
      title: sanitizeTitle(`Rename a Fastmail contact group: ${rename.oldName}`),
      ...buildDescription("Renames a contact group.").inline("Current name", rename.oldName)
        .inline("New name", rename.name).finish(),
      implementsRevert: false,
    }),
    dependsOn: rename => refs([rename.groupId]),
    apply: async (rename, host) =>
      await updateCard(host, rename.groupId, { name: { "@type": "Name", full: rename.name } }, "rename the contact group"),
  },
  groupMembers: {
    kind: EDIT_GROUPS,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: change => ({
      title: sanitizeTitle(`${change.add ? "Add to" : "Remove from"} the Fastmail contact group ${change.groupName}`),
      ...buildDescription(change.add
        ? "Adds these contacts to the group."
        : "Takes these contacts out of the group. They stay in the address book.")
        .inline("Group", change.groupName).list("Contacts", change.names).finish(),
      implementsRevert: false,
    }),
    dependsOn: change => refs([change.groupId, ...change.memberRefs]),
    apply: async (change, host) => await updateCard(host, change.groupId,
      Object.fromEntries(change.uids.map(uid => [`members/${segment(uid)}`, change.add ? true : null])),
      "change the contact group's members"),
  },
  groupDelete: {
    kind: DELETE,
    // Rule 1: deletes content, which Fastmail can't restore.
    autoApprovable: false,
    delivery: "continue-with-simulation",
    describe: remove => ({
      title: sanitizeTitle(`Delete a Fastmail contact group: ${remove.summary}`),
      ...buildDescription("Deletes this contact group. Its members stay in the address book.")
        .inline("Group", remove.summary).finish(),
      implementsRevert: false,
    }),
    dependsOn: remove => refs([remove.cardId]),
    apply: async (remove, host) => {
      const id = host.ids.requireResolved(remove.cardId);
      const error = (await setCards(host, { destroy: [id] })).notDestroyed?.[id];
      if (error && error.type !== "notFound") throw refusal("delete the contact group", error);
    },
  },
}, {
  // Fenced to the JMAP account pinned at connect, as mail changes are.
  fence: "authority",
  isResolvedReference: (host, ref) => host.ids.isResolved(ref),
  vendorId: "fastmail",
});

/**
 * The cards as the pending changes leave them, in their order: created ones under their
 * provisional ID until Fastmail has them, edited ones edited, deleted ones gone.
 * @param cards Every card Fastmail has, by ID.
 * @param resolve Maps a provisional ID to Fastmail's once it has one.
 */
export function foldCards(
  cards: ReadonlyMap<string, JmapCard>, pending: readonly PendingContactAction[], resolve: (id: string) => string,
): Map<string, JmapCard> {
  const folded = new Map(cards);
  const edit = (id: string, change: (card: JmapCard) => JmapCard) => {
    const card = folded.get(resolve(id));
    if (card !== undefined) folded.set(card.id, change(card));
  };
  for (const { action } of pending) {
    switch (action.kind) {
      case "contactCreate":
      case "groupCreate": {
        const id = resolve(action.payload.ref);
        if (!folded.has(id)) folded.set(id, { ...action.payload.card, id } as JmapCard);
        break;
      }
      case "contactUpdate":
        edit(action.payload.contactId, card => applyCardPatch(card, action.payload.patch));
        break;
      case "groupRename":
        edit(action.payload.groupId, card => ({ ...card, name: { full: action.payload.name } }));
        break;
      case "groupMembers": {
        const { add, uids } = action.payload;
        edit(action.payload.groupId, card => {
          const members = { ...card.members };
          for (const uid of uids) {
            if (add) members[uid] = true;
            else delete members[uid];
          }
          return { ...card, members };
        });
        break;
      }
      case "contactDelete":
      case "groupDelete":
        folded.delete(resolve(action.payload.cardId));
        break;
    }
  }
  return folded;
}
