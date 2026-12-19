// Test worker for the workerd suite. Re-exports the production entrypoints and adds what stands in
// for the Workshop: `TestCallback`, the connect callback, and `TestHooks`, which reaches accounts
// and the gatekeeper as the Workshop and the overseer do.
//
// `TestHooks` is a Durable Object because a gatekeeper class from `ctx.exports.X({props})` is only
// reachable through `ctx.facets`, as the overseer instantiates one. A stub to a facet, or to a
// session it mints, can't be handed to the test, so TestHooks runs each scenario itself -- a chain
// of calls on a session -- and returns the result as plain data.

import { RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { GatekeeperTestHost, runBranchHarness } from "@gadgets/gatekeeper-kit/testing";
import type {
  ActionDescription, ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, ConnectHandoff,
  Gatekeeper, GatekeeperConnectCallback, GitCache, HookController, HookDescription, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { FastmailEmailEntry, FastmailEmailInfo } from "../src/types.js";
import type { AccountProps, FastmailAccount } from "../src/account.js";
import {
  FastmailContactsGatekeeper, FastmailMailboxGatekeeper, FastmailUser, FastmailVerifier, type MailboxProps,
} from "../src/fastmail.js";

export { default } from "../src/index.js";
// The PDF renderer, which the pool's Worker exports beside the gatekeeper, as the deploy binds it.
export { PdfRenderer } from "@gadgets/pdf-renderer";
// Named, not `export *`: the pool discovers `ctx.exports` by statically analyzing this entry file
// alone, so every entrypoint and Durable Object class has to be listed by name here.
export {
  FastmailAccount,
  FastmailContactsGatekeeper,
  FastmailHookController,
  FastmailHookDriver,
  FastmailMailboxGatekeeper,
  FastmailUser,
  FastmailVerifier,
  GatekeeperVendor,
} from "../src/index.js";

/** The binding, as the overseer runs it: a facet. */
export class TestGatekeeper extends FastmailMailboxGatekeeper {}

/** A contacts binding, as the overseer runs it. */
export class TestContactsGatekeeper extends FastmailContactsGatekeeper {}

/** What a scenario opens: a mailbox binding, or a contacts binding (props without `folderPath`). */
export type BindingProps = MailboxProps | AccountProps;

/**
 * The verifier entrypoint, reachable for tests: under the capnweb-validate vite plugin a decorated
 * `WorkerEntrypoint` is not registered in `ctx.exports`, and an undecorated subclass is.
 */
export class TestVerifier extends FastmailVerifier {}

/** The account entrypoint, reachable for tests for the same reason as `TestVerifier`. */
export class TestUser extends FastmailUser {}

/**
 * Stands for the Workers AI binding, as upstream's Google tests fake it: it reads "Harbour Ledger"
 * on every image, and converts a PDF to no text unless the PDF says what it converts to, in an
 * object `<< /FakeAiMarkdown <...> >>` holding the Markdown's characters in hexadecimal.
 */
export class FakeAi extends WorkerEntrypoint<Cloudflare.Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.url.includes("/markdown/")) {
      const { files } = await request.json<{ files: { data: string }[] }>();
      const said = /\/FakeAiMarkdown <([0-9a-f]*)>/.exec(atob(files[0]!.data))?.[1];
      return Response.json({
        result: [{
          id: "conversion-1", name: "file.pdf", mimeType: "application/pdf", format: "markdown", tokens: 9,
          data: said?.replace(/../g, code => String.fromCharCode(parseInt(code, 16)))
            ?? "# file.pdf\n## Contents\n### Page 1\n\n\n",
        }],
        success: true,
      });
    }
    await request.arrayBuffer();
    return new Response('data: {"response":"Harbour Ledger"}\n\ndata: [DONE]\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
  }
}

/** How many first connects each account completed, and how often it reported its token dead. */
const completions = new Map<string, number>();
const expiredNotices = new Map<string, number>();

/** The Workshop's connect callback. A reconnect's handoff carries its stage id as the ticket. */
export class TestCallback extends WorkerEntrypoint<Cloudflare.Env, AccountProps> {
  async credentialsExpired(): Promise<void> {
    const id = this.ctx.props.userObjectId;
    expiredNotices.set(id, (expiredNotices.get(id) ?? 0) + 1);
  }

  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: `stage:${stageId}` };
  }

  async complete(): Promise<ConnectHandoff> {
    const id = this.ctx.props.userObjectId;
    completions.set(id, (completions.get(id) ?? 0) + 1);
    return { targetOrigin: "http://localhost:8787", ticket: "connected" };
  }
}

/**
 * An approval queue that records the observations it is asked to authorize, and refuses on demand,
 * the actions submitted to it, which it holds, and the hooks bound through it, whose controllers it
 * keeps in storage, where the overseer would.
 */
