// Fastmail contacts as JMAP holds them, JSContact cards (RFC 9553, served by RFC 9610), and as the
// agent API shows them: the mapping both ways, how a search matches, and the edits a change makes.
//
// The API shows a simplified card (one company, one job title, a birthday) and every edit
// replaces only the JSContact properties it names, so what the API doesn't show survives. A list
// it replaces keeps each entry's hidden properties (a custom label, say) when the entry is still
// there, matched by its address, number or URL.

import type {
  FastmailContactAddressInput, FastmailContactEmailInput, FastmailContactGroup, FastmailContactInfo,
  FastmailContactInput, FastmailContactLabel, FastmailContactPatch, FastmailContactPhoneInput,
} from "./types.js";

/** A JSContact card as JMAP returns it, as far as this module reads it. */
export type JmapCard = {
  id: string;
  uid: string;
  kind?: string;
  addressBookIds?: Record<string, boolean>;
  name?: { full?: string; components?: { kind: string; value: string }[]; isOrdered?: boolean; [key: string]: unknown };
  nicknames?: Record<string, { name: string }>;
  emails?: Record<string, { address: string; contexts?: Record<string, boolean>; pref?: number; [key: string]: unknown }>;
  phones?: Record<string, {
    number: string; contexts?: Record<string, boolean>; features?: Record<string, boolean>; pref?: number;
    [key: string]: unknown;
  }>;
  addresses?: Record<string, {
    full?: string; components?: { kind: string; value: string }[]; contexts?: Record<string, boolean>;
    [key: string]: unknown;
  }>;
  links?: Record<string, { uri: string; label?: string; [key: string]: unknown }>;
  onlineServices?: Record<string, { uri?: string; user?: string; service?: string; [key: string]: unknown }>;
  organizations?: Record<string, { name?: string; units?: { name: string }[]; [key: string]: unknown }>;
  titles?: Record<string, { name: string; kind?: string; [key: string]: unknown }>;
  anniversaries?: Record<string, {
    kind: string; date: { year?: number; month?: number; day?: number; utc?: string; [key: string]: unknown };
    [key: string]: unknown;
  }>;
  notes?: Record<string, { note: string; [key: string]: unknown }>;
  members?: Record<string, boolean>;
  created?: string;
  updated?: string;
  [key: string]: unknown;
};

/** A change to a card: each JSContact property it replaces, or `null` to remove it. */
export type CardPatch = Record<string, unknown>;

/** Whether a card is a contact group rather than a person or an organization. */
export function isGroup(card: JmapCard): boolean {
  return card.kind === "group";
}

function label(contexts: Record<string, boolean> | undefined): FastmailContactLabel {
  if (contexts?.work) return "work";
  if (contexts?.private) return "private";
  return null;
}

function contextsOf(value: FastmailContactLabel | undefined): Record<string, boolean> | undefined {
  return value ? { [value]: true } : undefined;
}

