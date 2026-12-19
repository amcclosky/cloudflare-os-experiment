import { h, Notice, Section, type ConfiguratorUIRenderContext, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { RpcStub } from "capnweb";
import type {
  FastmailContactsConfiguratorRpc,
  FastmailContactsConfiguratorStatus as Status,
} from "./fastmail-contacts-configurator-types";

/** The gatekeeper as the frame holds it: a Cap'n Web stub. */
type Rpc = RpcStub<FastmailContactsConfiguratorRpc>;
type Values = Record<string, never>;
type Context = ConfiguratorUIRenderContext<Rpc, Values>;
type Connection = { state: "loading" } | { state: "failed"; message: string } | Status;

/**
 * The contacts resource's URL pattern. Must equal CONTACTS_RESOURCE.urlPattern (resources.ts);
 * __tests__/configurator.test.ts keeps the copies in step.
 */
const CONTACTS_PATTERN = "https://app.fastmail.com/contacts/*";

const errorMessage = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

let connection: Connection = { state: "loading" };
let asked: Promise<Status> | undefined;
// Re-renders with what has loaded. It changes no values, so it never invalidates the resource URL.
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

/** Whether the Workshop takes contacts. An older Workshop does not say, and takes any. */
const accepts = (accepted: readonly string[] | undefined) => accepted === undefined || accepted.includes(CONTACTS_PATTERN);

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function body(context: Context) {
  if (connection.state === "loading") return <Notice>Checking your Fastmail contacts…</Notice>;
  if (connection.state === "unavailable") return <Notice tone="error">{connection.message}</Notice>;
  if (connection.state === "failed") {
    return <Notice tone="error" action={{
      label: "Try again",
      onClick: () => {
        connection = { state: "loading" };
        loadStatus(context.ui).catch(() => {});
        rerender();
      },
    }}>{connection.message}</Notice>;
  }
  return <Notice>
    {`Connects all the contacts of ${connection.username}: ${count(connection.contacts, "contact", "contacts")} and `
      + `${count(connection.groups, "contact group", "contact groups")} now, and any added later. `
      + "A shared address book is not included."}
  </Notice>;
}

// Typed, not `satisfies`: this package emits declarations, which can't spell the inferred type.
const spec: ConfiguratorUISpec<Rpc, Values> = {
  initial: {},

  isReady({ acceptedResourceUrlPatterns }) {
    return accepts(acceptedResourceUrlPatterns) && connection.state === "ready";
  },

  async initialValuesFromResourceUrl() {
    return {};
  },

  resourceUrl({ ui }) {
    return ui.resourceUrl();
  },

  render(context) {
    rerender = () => context.setValues({});
    loadStatus(context.ui).catch(() => {});
    return <Section>{body(context)}</Section>;
  },
};

export default spec;
