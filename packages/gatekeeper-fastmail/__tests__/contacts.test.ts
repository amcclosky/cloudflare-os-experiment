// The contacts binding, run through a facet as the overseer runs it, against a fake Fastmail
// address book: how cards read, how a search matches, how the binding's copy keeps up with
// Fastmail, what each change submits, how reads show it pending, and what applying it does.

import { afterEach, describe, expect, it, vi } from "vitest";
import { BOB, CONTACTS, FakeFastmail, MAIL, type FakeAccount, type FakeCard } from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome, Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
});

const CORE = "urn:ietf:params:jmap:core";
const ANNE: FakeAccount = { username: "anne@fastmail.com", accountId: "u4anne", capabilities: [CORE, MAIL, CONTACTS] };
const ANNE_ACCOUNT = "account/u4anne";

/** Anne's address book: three people, one company, and a group of two. */
function cards(): FakeCard[] {
  return [
    {
      id: "c-joe", uid: "urn:uuid:joe", kind: "individual", addressBookIds: { "ab-personal": true },
      name: { components: [{ kind: "given", value: "Joe" }, { kind: "surname", value: "Bloggs" }], full: "Joe Bloggs" },
      emails: {
        e1: { address: "joe@home.example", contexts: { private: true } },
        e2: { address: "Joe.Bloggs@work.example", contexts: { work: true }, pref: 1, label: "office" },
      },
      phones: { p1: { number: "+44 20 7946 0000", features: { mobile: true, voice: true } } },
      organizations: { o1: { name: "Acme", units: [{ name: "Sales" }] } },
      titles: { t1: { name: "Account manager" } },
      anniversaries: { a1: { kind: "birth", date: { month: 3, day: 9 } } },
      notes: { n1: { note: "Met at the 2024 conference." } },
      media: { m1: { kind: "photo", blobId: "Gphoto" } },
      updated: "2026-11-01T10:00:00Z",
    },
    {
      id: "c-rene", uid: "urn:uuid:rene", kind: "individual", addressBookIds: { "ab-personal": true },
      name: { full: "René Dupont" },
      emails: { e1: { address: "jo@example.com" } },
      onlineServices: { s1: { service: "Mastodon", user: "@rene@mastodon.social" } },
    },
    {
      id: "c-zoe", uid: "urn:uuid:zoe", kind: "individual", addressBookIds: { "ab-personal": true },
      name: { full: "Zoe Adams" }, emails: { e1: { address: "zoe@example.org" } },
    },
    {
      id: "c-acme", uid: "urn:uuid:acme", kind: "org", addressBookIds: { "ab-personal": true },
      phones: { p1: { number: "0800 123 456" } },
    },
    {
      id: "g-family", uid: "urn:uuid:family", kind: "group", addressBookIds: { "ab-personal": true },
      name: { full: "Family" }, members: { "urn:uuid:joe": true, "urn:uuid:zoe": true, "urn:uuid:gone": true },
    },
  ];
}

async function anne(account: FakeAccount = ANNE) {
  const fake = new FakeFastmail().install();
  const store = fake.store(account);
  for (const card of cards()) fake.putCard(account, card);
  return { fake, store, id: await connected(fake, account) };
}

function ok<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(`Expected success, got: ${outcome.error}`);
  return outcome.ok;
}

function failure(outcome: Outcome<unknown>): string {
  if (!("error" in outcome)) throw new Error(`Expected a failure, got: ${JSON.stringify(outcome.ok)}`);
  return outcome.error;
}

