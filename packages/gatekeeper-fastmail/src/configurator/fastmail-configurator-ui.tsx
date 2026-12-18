import {
  Field, h, HierarchyPicker, Notice, Section,
  type ConfiguratorUIHierarchyAncestor as Ancestor, type ConfiguratorUIHierarchyItem as Item,
  type ConfiguratorUIHierarchyPage as Page, type ConfiguratorUIHierarchyRequest as PickerRequest,
  type ConfiguratorUIRenderContext, type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type { RpcStub } from "capnweb";
import type {
  FastmailConfiguratorFolder as Folder,
  FastmailConfiguratorRpc,
  FastmailConfiguratorStatus as Status,
  FastmailConfiguratorValues as Values,
} from "./fastmail-configurator-types";

/** The gatekeeper as the frame holds it: a Cap'n Web stub. */
type Rpc = RpcStub<FastmailConfiguratorRpc>;
type Context = ConfiguratorUIRenderContext<Rpc, Values>;
type Connection = { state: "loading" } | { state: "failed"; message: string } | Status;
type Ready = Extract<Status, { state: "ready" }>;

/**
 * The mailbox resource's URL pattern. Must equal MAILBOX_RESOURCE.urlPattern (resources.ts);
 * __tests__/configurator.test.ts keeps the copies in step.
 */
const MAILBOX_PATTERN = "https://app.fastmail.com/mail/*";
const MAILBOX = "mailbox";

const FIELD_LABEL = "What to connect";
const SEARCH_PLACEHOLDER = "Search folder names";
const ROOT_SUBTITLE = "Every folder, including ones added later";
const FOLDER_CHOICE = "The mail in this folder, not in the folders inside it";

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

// -- the connection -----------------------------------------------------------------------------

let connection: Connection = { state: "loading" };
let asked: Promise<Status> | undefined;
/** A pre-filled resource URL this connection has no folder for. */
let missing: string | null = null;
// Re-renders with what has loaded. Every render installs its own, so a late reply reaches the
// current tree. It changes no values, so it never invalidates a resource URL being collected.
let rerender: () => void = () => {};

/** The connection's status, asked once; a failure is forgotten so Try again asks afresh. */
function loadStatus(ui: Rpc): Promise<Status> {
  asked ??= ui.getStatus().then(status => {
    connection = status;
    rerender();
    return status;
  }, error => {
    asked = undefined;
    connection = { state: "failed", message: errorMessage(error, "Couldn't reach Fastmail.") };
    rerender();
    throw error;
  });
  return asked;
}

/** Whether the Workshop takes a mailbox. An older Workshop does not say, and takes any. */
const accepts = (accepted: readonly string[] | undefined) => accepted === undefined || accepted.includes(MAILBOX_PATTERN);

// -- icons --------------------------------------------------------------------------------------

const ICON_PATHS = {
  mailbox: "M2 3.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1m.5 1.9v5.6h11V5.4L8 9.1zM3.6 5 8 7.9 12.4 5z",
  folder: "M1.5 3.5a1 1 0 0 1 1-1h3.6l1.5 1.5h5.9a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1zm1.5.5v8.5h10v-7H6.9L5.4 4z",
};

const ICONS: Record<string, unknown> = Object.fromEntries(Object.entries(ICON_PATHS).map(([name, d]) => [name,
  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    <path d={d} fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" />
  </svg>]));

// -- the picker's nodes -------------------------------------------------------------------------

/** Fastmail's own folders first, in its sidebar's order, then the user's by name. */
const ROLE_ORDER = ["inbox", "snoozed", "archive", "drafts", "sent", "junk", "trash"];
const rank = (folder: Folder) => {
  const index = folder.role === null ? -1 : ROLE_ORDER.indexOf(folder.role);
  return index === -1 ? ROLE_ORDER.length : index;
};
const byPlace = (a: Folder, b: Folder) => rank(a) - rank(b) || a.name.localeCompare(b.name);

function messages(folder: Folder): string {
  return folder.totalEmails === 1 ? "1 message" : `${folder.totalEmails} messages`;
}

function toAncestor(folder: Folder, accepted: readonly string[] | undefined): Ancestor {
  return {
    id: folder.ref,
    title: folder.name,
    icon: "folder",
    selectable: accepts(accepted) && folder.unbindable === undefined,
    unselectableReason: folder.unbindable,
    choice: { title: `Only ${folder.name}`, subtitle: FOLDER_CHOICE },
  };
}

/** The folders above `folder`, outermost first. */
function ancestors(status: Ready, folder: Folder): Folder[] {
  const byRef = new Map(status.folders.map(each => [each.ref, each]));
  const above: Folder[] = [];
  for (let parent = byRef.get(folder.parentRef); parent && !above.includes(parent); parent = byRef.get(parent.parentRef)) {
    above.unshift(parent);
  }
  return above;
}

/** A folder as the picker lists it; a located one (a search result, a pre-fill) says where it lives. */
function toItem(status: Ready, folder: Folder, accepted: readonly string[] | undefined, located = false): Item {
  return {
    ...toAncestor(folder, accepted),
    kind: folder.hasChildren ? "container" : "leaf",
    subtitle: messages(folder),
    meta: folder.unreadEmails > 0 ? `${folder.unreadEmails} unread` : undefined,
    path: located ? ancestors(status, folder).map(each => toAncestor(each, accepted)) : undefined,
  };
}

async function loadPage({ ui, acceptedResourceUrlPatterns: accepted }: Context, { parentId, query }: PickerRequest): Promise<Page> {
  const status = await loadStatus(ui);
  if (status.state !== "ready") return { items: [], unavailable: status.message };
  const needle = query.trim().toLowerCase();
  const found = needle
    ? status.folders.filter(folder => folder.name.toLowerCase().includes(needle))
    : status.folders.filter(folder => folder.parentRef === parentId);
  return {
    items: found.toSorted(byPlace).map(folder => toItem(status, folder, accepted, Boolean(needle))),
    notice: found.length === 0 && needle ? "No folder has that in its name." : undefined,
  };
}

/** The folder a value names, with where it lives. */
async function loadNode({ ui, acceptedResourceUrlPatterns: accepted }: Context, ref: string): Promise<Item | null> {
  const status = await loadStatus(ui);
  if (status.state !== "ready") return null;
  const folder = status.folders.find(each => each.ref === ref);
  return folder ? toItem(status, folder, accepted, true) : null;
}

// -- rendering ----------------------------------------------------------------------------------

function picker(context: Context, username: string, disabled = false) {
  const { values, setValues, acceptedResourceUrlPatterns: accepted } = context;
  return <Field label={FIELD_LABEL}>
    <HierarchyPicker
      name="ref"
      value={disabled ? null : values.ref ?? null}
      // The placeholder's root is its own, so the real picker starts afresh rather than keep its load.
      root={{
        id: disabled ? "loading" : MAILBOX, title: username, subtitle: ROOT_SUBTITLE, icon: "mailbox",
        selectable: accepts(accepted),
      }}
      icons={ICONS}
      searchPlaceholder={SEARCH_PLACEHOLDER}
      loadItems={disabled ? () => new Promise(() => {}) : request => loadPage(context, request)}
      loadItem={ref => loadNode(context, ref)}
      onChange={next => {
        if (next !== null) missing = null;
        setValues({ ref: next });
      }}
      disabled={disabled}
    />
  </Field>;
}

function failure(context: Context) {
  if (connection.state === "unavailable") return <Notice tone="error">{connection.message}</Notice>;
  if (connection.state !== "failed") return null;
  return <Notice tone="error" action={{
    label: "Try again",
    onClick: () => {
      connection = { state: "loading" };
      loadStatus(context.ui).catch(() => {});
      rerender();
    },
  }}>{connection.message}</Notice>;
}

// Typed, not `satisfies`: this package emits declarations, which can't spell the inferred type.
const spec: ConfiguratorUISpec<Rpc, Values> = {
  initial: {},

  isReady({ values, acceptedResourceUrlPatterns }) {
    return typeof values.ref === "string" && accepts(acceptedResourceUrlPatterns) && connection.state === "ready";
  },

  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    let ref: string | null;
    try {
      ref = await ui.locate(resourceUrl);
    } catch {
      ref = null;
    }
    // Never a fallback to the whole mailbox: that would bind all mail in place of one folder.
    if (ref === null) missing = resourceUrl;
    return ref === null ? {} : { ref };
  },

  resourceUrl({ values, ui }) {
    if (!values.ref) throw new Error("Choose what to connect.");
    return ui.resourceUrlFor(values.ref);
  },

  render(context) {
    rerender = () => context.setValues({});
    loadStatus(context.ui).catch(() => {});
    const refused = failure(context);
    if (refused) return <Section>{refused}</Section>;
    return <Section>
      {missing !== null && !context.values.ref
        ? <Notice>{`This Fastmail account has no folder at ${missing}. Choose what to connect.`}</Notice>
        : null}
      {connection.state === "ready" ? picker(context, connection.username) : picker(context, "Fastmail", true)}
    </Section>;
  },
};

export default spec;
