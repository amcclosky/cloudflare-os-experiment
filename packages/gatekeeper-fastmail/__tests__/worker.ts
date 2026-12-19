// Test worker for the workerd suite. Re-exports the production entrypoints and adds what stands in
// for the Workshop: `TestCallback`, the connect callback, and `TestHooks`, which reaches accounts
// and the gatekeeper as the Workshop and the overseer do.
//
// `TestHooks` is a Durable Object because a gatekeeper class from `ctx.exports.X({props})` is only
// reachable through `ctx.facets`, as the overseer instantiates one. A stub to a facet, or to a
// session it mints, can't be handed to the test, so TestHooks runs each scenario itself -- a chain
// of calls on a session -- and returns the result as plain data.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { runBranchHarness } from "@gadgets/gatekeeper-kit/testing";
import type {
  ActionDescription, ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, ConnectHandoff,
  GatekeeperConnectCallback, GitCache, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { AccountProps, FastmailAccount } from "../src/account.js";
import {
  FastmailMailboxGatekeeper, FastmailUser, FastmailVerifier, type MailboxProps,
} from "../src/fastmail.js";

export { default } from "../src/index.js";
// The PDF renderer, which the pool's Worker exports beside the gatekeeper, as the deploy binds it.
export { PdfRenderer } from "@gadgets/pdf-renderer";
// Named, not `export *`: the pool discovers `ctx.exports` by statically analyzing this entry file
// alone, so every entrypoint and Durable Object class has to be listed by name here.
export {
  FastmailAccount,
  FastmailMailboxGatekeeper,
  FastmailUser,
  FastmailVerifier,
  GatekeeperVendor,
} from "../src/index.js";

/** The binding, as the overseer runs it: a facet. */
export class TestGatekeeper extends FastmailMailboxGatekeeper {}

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
 * and the actions submitted to it, which it holds.
 */
class RecordingQueue extends RpcTarget {
  readonly observations: ObservationDescription[] = [];
  readonly actions: { id: number; description: ActionDescription }[] = [];
  refuse = false;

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

type TestExports = {
  TestGatekeeper(options: { props: MailboxProps }): DurableObjectClass;
  TestVerifier(options: { props: AccountProps }): Fetcher;
  TestUser(options: { props: AccountProps }): Fetcher<FastmailUser>;
  TestCallback(options: { props: AccountProps }): Fetcher<GatekeeperConnectCallback>;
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

export class TestHooks extends DurableObject<Cloudflare.Env> {
  readonly #queues = new Map<string, RecordingQueue>();

  get #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  #account(userObjectId: string) {
    const { FastmailAccount } = this.#exports;
    return FastmailAccount.get(FastmailAccount.idFromString(userObjectId));
  }

  /** The binding named `facetName`, made with `props` on first use, storage and all. */
  #gatekeeper(facetName: string, props: MailboxProps): GatekeeperFacet {
    return this.ctx.facets.get(facetName, () => ({
      class: this.#exports.TestGatekeeper({ props }),
    })) as unknown as GatekeeperFacet;
  }

  #queue(facetName: string): RecordingQueue {
    let queue = this.#queues.get(facetName);
    if (!queue) this.#queues.set(facetName, queue = new RecordingQueue());
    return queue;
  }

  /** Opens a session on the binding, runs `steps` on it, and returns the last result. */
  async run(facetName: string, props: MailboxProps, steps: Step[]): Promise<Outcome<unknown>> {
    return await outcome(async () => {
      const session = await this.#gatekeeper(facetName, props).startSession(this.#queue(facetName));
      let current: unknown = session;
      try {
        for (const [name, ...args] of steps) {
          const target = current as Record<string | number, unknown>;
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
  async apply(facetName: string, props: MailboxProps, ids: number[]): Promise<Outcome<ApplyActionsResult>> {
    return await outcome(() => this.#gatekeeper(facetName, props)
      .applyActions({ branch: null }, ids, new RpcStub(new NoGitCache()) as unknown as RpcStub<GitCache>));
  }

  async reject(facetName: string, props: MailboxProps, id: number): Promise<Outcome<unknown>> {
    return await outcome(async () => await plain(await this.#gatekeeper(facetName, props).rejectAction(id)));
  }

  async autoApprovable(facetName: string, props: MailboxProps): Promise<ActionKind[]> {
    return await plain(await this.#gatekeeper(facetName, props).getAutoApprovableActions()) as ActionKind[];
  }

  /**
   * Upstream's branch harness against the binding: each case submits a folder named by its marker
   * and reads it back from the folder listing.
   */
  async branchHarness(facetName: string, props: MailboxProps): Promise<Outcome<void>> {
    const facet = this.#gatekeeper(facetName, props);
    type Session = Record<string, (...args: unknown[]) => Promise<unknown>>;
    return await outcome(() => runBranchHarness<Session>({
      startSession: async (queue, branch) => await facet.startSession(queue, branch) as unknown as Session,
      applyActions: (branch, actions, cache) => facet.applyActions(branch, actions, cache),
      stageActions: (branch, actions) => facet.stageActions(branch, actions),
      submit: (session, marker) => session.createFolder!(marker),
      reads: async (session, marker) =>
        ((await session.listFolders!()) as { name: string }[]).some(folder => folder.name === marker),
    }));
  }

  /** The observations the binding's queue was asked to authorize. */
  observations(facetName: string): ObservationDescription[] {
    return this.#queue(facetName).observations;
  }

  refuseObservations(facetName: string, refuse: boolean): void {
    this.#queue(facetName).refuse = refuse;
  }

  /** `verifyObserverAccess` with each observer's verifier minted for its account. */
  async verifyObserverAccess(
    facetName: string, props: MailboxProps,
    observers: Array<{ id: string; userObjectId: string }>, subresources: string[],
  ): Promise<Outcome<{ allowedObserverIds: string[] }>> {
    return await outcome(() => this.#gatekeeper(facetName, props).verifyObserverAccess(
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
