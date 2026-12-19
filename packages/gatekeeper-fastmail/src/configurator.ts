// The server side of the configurator frame: the mailbox's folders, and the resource URL a choice
// binds. The frame shows the user, not an agent, what their own token reaches, so nothing here is
// an observation.

import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { isCredentialsExpired } from "@gadgets/gatekeeper-kit/credentials";
import { RECONNECT_MESSAGE } from "./account.js";
import type { JmapConnection } from "./connection.js";
import type {
  FastmailConfiguratorFolder, FastmailConfiguratorRpc, FastmailConfiguratorStatus,
} from "./configurator/fastmail-configurator-types.js";
import type {
  FastmailContactsConfiguratorRpc, FastmailContactsConfiguratorStatus,
} from "./configurator/fastmail-contacts-configurator-types.js";
import { findFolder, folderNames, readFolders, type Folder } from "./folders.js";
import { CONTACTS_CAPABILITY } from "./jmap.js";
import { CONTACTS_URL, mailboxUrl, parseMailboxUrl } from "./resources.js";
import { NO_CONTACTS_MESSAGE } from "./contacts-session.js";

const MAILBOX_REF = "mailbox";
const FOLDER_REF = /^folder:(.+)$/;

const folderRef = (id: string) => `folder:${id}`;

/**
 * The URL that binds `folder`, or why none does. A folder is bound by its path of names, so one
 * whose path the URL grammar can't write, or which another folder's path matches, can't be.
 */
function bindFolder(folders: readonly Folder[], folder: Folder): { url: string } | { unbindable: string } {
  if (folder.role === "inbox" && folder.parentId === null) {
    return {
      unbindable: "The Inbox can't be connected on its own. Choose all mail above, or a folder inside the Inbox.",
    };
  }
  const names = folderNames(folders, folder);
  let url: string;
  try {
    url = mailboxUrl({ folderPath: names });
  } catch {
    return { unbindable: "This folder's name can't be written in a Fastmail link, so it can't be connected." };
  }
  const found = findFolder(folders, names);
  if (!("folder" in found) || found.folder.id !== folder.id) {
    return { unbindable: "Another folder has the same name in the same place, so this one can't be connected." };
  }
  return { url };
}

@validateRpc()
export class FastmailConfiguratorUI extends RpcTarget implements FastmailConfiguratorRpc {
  readonly #connection: JmapConnection;

  constructor(connection: JmapConnection) {
    super();
    this.#connection = connection;
  }

  async getStatus(): Promise<FastmailConfiguratorStatus> {
    try {
      return await this.#connection.run(async (_, mailbox) => {
        const folders = await readFolders(this.#connection);
        const parents = new Set(folders.map(folder => folder.parentId));
        return {
          state: "ready",
          username: mailbox.username,
          folders: folders.map((folder): FastmailConfiguratorFolder => {
            const bound = bindFolder(folders, folder);
            return {
              ref: folderRef(folder.id),
              name: folder.name,
              parentRef: folder.parentId === null ? MAILBOX_REF : folderRef(folder.parentId),
              role: folder.role,
              totalEmails: folder.totalEmails,
              unreadEmails: folder.unreadEmails,
              hasChildren: parents.has(folder.id),
              ...("unbindable" in bound ? { unbindable: bound.unbindable } : {}),
            };
          }),
        };
      });
    } catch (error) {
      if (isCredentialsExpired(error)) return { state: "unavailable", message: RECONNECT_MESSAGE };
      throw error;
    }
  }

  async locate(resourceUrl: string): Promise<string | null> {
    let folderPath: string[] | null;
    try {
      ({ folderPath } = parseMailboxUrl(resourceUrl));
    } catch {
      return null;
    }
    if (folderPath === null) return MAILBOX_REF;
    const found = findFolder(await readFolders(this.#connection), folderPath);
    return "folder" in found ? folderRef(found.folder.id) : null;
  }

  async resourceUrlFor(ref: string): Promise<string> {
    if (ref === MAILBOX_REF) return mailboxUrl({ folderPath: null });
    const id = FOLDER_REF.exec(ref)?.[1];
    if (id === undefined) throw new Error("That isn't something this connection can bind.");
    const folders = await readFolders(this.#connection);
    const folder = folders.find(each => each.id === id);
    if (folder === undefined) throw new Error("That folder is no longer in this Fastmail account.");
    const bound = bindFolder(folders, folder);
    if ("unbindable" in bound) throw new Error(bound.unbindable);
    return bound.url;
  }
}

/** The contacts frame's server side: whether the token reaches contacts, and how many there are. */
@validateRpc()
export class FastmailContactsConfiguratorUI extends RpcTarget implements FastmailContactsConfiguratorRpc {
  readonly #connection: JmapConnection;

  constructor(connection: JmapConnection) {
    super();
    this.#connection = connection;
  }

  async getStatus(): Promise<FastmailContactsConfiguratorStatus> {
    try {
      return await this.#connection.run(async (_, mailbox) => {
        if (mailbox.contactsAccountId !== mailbox.accountId) return { state: "unavailable", message: NO_CONTACTS_MESSAGE };
        const results = await this.#connection.request(accountId => [
          ["ContactCard/query", { accountId, filter: { kind: "group" }, calculateTotal: true, limit: 0 }, "g"],
          ["ContactCard/query", { accountId, calculateTotal: true, limit: 0 }, "a"],
        ], [CONTACTS_CAPABILITY]);
        const groups = (results.get("g") as { total?: number }).total ?? 0;
        const all = (results.get("a") as { total?: number }).total ?? 0;
        return { state: "ready", username: mailbox.username, contacts: Math.max(all - groups, 0), groups };
      });
    } catch (error) {
      if (isCredentialsExpired(error)) return { state: "unavailable", message: RECONNECT_MESSAGE };
      throw error;
    }
  }

  async resourceUrl(): Promise<string> {
    return CONTACTS_URL;
  }
}