class RecordingQueue extends RpcTarget {
  readonly observations: ObservationDescription[] = [];
  readonly actions: { id: number; description: ActionDescription }[] = [];
  readonly hooks: HookDescription[] = [];
  refuse = false;

  constructor(private readonly storage: DurableObjectStorage, private readonly facetName: string) {
    super();
  }

  async bindHook(controller: Fetcher<HookController<RpcTarget>>, _callback: unknown, description: HookDescription): Promise<void> {
    this.storage.kv.put(`hook:${this.facetName}:${this.hooks.length}`, controller);
    this.hooks.push(description);
  }

  async submitAction(id: number, description: ActionDescription): Promise<void> {
    this.actions.push({ id, description });
  }

  async holdsAction(id: number): Promise<boolean> {
    return this.actions.some(action => action.id === id);
  }

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    this.observations.push(description);
    if (this.refuse) throw new Error("The approval queue refused this observation.");
  }
}

/** The git cache the Workshop hands `applyActions()`, which this gatekeeper never calls. */
class NoGitCache extends RpcTarget {}

/** A call's result as plain data: an expected rejection crossing RPC also reports as unhandled. */
export type Outcome<T> = { ok: T } | { error: string };

async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One step of a scenario, applied to the previous step's result: a method name and its arguments,
 * a property name with a leading dot (`[".email"]`), or an array index (`[0]`). Properties are
 * marked because every RPC stub looks callable.
 */
export type Step = [string | number, ...unknown[]];

/** A result as plain data: capabilities dropped, bytes as text, a PDF's `text` stream read whole. */
async function plain(value: unknown): Promise<unknown> {
  if (value instanceof ArrayBuffer) return { bytes: new TextDecoder().decode(value) };
  const text = (value as { text?: unknown } | null)?.text;
  if (text instanceof ReadableStream) return plain({ ...value as object, text: await new Response(text).text() });
  return JSON.parse(JSON.stringify(value ?? null)) as unknown;
}

/** What a facet's hooks have received, and how they behave when fired. */
type HookState = {
  received: FastmailEmailInfo[];
  firings: number;
  /** Throw from this many deliveries before taking one. */
  failures: number;
  /** Flag each message delivered, through the capability the hook receives. */
  flag: boolean;
  /** The branch each firing runs on. */
  branch: BranchView;
};

/** A gadget's new-mail hook: records each message, optionally failing first or flagging it. */
class RecordingHook extends RpcTarget {
  constructor(private readonly state: HookState) {
    super();
  }

  async receiveEmail({ info, email }: FastmailEmailEntry): Promise<void> {
    if (this.state.failures > 0) {
      this.state.failures--;
      throw new Error("The test hook failed.");
    }
    this.state.received.push(info);
    if (this.state.flag) await email.flag();
  }
}

/** The overseer's HookInitiator: each firing reaches the TestHooks object, for the facet that bound it. */
export class TestHookInitiator extends WorkerEntrypoint<Cloudflare.Env, { hooks: string; facetName: string }> {
  startHook() {
    const { TEST_HOOKS } = this.env as unknown as { TEST_HOOKS: DurableObjectNamespace<TestHooks> };
    return TEST_HOOKS.get(TEST_HOOKS.idFromString(this.ctx.props.hooks)).startHook(this.ctx.props.facetName);
  }
}

type TestExports = {
  TestGatekeeper(options: { props: MailboxProps }): DurableObjectClass;
  TestContactsGatekeeper(options: { props: AccountProps }): DurableObjectClass;
  TestVerifier(options: { props: AccountProps }): Fetcher;
  TestUser(options: { props: AccountProps }): Fetcher<FastmailUser>;
  TestCallback(options: { props: AccountProps }): Fetcher<GatekeeperConnectCallback>;
  TestHookInitiator(options: { props: { hooks: string; facetName: string } }): Fetcher;
  FastmailAccount: DurableObjectNamespace<FastmailAccount>;
};

type Callable = Record<string, unknown> & Partial<Disposable>;

type GatekeeperFacet = {
  startSession(queue: RecordingQueue | RpcStub<ApprovalQueue>, branch?: BranchView): Promise<Callable>;
  applyActions(branch: BranchView, actions: number[], cache: RpcStub<GitCache>): Promise<ApplyActionsResult>;
  stageActions(branch: BranchView, actions: number[]): Promise<void>;
  rejectAction(action: number): Promise<{ restart?: boolean; rejected?: number[] }>;
  getAutoApprovableActions(): Promise<ActionKind[]>;
  verifyObserverAccess(observers: { id: string; verifier: Fetcher }[], subresources: string[]):
    Promise<{ allowedObserverIds: string[] }>;
};