/** The entries of a JSContact map, in a stable order. */
function entries<T>(map: Record<string, T> | undefined): T[] {
  return Object.entries(map ?? {}).toSorted(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
}

/** The key of the entry with the lowest `pref` (JSContact's most preferred), if any has one. */
function preferred<T extends { pref?: number }>(list: T[]): T | undefined {
  return list.filter(entry => typeof entry.pref === "number").toSorted((a, b) => a.pref! - b.pref!)[0];
}

function component(card: JmapCard, kind: string): string | null {
  const parts = card.name?.components?.filter(part => part.kind === kind).map(part => part.value) ?? [];
  return parts.length > 0 ? parts.join(" ") : null;
}

/** The name Fastmail shows: its full name, or one built from the name's parts. */
export function displayName(card: JmapCard): string {
  if (card.name?.full?.trim()) return card.name.full.trim();
  return (card.name?.components ?? []).filter(part => part.kind !== "separator")
    .map(part => part.value).join(" ").trim();
}

function address(entry: NonNullable<JmapCard["addresses"]>[string]): string {
  if (entry.full?.trim()) return entry.full.trim();
  return (entry.components ?? []).map(part => part.kind === "separator" ? part.value : ` ${part.value} `)
    .join("").replace(/ {2,}/g, " ").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
}

const pad = (value: number) => String(value).padStart(2, "0");

/** A JSContact date as the API writes it: `YYYY-MM-DD`, or `--MM-DD` without the year. */
function birthday(card: JmapCard): string | null {
  const date = entries(card.anniversaries).find(each => each.kind === "birth")?.date;
  if (date === undefined) return null;
  if (typeof date.utc === "string") return date.utc.slice(0, 10);
  if (date.month === undefined || date.day === undefined) return null;
  return `${date.year === undefined ? "-" : String(date.year).padStart(4, "0")}-${pad(date.month)}-${pad(date.day)}`;
}

/**
 * A card as the API shows it.
 * @param card The card.
 * @param groups The groups whose membership `groupIds` lists, by member UID.
 */
export function contactInfo(card: JmapCard, groups: readonly JmapCard[]): FastmailContactInfo {
  const emails = entries(card.emails);
  const phones = entries(card.phones);
  const firstEmail = preferred(emails);
  const firstPhone = preferred(phones);
  const organization = entries(card.organizations)[0];
  return {
    id: card.id,
    name: displayName(card),
    givenName: component(card, "given"),
    surname: component(card, "surname"),
    nicknames: entries(card.nicknames).map(each => each.name).filter(Boolean),
    emails: emails.map(each => ({ address: each.address, label: label(each.contexts), isPreferred: each === firstEmail })),
    phones: phones.map(each => ({
      number: each.number, label: label(each.contexts), isMobile: each.features?.mobile === true, isPreferred: each === firstPhone,
    })),
    addresses: entries(card.addresses).map(each => ({ text: address(each), label: label(each.contexts) }))
      .filter(each => each.text !== ""),
    links: [
      ...entries(card.links).map(each => ({ url: each.uri, label: each.label ?? null })),
      ...entries(card.onlineServices).flatMap(each => {
        const url = each.uri ?? each.user;
        return url ? [{ url, label: each.service ?? null }] : [];
      }),
    ],
    company: organization?.name || null,
    department: organization?.units?.[0]?.name || null,
    jobTitle: entries(card.titles).find(each => each.kind !== "role")?.name ?? entries(card.titles)[0]?.name ?? null,
    birthday: birthday(card),
    notes: entries(card.notes).map(each => each.note).filter(Boolean).join("\n\n"),
    groupIds: groups.filter(group => group.members?.[card.uid] === true).map(group => group.id),
    // A card never changed since it was made has only `created`.
    updatedAt: card.updated ?? card.created ?? null,
  };
}

/**
 * A group as the API shows it. Members the address book has no card for (a UID left behind) are
 * not listed.
 * @param group The group's card.
 * @param idsByUid Every contact's ID, by its UID.
 */
export function groupInfo(group: JmapCard, idsByUid: ReadonlyMap<string, string>): FastmailContactGroup {
  return {
    id: group.id,
    name: displayName(group),
    memberIds: Object.keys(group.members ?? {}).filter(uid => group.members![uid]).flatMap(uid => idsByUid.get(uid) ?? []),
  };
}

// -- Search -------------------------------------------------------------------------------------

/** Text folded for matching: lower case, accents dropped. */
function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

function words(text: string): string[] {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** The words a search looks in: every searchable detail, and each phone number's digits whole. */
function searchWords(info: FastmailContactInfo): string[] {
  return [
    info.name, info.givenName ?? "", info.surname ?? "", ...info.nicknames,
    ...info.emails.map(each => each.address), ...info.phones.map(each => each.number),
    ...info.phones.map(each => each.number.replace(/\D/g, "")),
    info.company ?? "", info.jobTitle ?? "", info.notes,
  ].flatMap(words);
}

/**
 * Whether a contact matches a search, as Fastmail's own search box matches: each word of `query`
 * starts a word of the contact's name, nickname, email address, phone number, company, job title
 * or notes, ignoring case and accents. An empty query matches nothing.
 */
export function matchesSearch(info: FastmailContactInfo, query: string): boolean {
  const wanted = words(query);
  if (wanted.length === 0) return false;
  const have = searchWords(info);
  return wanted.every(word => have.some(each => each.startsWith(word)));
}

const sortKey = (info: FastmailContactInfo) => fold(info.name || info.emails[0]?.address || info.phones[0]?.number || "");

/** Contacts by name, ignoring case and accents; nameless ones last, by their first address. */
export function byName(a: FastmailContactInfo, b: FastmailContactInfo): number {
  return Number(a.name === "") - Number(b.name === "") || sortKey(a).localeCompare(sortKey(b)) || a.id.localeCompare(b.id);
}

// -- Edits --------------------------------------------------------------------------------------

const BIRTHDAY = /^(\d{4}|-)-(\d{2})-(\d{2})$/;

function checkText(value: string, what: string, max = 1000): string {
  const text = value.trim();
  if (text.length > max) throw new Error(`The ${what} is too long.`);
  return text;
}

function anniversary(value: string): NonNullable<JmapCard["anniversaries"]>[string] {
  const match = BIRTHDAY.exec(value.trim());
  const month = Number(match?.[2]);
  const day = Number(match?.[3]);
  if (!match || month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`"${value}" is not a birthday: write YYYY-MM-DD, or --MM-DD without the year.`);
  }
  return {
    "@type": "Anniversary", kind: "birth",
    date: { "@type": "PartialDate", ...(match[1] === "-" ? {} : { year: Number(match[1]) }), month, day },
  };
}

/** A map JSContact keys by an arbitrary ID, from a list, in order: `e1`, `e2`, … */
function keyed<T>(prefix: string, list: T[]): Record<string, T> | null {
  return list.length === 0 ? null : Object.fromEntries(list.map((value, index) => [`${prefix}${index + 1}`, value]));
}

/** The old entry `match` picks out, whose hidden properties an edited list keeps. */
function previous<T extends object>(old: Record<string, T> | undefined, match: (entry: T) => boolean): Partial<T> {
  return entries(old).find(match) ?? {};
}

function emailsOf(list: FastmailContactEmailInput[], old?: JmapCard["emails"]): JmapCard["emails"] | null {
  if (list.filter(each => each.isPreferred).length > 1) throw new Error("Only one email address can be the preferred one.");
  return keyed("e", list.map(each => {
    const value = checkText(each.address, "email address", 320);
    if (!/^[^\s@]+@[^\s@]+$/.test(value)) throw new Error(`"${each.address}" is not an email address.`);
    const { contexts: _c, pref: _p, ...kept } = previous(old, entry => entry.address.toLowerCase() === value.toLowerCase());
    return {
      ...kept, "@type": "EmailAddress", address: value,
      ...(contextsOf(each.label) ? { contexts: contextsOf(each.label) } : {}), ...(each.isPreferred ? { pref: 1 } : {}),
    };
  }));
}

function phonesOf(list: FastmailContactPhoneInput[], old?: JmapCard["phones"]): JmapCard["phones"] | null {
  if (list.filter(each => each.isPreferred).length > 1) throw new Error("Only one phone number can be the preferred one.");
  return keyed("p", list.map(each => {
    const value = checkText(each.number, "phone number", 100);
    if (!/\d/.test(value)) throw new Error(`"${each.number}" is not a phone number.`);
    const { contexts: _c, pref: _p, features, ...kept } = previous(old, entry => entry.number === value);
    const otherFeatures = Object.fromEntries(Object.entries(features ?? {}).filter(([name]) => name !== "mobile"));
    const allFeatures = { ...otherFeatures, ...(each.isMobile ? { mobile: true } : {}) };
    return {
      ...kept, "@type": "Phone", number: value,
      ...(contextsOf(each.label) ? { contexts: contextsOf(each.label) } : {}),
      ...(Object.keys(allFeatures).length > 0 ? { features: allFeatures } : {}),
      ...(each.isPreferred ? { pref: 1 } : {}),
    };
  }));
}

function addressesOf(list: FastmailContactAddressInput[], old?: JmapCard["addresses"]): JmapCard["addresses"] | null {
  return keyed("a", list.map(each => {
    const text = checkText(each.text, "postal address");
    if (text === "") throw new Error("A postal address can't be empty.");
    // Matched by its text, so its parts agree with it; a changed address drops them.
    const { contexts: _c, ...kept } = previous(old, entry => address(entry) === text);
    return {
      ...kept, "@type": "Address", ...("components" in kept ? {} : { full: text }),
      ...(contextsOf(each.label) ? { contexts: contextsOf(each.label) } : {}),
    };
  }));
}

function linksOf(list: { url: string; label?: string | null }[], old?: JmapCard["links"]): JmapCard["links"] | null {
  return keyed("l", list.map(each => {
    const uri = checkText(each.url, "link", 2000);
    if (uri === "") throw new Error("A link can't be empty.");
    const { label: _l, ...kept } = previous(old, entry => entry.uri === uri);
    return { ...kept, "@type": "Link", uri, ...(each.label ? { label: checkText(each.label, "link label", 100) } : {}) };
  }));
}

function textList(prefix: string, list: string[], what: string, wrap: (value: string) => object) {
  return keyed(prefix, list.map(value => checkText(value, what)).filter(Boolean).map(wrap));
}

function nameOf(given: string | null, surname: string | null, full: string | null, old?: JmapCard["name"]) {
  const others = (old?.components ?? []).filter(part => part.kind !== "given" && part.kind !== "surname");
  const components = [
    ...(given ? [{ "@type": "NameComponent", kind: "given", value: given }] : []),
    ...(surname ? [{ "@type": "NameComponent", kind: "surname", value: surname }] : []),
    ...others,
  ];
  const fullName = full ?? [given, surname].filter(Boolean).join(" ");
  if (components.length === 0 && !fullName) return null;
  const { components: _c, full: _f, isOrdered: _o, ...kept } = old ?? {};
  return { ...kept, "@type": "Name", ...(components.length > 0 ? { components } : {}), ...(fullName ? { full: fullName } : {}) };
}

/** The organization a company and department name, keeping the card's other organizations. */
function organizationsOf(company: string | null, department: string | null, old?: JmapCard["organizations"]) {
  const keys = Object.keys(old ?? {}).toSorted();
  const first = keys[0] === undefined ? undefined : old![keys[0]];
  const rest = Object.fromEntries(keys.slice(1).map(key => [key, old![key]]));
  const { name: _n, units, ...kept } = first ?? {};
  const organization = company || department
    ? {
      ...kept, "@type": "Organization", ...(company ? { name: company } : {}),
      ...(department ? { units: [{ "@type": "OrgUnit", name: department }, ...(units ?? []).slice(1)] } : {}),
    }
    : null;
  const all = { ...(organization ? { [keys[0] ?? "o1"]: organization } : {}), ...rest };
  return Object.keys(all).length === 0 ? null : all;
}

/** The titles a job title names, keeping the card's other titles. */
function titlesOf(jobTitle: string | null, old?: JmapCard["titles"]) {
  const keys = Object.keys(old ?? {}).toSorted();
  const key = keys.find(each => old![each]!.kind !== "role") ?? keys[0];
  const rest = Object.fromEntries(keys.filter(each => each !== key).map(each => [each, old![each]]));
  const title = jobTitle ? { ...(key === undefined ? {} : old![key]), "@type": "Title", name: jobTitle, kind: "title" } : null;
  const all = { ...(title ? { [key ?? "t1"]: title } : {}), ...rest };
  return Object.keys(all).length === 0 ? null : all;
}

function anniversariesOf(value: string | null, old?: JmapCard["anniversaries"]) {
  const rest = Object.fromEntries(Object.entries(old ?? {}).filter(([, each]) => each.kind !== "birth"));
  const all = { ...rest, ...(value ? { b1: anniversary(value) } : {}) };
  return Object.keys(all).length === 0 ? null : all;
}

function optional(value: string | null | undefined, what: string): string | null {
  return value === undefined || value === null ? null : checkText(value, what) || null;
}

/**
 * The card a new contact is created as, in `addressBookId`.
 * @throws When it has no name, email address or phone number, or a detail is malformed.
 */
export function newCard(input: FastmailContactInput, uid: string, addressBookId: string): Omit<JmapCard, "id"> {
  const given = optional(input.givenName, "given name");
  const surname = optional(input.surname, "surname");
  const full = optional(input.name, "name");
  const card: Record<string, unknown> = {
    "@type": "Card", version: "1.0", uid, kind: "individual", addressBookIds: { [addressBookId]: true },
    name: nameOf(given, surname, full),
    nicknames: textList("n", input.nicknames ?? [], "nickname", name => ({ "@type": "Nickname", name })),
    emails: emailsOf(input.emails ?? []),
    phones: phonesOf(input.phones ?? []),
    addresses: addressesOf(input.addresses ?? []),
    links: linksOf(input.links ?? []),
    organizations: organizationsOf(optional(input.company, "company"), optional(input.department, "department")),
    titles: titlesOf(optional(input.jobTitle, "job title")),
    anniversaries: input.birthday ? anniversariesOf(input.birthday) : null,
    notes: input.notes?.trim() ? { n1: { "@type": "Note", note: checkText(input.notes, "notes", 10_000) } } : null,
  };
  for (const key of Object.keys(card)) if (card[key] === null) delete card[key];
  if (!card.name && !card.emails && !card.phones) {
    throw new Error("Give the contact a name, an email address or a phone number.");
  }
  return card as Omit<JmapCard, "id">;
}

/**
 * The properties a patch replaces on `card`, each whole, with `null` for one it removes.
 * @throws When a detail is malformed, or the patch would leave the contact with nothing to show.
 */
export function cardPatch(card: JmapCard, patch: FastmailContactPatch): CardPatch {
  const changes: CardPatch = {};
  if (patch.name !== undefined || patch.givenName !== undefined || patch.surname !== undefined) {
    const oldGiven = component(card, "given");
    const oldSurname = component(card, "surname");
    const given = patch.givenName === undefined ? oldGiven : optional(patch.givenName, "given name");
    const surname = patch.surname === undefined ? oldSurname : optional(patch.surname, "surname");
    // A full name built from the parts follows them; one the user wrote stays unless replaced.
    const derived = !card.name?.full || card.name.full === [oldGiven, oldSurname].filter(Boolean).join(" ");
    const full = patch.name !== undefined ? optional(patch.name, "name")
      : derived ? null : card.name!.full!;
    changes.name = nameOf(given, surname, full, card.name);
  }
  if (patch.nicknames !== undefined) {
    changes.nicknames = textList("n", patch.nicknames, "nickname", name => ({ "@type": "Nickname", name }));
  }
  if (patch.emails !== undefined) changes.emails = emailsOf(patch.emails, card.emails);
  if (patch.phones !== undefined) changes.phones = phonesOf(patch.phones, card.phones);
  if (patch.addresses !== undefined) changes.addresses = addressesOf(patch.addresses, card.addresses);
  if (patch.links !== undefined) {
    changes.links = linksOf(patch.links, card.links);
    // Profiles are listed as links, so the list given replaces them too.
    changes.onlineServices = null;
  }
  if (patch.company !== undefined || patch.department !== undefined) {
    const organization = entries(card.organizations)[0];
    changes.organizations = organizationsOf(
      patch.company === undefined ? organization?.name || null : optional(patch.company, "company"),
      patch.department === undefined ? organization?.units?.[0]?.name || null : optional(patch.department, "department"),
      card.organizations);
  }
  if (patch.jobTitle !== undefined) changes.titles = titlesOf(optional(patch.jobTitle, "job title"), card.titles);
  if (patch.birthday !== undefined) changes.anniversaries = anniversariesOf(patch.birthday, card.anniversaries);
  if (patch.notes !== undefined) {
    changes.notes = patch.notes?.trim() ? { n1: { "@type": "Note", note: checkText(patch.notes, "notes", 10_000) } } : null;
  }
  const after = applyCardPatch(card, changes);
  if (!after.name && !after.emails && !after.phones && !isGroup(card)) {
    throw new Error("A contact needs a name, an email address or a phone number.");
  }
  return changes;
}

/** `card` with a patch's properties replaced, as Fastmail applies it. */
export function applyCardPatch(card: JmapCard, patch: CardPatch): JmapCard {
  const next: Record<string, unknown> = { ...card };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as JmapCard;
}

/** A group's card, created with `memberUids`. */
export function newGroupCard(name: string, uid: string, addressBookId: string, memberUids: string[]): Omit<JmapCard, "id"> {
  return {
    "@type": "Card", version: "1.0", uid, kind: "group", addressBookIds: { [addressBookId]: true },
    name: { "@type": "Name", full: name }, members: Object.fromEntries(memberUids.map(each => [each, true])),
  } as Omit<JmapCard, "id">;
}

/** A group's name, as one may be given. */
export function groupName(name: string): string {
  const value = checkText(name, "group name", 200);
  if (value === "") throw new Error("A contact group needs a name.");
  return value;
}

/** A short line naming a contact, for an approver: its name and first address. */
export function summary(info: Pick<FastmailContactInfo, "name" | "emails" | "phones">): string {
  const detail = info.emails[0]?.address ?? info.phones[0]?.number;
  if (!info.name) return detail ?? "(no name)";
  return detail ? `${info.name} <${detail}>` : info.name;
}
