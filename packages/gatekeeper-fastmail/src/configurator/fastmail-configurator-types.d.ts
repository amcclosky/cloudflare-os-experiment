// The contract between the Fastmail configurator frame and `FastmailConfiguratorUI`. The frame is
// transpiled on its own and can't import runtime code, so the shapes it trades are declared here.
// The frame never builds a resource URL: it trades refs, and the gatekeeper writes the URL a ref
// binds (`resourceUrlFor`).

/** One folder of the mailbox, as the picker lists it. */
export type FastmailConfiguratorFolder = {
  /** `folder:<jmapId>`. */
  ref: string;
  name: string;
  /** `mailbox` at the top level, otherwise the ref of the folder it sits in. */
  parentRef: string;
  /** What Fastmail uses the folder for (`inbox`, `sent`, `junk`, …), or null for the user's own. */
  role: string | null;
  totalEmails: number;
  unreadEmails: number;
  /** Whether other folders sit in it. */
  hasChildren: boolean;
  /** Why this folder can't be connected on its own, or absent when it can. Written for the user. */
  unbindable?: string;
};

/** What the connection shows, read once when the frame opens. */
export type FastmailConfiguratorStatus =
  | { state: "ready"; username: string; folders: FastmailConfiguratorFolder[] }
  | { state: "unavailable"; message: string };

export type FastmailConfiguratorValues = {
  /** What is chosen: `mailbox`, or a folder's ref. */
  ref?: string | null;
};

export interface FastmailConfiguratorRpc {
  /** The mailbox's address and folders. Rejections carry a message written for the user. */
  getStatus(): Promise<FastmailConfiguratorStatus>;
  /** The ref a resource URL names, or null when this connection has no such folder. */
  locate(resourceUrl: string): Promise<string | null>;
  /** The resource URL a ref binds. Throws, with why, for a folder that's gone or can't be bound. */
  resourceUrlFor(ref: string): Promise<string>;
}