/** A contacts binding of the connection `userObjectId`. */
function binding(userObjectId: string) {
  const props = { userObjectId };
  const name = crypto.randomUUID();
  return {
    run: (...steps: Step[]) => hooks().run(name, props, steps),
    observations: () => hooks().observations(name),
    actions: () => hooks().actions(name),
    applyAll: async () => ok(await hooks().apply(name, props, (await hooks().actions(name)).map(action => action.id))),
    /** An apply whose outcome the test inspects itself. */
    apply: async () => await hooks().apply(name, props, (await hooks().actions(name)).map(action => action.id)),
    autoApprovable: () => hooks().autoApprovable(name, props),
    branchHarness: () => hooks().branchHarness(name, props),
    verify: (observers: Array<{ id: string; userObjectId: string }>, subresources: string[]) =>
      hooks().verifyObserverAccess(name, props, observers, subresources),
  };
}

type Contact = {
  id: string; name: string; givenName: string | null; surname: string | null;
  emails: { address: string; label: string | null; isPreferred: boolean }[];
  phones: { number: string; isMobile: boolean }[]; groupIds: string[]; company: string | null;
  [key: string]: unknown;
};

async function names(outcome: Promise<Outcome<unknown>>): Promise<string[]> {
  return ((ok(await outcome) as Contact[] | null) ?? []).map(contact => contact.name || contact.phones[0]!.number);
}

function cardOf(store: { cards: FakeCard[] }, id: string): FakeCard {
  return store.cards.find(each => each.id === id)!;
}

