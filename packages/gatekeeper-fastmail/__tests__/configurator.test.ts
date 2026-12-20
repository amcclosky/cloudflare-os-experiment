// The configurator: the server side the frame calls, through the account entrypoint as the Workshop
// opens it, and the frame itself, rendered against a stand-in for the configurator runtime.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastmailConfiguratorFolder } from "../src/configurator/fastmail-configurator-types";
import configurator from "../src/configurator/fastmail-configurator-ui";
import contactsConfigurator from "../src/configurator/fastmail-contacts-configurator-ui";
import { CONTACTS_RESOURCE, CONTACTS_URL, MAILBOX_RESOURCE } from "../src/resources.js";
import { ALICE, CONTACTS, FakeFastmail, MAIL, type FakeEmail } from "./fake-fastmail";
import { connected, hooks } from "./harness";
import type { Outcome } from "./worker";

vi.mock("@gadgets/configurator-ui", () => ({
  h: (component: unknown, props: unknown, ...children: unknown[]) => ({ component, props: props ?? {}, children }),
  Field: "Field",
  HierarchyPicker: "HierarchyPicker",
  Notice: "Notice",
  RadioCards: "RadioCards",
  Section: "Section",
  TextInput: "TextInput",
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

function ok<T>(outcome: Outcome<T>): T {
  if ("error" in outcome) throw new Error(`Expected success, got: ${outcome.error}`);
  return outcome.ok;
}

/** Alice's connection, with a folder whose name a URL can't hold and two siblings of one name. */
async function alice() {
  const fake = new FakeFastmail().install();
  const store = fake.store(ALICE);
  store.mailboxes.push(
    { id: "mb-slash", name: "A/B", parentId: null, role: null },
    { id: "mb-twin1", name: "Twin", parentId: "mb-projects", role: null },
    { id: "mb-twin2", name: "Twin", parentId: "mb-projects", role: null },
    { id: "mb-later", name: "Later", parentId: "mb-inbox", role: null },
  );
  const receipt: FakeEmail = {
    id: "e5", threadId: "t5", mailboxIds: ["mb-receipts"], from: "shop@example.com", subject: "Receipt",
    receivedAt: "2026-12-15T00:00:00Z",
  };
  store.emails.push(receipt);
  const token = fake.token(ALICE);
  return { fake, token, id: await connected(fake, ALICE, token) };
}

const MAILBOX_TYPE = "mailbox";

/** Opens the configurator of `typeId` and makes one call on its `ui`, or none. */
const open = (id: string, typeId: string, step: [string?, ...unknown[]] = []) =>
  hooks().configurator(id, typeId, step) as Promise<Outcome<{ htmlLength: number; result?: unknown }>>;

const call = async (id: string, method: string, ...args: unknown[]) =>
  ok(await open(id, MAILBOX_TYPE, [method, ...args])).result;

describe("the configurator's server side", () => {
  it("opens for the mailbox type by ID or by its URL pattern, and for nothing else", async () => {
    const { id } = await alice();
    expect(MAILBOX_RESOURCE.id).toBe(MAILBOX_TYPE);
    expect(ok(await open(id, MAILBOX_TYPE)).htmlLength).toBeGreaterThan(1000);
    expect(ok(await open(id, MAILBOX_RESOURCE.urlPattern)).htmlLength).toBeGreaterThan(1000);
    expect(await open(id, "calendar")).toMatchObject({ error: expect.stringMatching(/no resource type/) });
  });

  it("lists the folder tree, saying which folders can't be bound and why", async () => {
    const { id } = await alice();
    const status = await call(id, "getStatus") as { state: string; username: string; folders: FastmailConfiguratorFolder[] };
    expect(status).toMatchObject({ state: "ready", username: ALICE.username });
    const byRef = new Map(status.folders.map(folder => [folder.ref, folder]));
    expect(byRef.get("folder:mb-projects")).toMatchObject({ parentRef: "mailbox", hasChildren: true });
    expect(byRef.get("folder:mb-receipts")).toMatchObject({ parentRef: "folder:mb-projects", hasChildren: false });
    expect(byRef.get("folder:mb-receipts")!.unbindable).toBeUndefined();
    expect(byRef.get("folder:mb-later")!.unbindable).toBeUndefined();
    expect(byRef.get("folder:mb-inbox")!.unbindable).toMatch(/Inbox can't be connected on its own/);
    expect(byRef.get("folder:mb-slash")!.unbindable).toMatch(/can't be written in a Fastmail link/);
    expect(byRef.get("folder:mb-twin1")!.unbindable).toMatch(/same name/);
    expect(byRef.get("folder:mb-twin2")!.unbindable).toMatch(/same name/);
  });

  it("writes a URL for a choice that binds that very folder, and reads it back", async () => {
    const { id } = await alice();
    const url = await call(id, "resourceUrlFor", "folder:mb-receipts") as string;
    expect(url).toBe("https://app.fastmail.com/mail/Projects/Receipts/");
    expect(await call(id, "locate", url)).toBe("folder:mb-receipts");
    expect(await call(id, "resourceUrlFor", "mailbox")).toBe("https://app.fastmail.com/mail/");
    expect(await call(id, "locate", "https://app.fastmail.com/mail/Inbox/")).toBe("mailbox");
    expect(await call(id, "locate", "https://app.fastmail.com/mail/inbox/Later/")).toBe("folder:mb-later");

    // The URL binds the folder the user chose: a binding by it reads that folder's mail.
    const outcome = await hooks().run(crypto.randomUUID(), { userObjectId: id, folderPath: ["Projects", "Receipts"] },
      [["listEmails"], ["next"]]);
    expect(ok(outcome)).toMatchObject([{ info: { id: "e5" } }]);
  });

  it("refuses to bind what can't be, and locates nothing it doesn't have", async () => {
    const { id } = await alice();
    for (const ref of ["folder:mb-inbox", "folder:mb-twin1", "folder:mb-gone", "repo:1"]) {
      expect(await open(id, MAILBOX_TYPE, ["resourceUrlFor", ref]))
        .toMatchObject({ error: expect.any(String) });
    }
    expect(await call(id, "locate", "https://app.fastmail.com/mail/Nope/")).toBeNull();
    expect(await call(id, "locate", "https://mail.google.com/mail/")).toBeNull();
  });

  it("counts what a search finds, says why one can't be connected, and writes and reads its URL", async () => {
    const { id } = await alice();
    expect(await call(id, "countSearch", "from:shop")).toEqual({ count: 1 });
    expect(await call(id, "countSearch", "in:Twin")).toEqual({ problem: expect.stringMatching(/More than one Fastmail folder is named Twin/) });
    expect(await call(id, "countSearch", "fromin:contacts")).toEqual({ problem: expect.stringMatching(/fromin:/) });
    const url = await call(id, "searchUrl", "from:shop in:Receipts") as string;
    expect(url).toBe("https://app.fastmail.com/mail/search:from%3Ashop+in%3AReceipts/");
    expect(await call(id, "searchIn", url)).toBe("from:shop in:Receipts");
    // A search this can't run still comes back to the form, for the user to fix.
    expect(await call(id, "searchIn", "https://app.fastmail.com/mail/search:fromin%3Acontacts/")).toBe("fromin:contacts");
    expect(await call(id, "searchIn", "https://app.fastmail.com/mail/Projects/")).toBeNull();
    expect(await call(id, "locate", url)).toBeNull();
    expect(await open(id, MAILBOX_TYPE, ["searchUrl", "fromin:contacts"])).toMatchObject({ error: expect.stringMatching(/fromin:/) });
  });

  it("asks for a reconnect once Fastmail refuses the token", async () => {
    const { id, fake, token } = await alice();
    fake.forget(token);
    expect(await call(id, "getStatus")).toMatchObject({ state: "unavailable", message: expect.stringMatching(/Reconnect/) });
  });
});

// ── the frame ──────────────────────────────────────────────────────

type Tree = { component: unknown; props: Record<string, unknown>; children: unknown[] };
type Picker = {
  root: { selectable: boolean };
  loadItems(request: { parentId: string; query: string; cursor: string | null }): Promise<{
    items: { id: string; selectable: boolean; kind: string; path?: { id: string }[] }[];
  }>;
};

function find(node: unknown, component: string): Tree | undefined {
  if (!node || typeof node !== "object") return undefined;
  const tree = node as Tree;
  if (tree.component === component) return tree;
  for (const child of (tree.children ?? []).flat()) {
    const found = find(child, component);
    if (found) return found;
  }
  return undefined;
}

const folder = (ref: string, name: string, parentRef: string, extra: Partial<FastmailConfiguratorFolder> = {}) =>
  ({ ref, name, parentRef, role: null, totalEmails: 3, unreadEmails: 1, hasChildren: false, ...extra });

const ready = Promise.resolve({
  state: "ready",
  username: "alice@fastmail.com",
  folders: [
    folder("folder:z", "Zebra", "mailbox"),
    folder("folder:trash", "Trash", "mailbox", { role: "trash" }),
    folder("folder:inbox", "Inbox", "mailbox", { role: "inbox", hasChildren: true, unbindable: "no" }),
    folder("folder:later", "Later", "folder:inbox"),
  ],
});

// The frame's callbacks, called here with only the context fields they read.
const spec = configurator as unknown as {
  isReady(context: { values: Record<string, unknown>; acceptedResourceUrlPatterns?: string[] }): boolean;
  render(context: unknown): Tree;
};

function picker(accepted: string[] | undefined): Picker {
  const ui = { getStatus: () => ready };
  const tree = spec.render({ values: {}, setValues: () => {}, ui, acceptedResourceUrlPatterns: accepted });
  return find(tree, "HierarchyPicker")!.props as unknown as Picker;
}

beforeAll(async () => {
  // The frame asks for the connection's status once, on first render.
  picker(undefined);
  await ready;
});

describe("the configurator frame", () => {
  it("holds the mailbox resource's own URL pattern", () => {
    expect(picker([MAILBOX_RESOURCE.urlPattern]).root.selectable).toBe(true);
    expect(spec.isReady({ values: { ref: "mailbox" }, acceptedResourceUrlPatterns: [MAILBOX_RESOURCE.urlPattern] })).toBe(true);
    expect(picker(["https://example.com/*"]).root.selectable).toBe(false);
    expect(spec.isReady({ values: { ref: "mailbox" }, acceptedResourceUrlPatterns: ["https://example.com/*"] })).toBe(false);
  });

  it("lists Fastmail's own folders first, and finds nested folders by name with where they live", async () => {
    const { loadItems } = picker(undefined);
    const top = await loadItems({ parentId: "mailbox", query: "", cursor: null });
    expect(top.items.map(item => item.id)).toEqual(["folder:inbox", "folder:trash", "folder:z"]);
    expect(top.items[0]).toMatchObject({ kind: "container", selectable: false });
    const found = await loadItems({ parentId: "mailbox", query: "LAT", cursor: null });
    expect(found.items).toMatchObject([{ id: "folder:later", selectable: true, path: [{ id: "folder:inbox" }] }]);
  });
});

describe("the contacts configurator", () => {
  const ANNE = {
    username: "anne@fastmail.com", accountId: "u4anne", capabilities: ["urn:ietf:params:jmap:core", MAIL, CONTACTS],
  };

  it("counts the contacts and groups a connection would bind, and binds the contacts URL", async () => {
    const fake = new FakeFastmail().install();
    fake.putCard(ANNE, { id: "c1", uid: "u1", kind: "individual", name: { full: "Joe" } });
    fake.putCard(ANNE, { id: "c2", uid: "u2", name: { full: "Zoe" } });
    fake.putCard(ANNE, { id: "g1", uid: "u3", kind: "group", name: { full: "Family" }, members: {} });
    const id = await connected(fake, ANNE);
    expect(ok(await open(id, CONTACTS_RESOURCE.urlPattern)).htmlLength).toBeGreaterThan(1000);
    expect(ok(await open(id, "contacts", ["getStatus"])).result)
      .toEqual({ state: "ready", username: ANNE.username, contacts: 2, groups: 1 });
    expect(ok(await open(id, "contacts", ["resourceUrl"])).result).toBe(CONTACTS_URL);
    // The URL it binds opens the contacts binding, and a mail URL still the mailbox.
    expect(ok(await hooks().resourceTypeFor(id, CONTACTS_URL))).toBe("contacts");
    expect(ok(await hooks().resourceTypeFor(id, "https://app.fastmail.com/mail/Projects/"))).toBe("mailbox");
  });

  it("says when the token can't reach contacts", async () => {
    const fake = new FakeFastmail().install();
    const id = await connected(fake, ALICE);
    expect(ok(await open(id, "contacts", ["getStatus"])).result)
      .toEqual({ state: "unavailable", message: expect.stringMatching(/Contacts scope/) });
  });

  it("holds the contacts resource's own URL pattern, and is ready once the connection is", async () => {
    const contactsSpec = contactsConfigurator as unknown as {
      render(context: object): unknown;
      isReady(context: { acceptedResourceUrlPatterns?: string[] }): boolean;
    };
    let resolve!: () => void;
    const loaded = new Promise<void>(done => { resolve = done; });
    const ui = { getStatus: async () => { setTimeout(resolve); return { state: "ready", username: "a", contacts: 1, groups: 0 }; } };
    contactsSpec.render({ values: {}, setValues: () => {}, ui, acceptedResourceUrlPatterns: undefined });
    expect(contactsSpec.isReady({ acceptedResourceUrlPatterns: [CONTACTS_RESOURCE.urlPattern] })).toBe(false);
    await loaded;
    expect(contactsSpec.isReady({ acceptedResourceUrlPatterns: [CONTACTS_RESOURCE.urlPattern] })).toBe(true);
    expect(contactsSpec.isReady({ acceptedResourceUrlPatterns: [MAILBOX_RESOURCE.urlPattern] })).toBe(false);
  });
});