export class TestHooks extends GatekeeperTestHost<BindingProps, Cloudflare.Env> {
  readonly #queues = new Map<string, RecordingQueue>();
  readonly #hooks = new Map<string, HookState>();

  protected gatekeeperClass(props: BindingProps): DurableObjectClass<Gatekeeper<unknown>> {
    return ("folderPath" in props
      ? this.#exports.TestGatekeeper({ props })
      : this.#exports.TestContactsGatekeeper({ props })) as DurableObjectClass<Gatekeeper<unknown>>;
  }

  get #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  #account(userObjectId: string) {
    const { FastmailAccount } = this.#exports;
    return FastmailAccount.get(FastmailAccount.idFromString(userObjectId));
  }

  /**
   * The binding named `facetName`, made with `props` on first use, storage and all, and reached
   * through the host's `ctx.restore()`, as the overseer reaches it, so its own works too.
   */
  async #gatekeeper(facetName: string, props: BindingProps): Promise<GatekeeperFacet> {
    return await this.gatekeeper(facetName, props) as unknown as GatekeeperFacet;
  }

  #queue(facetName: string): RecordingQueue {
    let queue = this.#queues.get(facetName);
    if (!queue) this.#queues.set(facetName, queue = new RecordingQueue(this.ctx.storage, facetName));
    return queue;
  }

  #hook(facetName: string): HookState {
    let state = this.#hooks.get(facetName);
    if (!state) {
      this.#hooks.set(facetName, state = { received: [], firings: 0, failures: 0, flag: false, branch: { branch: null } });
    }
    return state;
  }

  /** Opens a session on the binding, on `branch` if given, runs `steps` on it, and returns the last result. */
  override async run(facetName: string, props: BindingProps, steps: Step[], branch?: BranchView): Promise<Outcome<unknown>> {
    return await outcome(async () => {
      const session = await (await this.#gatekeeper(facetName, props)).startSession(this.#queue(facetName), branch);
      let current: unknown = session;
      try {
        for (const [name, ...args] of steps) {
          const target = current as Record<string | number, unknown>;
          if (name === "subscribeNewEmails") {
            using hook = new RpcStub(new RecordingHook(this.#hook(facetName)));
            current = await (target[name] as (hook: unknown) => Promise<unknown>)(hook);
            continue;
          }
          current = typeof name === "number" ? target[name]
            : name.startsWith(".") ? await target[name.slice(1)]
              : await (target[name] as (...rest: unknown[]) => Promise<unknown>)(...args);
        }
      } finally {
        session[Symbol.dispose]?.();
      }
      // Read once the session is gone, as an agent may read a PDF's text it was handed.
      return await plain(current);
    });
  }

  /** The actions submitted on the binding, with how each was described. */
  actions(facetName: string): { id: number; description: ActionDescription }[] {
    return this.#queue(facetName).actions;
  }

  /** Applies the binding's actions, as the Workshop does once they are approved. */
  async apply(facetName: string, props: BindingProps, ids: number[]): Promise<Outcome<ApplyActionsResult>> {
    return await outcome(async () => (await this.#gatekeeper(facetName, props))
      .applyActions({ branch: null }, ids, new RpcStub(new NoGitCache()) as unknown as RpcStub<GitCache>));
  }

  async reject(facetName: string, props: BindingProps, id: number): Promise<Outcome<unknown>> {
    return await outcome(async () => await plain(await (await this.#gatekeeper(facetName, props)).rejectAction(id)));
  }

  async autoApprovable(facetName: string, props: BindingProps): Promise<ActionKind[]> {
    return await plain(await (await this.#gatekeeper(facetName, props)).getAutoApprovableActions()) as ActionKind[];
  }

  /**
   * Upstream's branch harness against the binding: each case submits a folder (on a contacts
   * binding, a contact group) named by its marker and reads it back from the listing.
   */
  async branchHarness(facetName: string, props: BindingProps): Promise<Outcome<void>> {
    const facet = await this.#gatekeeper(facetName, props);
    type Session = Record<string, (...args: unknown[]) => Promise<unknown>>;
    return await outcome(() => runBranchHarness<Session>({
      startSession: async (queue, branch) => await facet.startSession(queue, branch) as unknown as Session,
      applyActions: (branch, actions, cache) => facet.applyActions(branch, actions, cache),
      stageActions: (branch, actions) => facet.stageActions(branch, actions),
      // A contacts binding submits and reads back a contact group instead.
      submit: (session, marker) => "folderPath" in props ? session.createFolder!(marker) : session.createGroup!(marker),
      reads: async (session, marker) =>
        ((await ("folderPath" in props ? session.listFolders! : session.listGroups!)()) as { name: string }[])
          .some(each => each.name === marker),
    }));
  }

  /** The observations the binding's queue was asked to authorize. */
  observations(facetName: string): ObservationDescription[] {
    return this.#queue(facetName).observations;
  }

  override refuseObservations(facetName: string, refuse: boolean): void {
    this.#queue(facetName).refuse = refuse;
  }

  /** The hooks bound through the binding's queue, as they were described for approval. */
  boundHooks(facetName: string): HookDescription[] {
    return this.#queue(facetName).hooks;
  }

  /** Enables the binding's `index`th bound hook, as the overseer does once the user approves it. */
  async enableHook(facetName: string, index = 0): Promise<Outcome<void>> {
    return await outcome(() => this.#controller(facetName, index).enable(
      this.#exports.TestHookInitiator({ props: { hooks: this.ctx.id.toString(), facetName } }) as never,
      { workspaceId: "test-workspace" }));
  }

  async disableHook(facetName: string, index = 0): Promise<Outcome<void>> {
    return await outcome(() => this.#controller(facetName, index).disable());
  }

  #controller(facetName: string, index: number): HookController<RpcTarget> {
    const controller = this.ctx.storage.kv.get<HookController<RpcTarget>>(`hook:${facetName}:${index}`);
    if (!controller) throw new Error("No hook has been bound.");
    return controller;
  }

  /** One firing of a hook the binding bound: what `HookInitiator.startHook()` returns. */
  startHook(facetName: string) {
    const state = this.#hook(facetName);
    state.firings++;
    return {
      callback: new RecordingHook(state),
      approvalQueue: this.#queue(facetName),
      branch: state.branch,
    };
  }

  setHookBehavior(facetName: string, behavior: Partial<Omit<HookState, "received" | "firings">>): void {
    Object.assign(this.#hook(facetName), behavior);
  }

  /** What the binding's hooks received, and how many firings they started. */
  readHook(facetName: string): { received: FastmailEmailInfo[]; firings: number } {
    const { received, firings } = this.#hook(facetName);
    return { received, firings };
  }

  /** `verifyObserverAccess` with each observer's verifier minted for its account. */
  async verifyObserverAccess(
    facetName: string, props: BindingProps,
    observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<Outcome<{ allowedObserverIds: string[] }>> {
    return await outcome(async () => (await this.#gatekeeper(facetName, props)).verifyObserverAccess(
      observers.map(({ id, userObjectId }) => ({
        id, verifier: this.#exports.TestVerifier({ props: { userObjectId } }),
      })),
      subresources));
  }

  /**
   * Opens the configurator of `resourceTypeId` on the account, as the Workshop does, and makes one
   * call on its `ui`, or none, returning the frame's HTML length with the call's result.
   */
  async configurator(userObjectId: string, resourceTypeId: string, [method, ...args]: [string?, ...unknown[]] = []):
      Promise<Outcome<{ htmlLength: number; result?: unknown }>> {
    return await outcome(async () => {
      const frame = await this.#exports.TestUser({ props: { userObjectId } }).startResourceConfigurator(resourceTypeId);
      const ui = frame.ui as unknown as Record<string, (...rest: unknown[]) => Promise<unknown>>;
      const result = method === undefined ? undefined : await plain(await ui[method](...args));
      return { htmlLength: frame.iframeHtml.length, ...(method === undefined ? {} : { result }) };
    });
  }

  /** The resource type the account binds `url` as, as the Workshop asks before binding it. */
  async resourceTypeFor(userObjectId: string, url: string): Promise<Outcome<string | undefined>> {
    return await outcome(async () =>
      (await this.#exports.TestUser({ props: { userObjectId } }).getGatekeeperClassFor(url)).resource.id);
  }

  /** Arms a first connect of `userObjectId`, as `GatekeeperVendor.connectAccount()` does. */
  async installCallback(userObjectId: string, linkNonce: string): Promise<void> {
    const callback = this.#exports.TestCallback({ props: { userObjectId } });
    await this.#account(userObjectId).setCallback(callback, linkNonce);
  }

  async primaryMailAccountId(userObjectId: string): Promise<Outcome<string>> {
    return await outcome(() => this.#account(userObjectId).getPrimaryMailAccountId());
  }

  async commitReconnect(userObjectId: string, stageId: string): Promise<Outcome<void>> {
    return await outcome(() => this.#account(userObjectId).commitReconnect(stageId));
  }

  completions(userObjectId: string): number {
    return completions.get(userObjectId) ?? 0;
  }

  expiredNotices(userObjectId: string): number {
    return expiredNotices.get(userObjectId) ?? 0;
  }
}