describe("reading contacts", () => {
  it("shows each card simplified, people and companies by name, groups apart", async () => {
    const { id } = await anne();
    const contacts = binding(id);
    expect(await names(contacts.run(["listContacts"], ["next"])))
      .toEqual(["Joe Bloggs", "René Dupont", "Zoe Adams", "0800 123 456"]);
    const joe = ok(await contacts.run(["getContact", "c-joe"]));
    expect(joe).toEqual({
      id: "c-joe", name: "Joe Bloggs", givenName: "Joe", surname: "Bloggs", nicknames: [],
      emails: [
        { address: "joe@home.example", label: "private", isPreferred: false },
        { address: "Joe.Bloggs@work.example", label: "work", isPreferred: true },
      ],
      phones: [{ number: "+44 20 7946 0000", label: null, isMobile: true, isPreferred: false }],
      addresses: [], links: [], company: "Acme", department: "Sales", jobTitle: "Account manager",
      birthday: "--03-09", notes: "Met at the 2024 conference.", groupIds: ["g-family"],
      updatedAt: "2026-11-01T10:00:00Z",
    });
    expect((ok(await contacts.run(["getContact", "c-rene"])) as Contact).links)
      .toEqual([{ url: "@rene@mastodon.social", label: "Mastodon" }]);
    // A member UID with no card behind it is left out.
    expect(ok(await contacts.run(["listGroups"]))).toEqual([{ id: "g-family", name: "Family", memberIds: ["c-joe", "c-zoe"] }]);
    expect(await names(contacts.run(["listContacts", "g-family"], ["next"]))).toEqual(["Joe Bloggs", "Zoe Adams"]);
    expect(failure(await contacts.run(["getContact", "g-family"]))).toMatch(/no Fastmail contact/);
    expect(failure(await contacts.run(["listContacts", "c-joe"]))).toMatch(/no Fastmail contact group/);
  });

  it("reports the account on every read, empty ones included", async () => {
    const { id } = await anne();
    const contacts = binding(id);
    ok(await contacts.run(["searchContacts", "nobody"], ["next"]));
    ok(await contacts.run(["findContactsByEmail", "nobody@example.com"]));
    ok(await contacts.run(["listGroups"]));
    const observations = await contacts.observations();
    expect(observations).toHaveLength(3);
    expect(observations.map(each => each.subresources)).toEqual([[ANNE_ACCOUNT], [ANNE_ACCOUNT], [ANNE_ACCOUNT]]);
  });

  it("searches by the start of words, ignoring case and accents, as Fastmail's search box does", async () => {
    const { id } = await anne();
    const contacts = binding(id);
    const search = (query: string) => names(contacts.run(["searchContacts", query], ["next"]));
    // `jo` starts Joe and jo@example.com, René's address.
    expect(await search("jo")).toEqual(["Joe Bloggs", "René Dupont"]);
    expect(await search("joe bl")).toEqual(["Joe Bloggs"]);
    expect(await search("RENE")).toEqual(["René Dupont"]);
    // Inside a word is no match.
    expect(await search("oe")).toEqual([]);
    expect(await search("sales")).toEqual([]);
    expect(await search("acme")).toEqual(["Joe Bloggs"]);
    expect(await search("conference")).toEqual(["Joe Bloggs"]);
    expect(await search("7946")).toEqual(["Joe Bloggs"]);
    expect(await search("0800123")).toEqual(["0800 123 456"]);
    expect(await search("  ")).toEqual([]);
  });

  it("finds contacts by an exact address, ignoring case", async () => {
    const { id } = await anne();
    const contacts = binding(id);
    expect(await names(contacts.run(["findContactsByEmail", "joe.bloggs@WORK.example"]))).toEqual(["Joe Bloggs"]);
    expect(await names(contacts.run(["findContactsByEmail", "joe@work.example"]))).toEqual([]);
  });

  it("keeps its copy up to date from Fastmail's changes, and reads afresh when they are lost", async () => {
    const { fake, store, id } = await anne();
    const contacts = binding(id);
    ok(await contacts.run(["listContacts"], ["next"]));
    expect(fake.count("ContactCard/changes")).toBe(0);
    // Edited and added in Fastmail's own app.
    fake.putCard(ANNE, { ...cardOf(store, "c-zoe"), name: { full: "Zoe Baker" } });
    fake.putCard(ANNE, { id: "c-amy", uid: "urn:uuid:amy", name: { full: "Amy Chen" } });
    const gets = fake.count("ContactCard/get");
    expect(await names(contacts.run(["listContacts"], ["next"])))
      .toEqual(["Amy Chen", "Joe Bloggs", "René Dupont", "Zoe Baker", "0800 123 456"]);
    expect(fake.count("ContactCard/changes")).toBe(1);
    // Only what changed was read again.
    expect(fake.count("ContactCard/get") - gets).toBe(2);
    // Fastmail drops the change log the copy counts from.
    store.cards = store.cards.filter(each => each.id !== "c-amy");
    store.oldestCardState = store.cardState + 1;
    store.cardState += 1;
    expect(await names(contacts.run(["listContacts"], ["next"])))
      .toEqual(["Joe Bloggs", "René Dupont", "Zoe Baker", "0800 123 456"]);
  });

  it("refuses a token without the Contacts scope, naming the fix", async () => {
    const { id } = await anne({ ...ANNE, capabilities: [CORE, MAIL] });
    expect(failure(await binding(id).run(["listContacts"]))).toMatch(/no access to contacts.*Contacts scope/);
  });

  it("refuses contacts kept in another account than the mail", async () => {
    const { id } = await anne({ ...ANNE, contactsAccountId: "u9shared" });
    expect(failure(await binding(id).run(["listGroups"]))).toMatch(/different account/);
  });

  it("lets only an observer whose own account it is see what was read", async () => {
    const { fake, id } = await anne();
    const bob = await connected(fake, BOB);
    expect(ok(await binding(id).verify([{ id: "anne", userObjectId: id }, { id: "bob", userObjectId: bob }], [ANNE_ACCOUNT])))
      .toEqual({ allowedObserverIds: ["anne"] });
  });
});

