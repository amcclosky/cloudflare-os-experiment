import { describe, expect, it } from "vitest";
import { matchesResourceUrlPattern } from "@gadgets/workshop-shared/gatekeeper";
import {
  CONTACTS_RESOURCE,
  CONTACTS_URL,
  MAILBOX_RESOURCE,
  accountSubresourceId,
  isContactsUrl,
  mailboxUrl,
  parseAccountSubresourceId,
  parseMailboxUrl,
} from "../src/resources.js";
import { GatekeeperVendor } from "../src/fastmail.js";
import TYPES from "../src/types.txt";

describe("mailbox URLs", () => {
  it("reads the mail root and the Inbox as the whole mailbox", () => {
    for (const url of [
      "https://app.fastmail.com/mail/",
      "https://app.fastmail.com/mail",
      "https://app.fastmail.com/mail/Inbox/?u=abc123",
      "https://app.fastmail.com/mail/inbox/",
    ]) {
      expect(parseMailboxUrl(url)).toEqual({ folderPath: null });
    }
  });

  it("reads a nested folder by its names, top level first", () => {
    expect(parseMailboxUrl("https://app.fastmail.com/mail/Inbox/Receipts%202026/#x"))
      .toEqual({ folderPath: ["Inbox", "Receipts 2026"] });
    expect(parseMailboxUrl("https://app.fastmail.com/mail/Proj%C3%A9ts/Q4/"))
      .toEqual({ folderPath: ["Projéts", "Q4"] });
  });

  it("round-trips folder names that need escaping", () => {
    const target = { folderPath: ["Clients & Partners", "Ünïcode", "100% done"] };
    const url = mailboxUrl(target);
    expect(matchesResourceUrlPattern(MAILBOX_RESOURCE.urlPattern, url)).toBe(true);
    expect(parseMailboxUrl(url)).toEqual(target);
    expect(parseMailboxUrl(mailboxUrl({ folderPath: null }))).toEqual({ folderPath: null });
  });

  it("refuses other origins, other paths and impossible folder names", () => {
    for (const url of [
      "https://www.fastmail.com/mail/",
      "http://app.fastmail.com/mail/",
      "https://app.fastmail.com/contacts/",
      "https://app.fastmail.com/mail/a%2Fb/",
      "https://app.fastmail.com/mail/%2E%2E/",
      "https://app.fastmail.com/mail/bad%0Aname/",
      "https://app.fastmail.com/mail/%E0%A4%A/",
      `https://app.fastmail.com/mail/${"a/".repeat(33)}`,
      "not a url",
    ]) {
      expect(() => parseMailboxUrl(url), url).toThrow();
    }
  });

  it("refuses links to a message, the composer or a search", () => {
    for (const url of [
      "https://app.fastmail.com/mail/Inbox/T1a2b3c4d5e.M6f7a8b9c0d?u=abc123",
      "https://app.fastmail.com/mail/Receipts/T1a2b.M3c4d/",
      "https://app.fastmail.com/mail/Inbox/compose/",
      "https://app.fastmail.com/mail/search:msgid:abc/",
    ]) {
      expect(() => parseMailboxUrl(url), url).toThrow(/message or a page/);
    }
    // A folder name with a dot that isn't a message ID stays a folder.
    expect(parseMailboxUrl("https://app.fastmail.com/mail/v1.2/"))
      .toEqual({ folderPath: ["v1.2"] });
  });

  it("writes URLs only for targets the parser can produce", () => {
    for (const folderPath of [["Inbox"], ["INBOX"], [], [""], ["."], [".."], ["a/b"]]) {
      expect(() => mailboxUrl({ folderPath }), JSON.stringify(folderPath)).toThrow();
    }
    // The Inbox is bindable as a parent of another folder.
    expect(parseMailboxUrl(mailboxUrl({ folderPath: ["Inbox", "Later"] })))
      .toEqual({ folderPath: ["Inbox", "Later"] });
  });
});

describe("contacts URLs", () => {
  it("bind Fastmail's contacts page, or any page under it, and nothing else", () => {
    expect(matchesResourceUrlPattern(CONTACTS_RESOURCE.urlPattern, CONTACTS_URL)).toBe(true);
    for (const url of [CONTACTS_URL, "https://app.fastmail.com/contacts", "https://app.fastmail.com/contacts/group/abc?u=1"]) {
      expect(isContactsUrl(url), url).toBe(true);
    }
    for (const url of [
      "https://app.fastmail.com/contactsx/", "https://app.fastmail.com/mail/contacts/", "http://app.fastmail.com/contacts/",
      "https://www.fastmail.com/contacts/", "not a url",
    ]) {
      expect(isContactsUrl(url), url).toBe(false);
    }
  });
});

describe("account subresource IDs", () => {
  it("round-trips a JMAP account ID and refuses any other kind of ID", () => {
    const id = accountSubresourceId("u1a2b3c4d");
    expect(id).toBe("account/u1a2b3c4d");
    expect(parseAccountSubresourceId(id)).toBe("u1a2b3c4d");
    expect(() => parseAccountSubresourceId("gmail/user/123")).toThrow();
    expect(() => parseAccountSubresourceId("account/a/folder/b")).toThrow();
    expect(() => parseAccountSubresourceId("global")).toThrow();
  });
});

describe("agent types", () => {
  it("are the text of types.d.ts", async () => {
    expect(TYPES).toContain("export interface FastmailMailboxSession");
    expect(TYPES).toContain("export interface FastmailScopedSession");
    expect(TYPES).toContain("export interface FastmailContactsSession");
    // Called directly: the vendor's describe-time methods read neither env nor ctx.
    const vendor = Object.create(GatekeeperVendor.prototype) as GatekeeperVendor;
    expect(await vendor.getTypeScriptTypes()).toBe(TYPES);
  });

  it("stay within Latin-1, which upstream's release requires of a Worker bundle and minifying can't fix here", () => {
    expect([...TYPES].filter(char => char.codePointAt(0)! > 0xFF)).toEqual([]);
  });
});
