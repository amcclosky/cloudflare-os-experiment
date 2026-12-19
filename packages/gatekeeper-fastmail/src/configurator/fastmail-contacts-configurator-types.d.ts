// The contract between the Fastmail contacts configurator frame and
// `FastmailContactsConfiguratorUI`. The frame is transpiled on its own and can't import runtime
// code, so the shapes it trades are declared here. There is nothing to choose: the frame shows
// what will be connected, and binds the one contacts URL.

/** What the connection shows, read once when the frame opens. */
export type FastmailContactsConfiguratorStatus =
  | { state: "ready"; username: string; contacts: number; groups: number }
  | { state: "unavailable"; message: string };

export interface FastmailContactsConfiguratorRpc {
  /** The account's address and how many contacts and groups it has. Rejections carry a message written for the user. */
  getStatus(): Promise<FastmailContactsConfiguratorStatus>;
  /** The resource URL that binds the account's contacts. */
  resourceUrl(): Promise<string>;
}