describe("changing contacts", () => {
  it("adds a contact to a group, shown at once and made on apply", async () => {
    const { store, id } = await anne();
    const contacts = binding(id);
    const created = ok(await contacts.run(["createContact", {
      givenName: "Amy", surname: "Chen", emails: [{ address: "amy@example.com", isPreferred: true }],
      phones: [{ number: "+1 555 0100", isMobile: true }], birthday: "1990-02-14", groupIds: ["g-family"],
    }])) as Contact;
    expect(created).toMatchObject({ id: "new-contact-1", name: "Amy Chen", groupIds: ["g-family"], birthday: "1990-02-14" });
    // Fastmail has nothing yet; the binding's reads show it.
    expect(store.cards.some(each => (each.name as { full?: string })?.full === "Amy Chen")).toBe(false);
    expect(await names(contacts.run(["listContacts", "g-family"], ["next"]))).toEqual(["Amy Chen", "Joe Bloggs", "Zoe Adams"]);
    expect((await contacts.actions()).map(action => action.description.title))
      .toEqual(["Add a Fastmail contact: Amy Chen <amy@example.com>", "Add to the Fastmail contact group Family"]);

    await contacts.applyAll();
    const made = store.cards.find(each => (each.name as { full?: string })?.full === "Amy Chen")!;
    expect(made).toMatchObject({
      kind: "individual", addressBookIds: { "ab-personal": true },
      emails: { e1: { address: "amy@example.com", pref: 1 } }, phones: { p1: { number: "+1 555 0100", features: { mobile: true } } },
      anniversaries: { b1: { kind: "birth", date: { year: 1990, month: 2, day: 14 } } },
    });
    expect((cardOf(store, "g-family").members as Record<string, boolean>)[made.uid]).toBe(true);
    // The provisional ID still opens it, now under Fastmail's.
    expect(ok(await contacts.run(["getContact", "new-contact-1"]))).toMatchObject({ id: made.id, groupIds: ["g-family"] });
  });

  it("finds the card an earlier attempt made rather than adding it twice", async () => {
    const { fake, store, id } = await anne();
    const contacts = binding(id);
    ok(await contacts.run(["createContact", { name: "Amy Chen" }]));
    // Fastmail makes the card, but its answer is lost, so the apply fails and runs again.
    fake.loseReplyTo = "ContactCard/set";
    await contacts.apply();
    expect(store.cards.filter(each => (each.name as { full?: string } | undefined)?.full === "Amy Chen")).toHaveLength(1);
    await contacts.applyAll();
    expect(store.cards.filter(each => (each.name as { full?: string } | undefined)?.full === "Amy Chen")).toHaveLength(1);
    expect(ok(await contacts.run(["getContact", "new-contact-1"]))).toMatchObject({ name: "Amy Chen" });
  });

  it("edits only what is named, keeping what the API doesn't show", async () => {
    const { store, id } = await anne();
    const contacts = binding(id);
    const updated = ok(await contacts.run(["updateContact", "c-joe", {
      givenName: "Joseph",
      emails: [{ address: "joe.bloggs@work.example", label: "work", isPreferred: true }, { address: "jb@new.example" }],
      jobTitle: null,
    }])) as Contact;
    // The full name followed the parts it was built from.
    expect(updated).toMatchObject({ name: "Joseph Bloggs", givenName: "Joseph", jobTitle: null, company: "Acme" });
    expect((await contacts.actions())[0]!.description.title).toBe("Edit a Fastmail contact: Joe Bloggs <joe@home.example>");
    await contacts.applyAll();
    const joe = cardOf(store, "c-joe");
    expect(joe.media).toEqual({ m1: { kind: "photo", blobId: "Gphoto" } });
    expect(joe.notes).toEqual({ n1: { note: "Met at the 2024 conference." } });
    expect(joe.titles).toBeUndefined();
    // The kept address kept its custom label; the dropped one is gone.
    expect(joe.emails).toEqual({
      e1: { "@type": "EmailAddress", address: "joe.bloggs@work.example", label: "office", contexts: { work: true }, pref: 1 },
      e2: { "@type": "EmailAddress", address: "jb@new.example" },
    });
    expect(joe.phones).toEqual(cards()[0]!.phones);
  });

  it("keeps a full name the user wrote when only a part changes", async () => {
    const { store, id } = await anne();
    store.cards.find(each => each.id === "c-joe")!.name = {
      components: [{ kind: "given", value: "Joe" }, { kind: "surname", value: "Bloggs" }], full: "Dr Joe Bloggs",
    };
    const contacts = binding(id);
    expect(ok(await contacts.run(["updateContact", "c-joe", { surname: "Smith" }]))).toMatchObject({
      name: "Dr Joe Bloggs", surname: "Smith",
    });
  });

  it("refuses an edit that leaves nothing to show, and malformed details, submitting nothing", async () => {
    const { id } = await anne();
    const contacts = binding(id);
    expect(failure(await contacts.run(["updateContact", "c-zoe", { name: null, emails: [] }]))).toMatch(/needs a name/);
    expect(failure(await contacts.run(["createContact", { emails: [{ address: "nope" }] }]))).toMatch(/not an email address/);
    expect(failure(await contacts.run(["createContact", { name: "X", birthday: "1990-13-01" }]))).toMatch(/not a birthday/);
    expect(failure(await contacts.run(["createContact", {}]))).toMatch(/name, an email address or a phone number/);
    expect(await contacts.actions()).toEqual([]);
  });

  it("deletes a contact only with approval, hiding it at once", async () => {
    const { store, id } = await anne();
    const contacts = binding(id);
    ok(await contacts.run(["deleteContact", "c-rene"]));
    expect(await names(contacts.run(["listContacts"], ["next"]))).toEqual(["Joe Bloggs", "Zoe Adams", "0800 123 456"]);
    const [action] = await contacts.actions();
    expect(action!.description.autoApprovable).toBe(false);
    expect((await contacts.autoApprovable()).map(kind => kind.tag).toSorted()).toEqual(["contactEdit", "contactGroupEdit"]);
    await contacts.applyAll();
    expect(store.cards.some(each => each.id === "c-rene")).toBe(false);
  });

  it("creates, renames and empties a group, and deletes it keeping its members", async () => {
    const { store, id } = await anne();
    const contacts = binding(id);
    expect(ok(await contacts.run(["createGroup", "Book club", ["c-rene"]])))
      .toEqual({ id: "new-group-1", name: "Book club", memberIds: ["c-rene"] });
    ok(await contacts.run(["addToGroup", "new-group-1", ["c-zoe", "c-rene"]]));
    ok(await contacts.run(["renameGroup", "new-group-1", "Readers"]));
    expect(ok(await contacts.run(["removeFromGroup", "g-family", ["c-joe", "c-rene"]])))
      .toEqual({ id: "g-family", name: "Family", memberIds: ["c-zoe"] });
    expect(ok(await contacts.run(["listGroups"]))).toEqual([
      { id: "g-family", name: "Family", memberIds: ["c-zoe"] },
      { id: "new-group-1", name: "Readers", memberIds: ["c-rene", "c-zoe"] },
    ]);
    await contacts.applyAll();
    const readers = store.cards.find(each => (each.name as { full?: string } | undefined)?.full === "Readers")!;
    expect(readers.members).toEqual({ "urn:uuid:rene": true, "urn:uuid:zoe": true });
    expect(cardOf(store, "g-family").members).toEqual({ "urn:uuid:zoe": true, "urn:uuid:gone": true });

    ok(await contacts.run(["deleteGroup", "g-family"]));
    await contacts.applyAll();
    expect(store.cards.some(each => each.id === "g-family")).toBe(false);
    expect(store.cards.some(each => each.id === "c-zoe")).toBe(true);
  });

  it("changes nothing through a read-only address book", async () => {
    const { store, id } = await anne();
    store.cardsReadOnly = true;
    const contacts = binding(id);
    expect(failure(await contacts.run(["createContact", { name: "Amy" }]))).toMatch(/read-only access/);
    expect(await contacts.actions()).toEqual([]);
  });

  it("keeps each chat's pending changes on its own branch", async () => {
    const { id } = await anne();
    ok(await binding(id).branchHarness());
  });
});
