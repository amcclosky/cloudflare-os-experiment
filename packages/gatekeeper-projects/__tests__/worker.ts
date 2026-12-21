// Test worker for the workerd suite. Re-exports the production entrypoints, and adds `TestProjects`,
// which reaches a project's gatekeeper as the overseer does: as a facet, with a queue that records
// what its sessions observe and which commits they advertise.

import { RpcStub, RpcTarget } from "cloudflare:workers";
import { GatekeeperTestHost, RecordingQueue, outcome, type Outcome } from "@gadgets/gatekeeper-kit/testing";
import type {
  ApplyActionsResult, BranchView, Gatekeeper, GatekeeperUserVerifier, GitCache, GitObjectType, GitOid, GitPullHints,
} from "@gadgets/workshop-shared/gatekeeper";
import { ProjectGatekeeper, ProjectsAccount, ProjectsVerifier } from "../src/projects.js";

export { default } from "../src/index.js";
// Named, not `export *`: the pool finds `ctx.exports` by reading this file alone.
export { GatekeeperVendor, ProjectGatekeeper, ProjectsAccount, ProjectsVerifier } from "../src/index.js";

/**
 * The gatekeeper, reachable for tests: under the capnweb-validate vite plugin a decorated class is
 * not registered in `ctx.exports`, and an undecorated subclass is (as
 * packages/gatekeeper-fastmail/__tests__/worker.ts notes).
 */
export class TestProjectGatekeeper extends ProjectGatekeeper {}
export class TestAccount extends ProjectsAccount {}
export class TestVerifier extends ProjectsVerifier {}

type ProjectProps = { accountId: string; project: string };

/** The facet's methods these tests call, as plain functions: its RPC stub types each as optional. */
type ProjectFacet = {
  verifyObserverAccess(observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[]):
    Promise<{ allowedObserverIds: string[] }>;
  applyActions(branch: BranchView, actions: number[], cache: RpcStub<GitCache>): Promise<ApplyActionsResult>;
  gitPull(oids: GitOid[], options: GitPullHints): Promise<Disposable & {
    stream(): Promise<ReadableStream<Uint8Array>>;
    status(): Promise<{ state: string }>;
  }>;
};

/**
 * A queue whose git cache records the commits a session advertises, and stands in for the
 * workspace's cache of the commits a test made: their parents, for `isAncestor()`, and a pack of
 * each, which `buildPack()` gives for an action that pushes it.
 */
class GitQueue extends RecordingQueue {
  readonly advertised = new Set<GitOid>();
  readonly parents = new Map<GitOid, GitOid[]>();
  readonly packs = new Map<GitOid, Uint8Array>();
  readonly objects = new Map<GitOid, { type: GitObjectType; content: Uint8Array }>();

  async getGitCache() {
    return this.gitCache();
  }

  gitCache() {
    const queue = this;
    return new (class extends RpcTarget {
      async advertiseCommit(id: GitOid) {
        queue.advertised.add(id);
      }

      async get(id: GitOid) {
        return queue.objects.get(id) ?? null;
      }

      async isAncestor(ancestor: GitOid, descendant: GitOid): Promise<boolean> {
        if (!queue.parents.has(descendant)) throw new Error(`${descendant} is not in the cache.`);
        const seen = new Set<GitOid>();
        const walk = [descendant];
        while (walk.length > 0) {
          const id = walk.pop()!;
          if (id === ancestor) return true;
          if (seen.has(id)) continue;
          seen.add(id);
          walk.push(...(queue.parents.get(id) ?? []));
        }
        return false;
      }

      async buildPack(actions: number[]): Promise<ReadableStream<Uint8Array>> {
        const [commit] = queue.submitted.find(({ actionId }) => actionId === actions[0])!.description.pushedCommits!;
        return new Response(queue.packs.get(commit!)).body!;
      }
    })();
  }
}

export class TestProjects extends GatekeeperTestHost<ProjectProps, Cloudflare.Env> {
  protected gatekeeperClass(props: ProjectProps): DurableObjectClass<Gatekeeper<any>> {
    return this.ctx.exports.TestProjectGatekeeper({ props });
  }

  protected newQueue(): RecordingQueue {
    return new GitQueue();
  }

  /**
   * Puts a commit in the cache the facet's sessions and applies see, with `pack` holding it, and
   * `objects` (its commit, trees and blobs) for reads of it.
   */
  addCommit(
    facetName: string, commit: GitOid, parents: GitOid[], pack: Uint8Array,
    objects: { id: GitOid; type: GitObjectType; body: Uint8Array }[] = [],
  ): void {
    const queue = this.queue(facetName) as GitQueue;
    queue.parents.set(commit, parents);
    queue.packs.set(commit, pack);
    for (const { id, type, body } of objects) queue.objects.set(id, { type, content: body });
  }

  /** Applies approved actions as the Workshop does, with the cache `addCommit()` filled. */
  async apply(facetName: string, props: ProjectProps, actions: number[]): Promise<Outcome<ApplyActionsResult>> {
    return await outcome(async () => {
      const queue = this.queue(facetName) as GitQueue;
      const gatekeeper = await this.gatekeeper(facetName, props) as unknown as ProjectFacet;
      using cache = new RpcStub(queue.gitCache()) as unknown as RpcStub<GitCache>;
      const result = await gatekeeper.applyActions({ branch: null }, actions, cache);
      queue.recordApply(actions, result);
      return result;
    });
  }

  /** The commits the sessions of facet `facetName` have advertised. */
  advertised(facetName: string): GitOid[] {
    return [...(this.queue(facetName) as GitQueue).advertised];
  }

  /**
   * The resource type account `accountId` binds `url` as, as the Workshop asks before binding it.
   * Run here, not from the test, because a rejection across a stub the test holds goes unhandled.
   */
  async resourceTypeFor(accountId: string, url: string): Promise<Outcome<string | undefined>> {
    return await outcome(async () =>
      (await this.ctx.exports.TestAccount({ props: { accountId } }).getGatekeeperClassFor(url)).resource.id);
  }

  /** Which of the accounts `observers` names may see what facet `facetName` reported as `subresources`. */
  async verify(
    facetName: string, props: ProjectProps, observers: { id: string; accountId: string }[], subresources: string[],
  ): Promise<Outcome<string[]>> {
    return await outcome(async () => {
      const gatekeeper = await this.gatekeeper(facetName, props) as unknown as ProjectFacet;
      const result = await gatekeeper.verifyObserverAccess(observers.map(({ id, accountId }) => ({
        id,
        verifier: this.ctx.exports.TestVerifier({ props: { accountId } }) as unknown as Fetcher<GatekeeperUserVerifier>,
      })), subresources);
      return result.allowedObserverIds;
    });
  }

  /** Pulls `oids` as the workspace does, returning the pack's size, object count and final status. */
  async pull(facetName: string, props: ProjectProps, oids: GitOid[]): Promise<Outcome<{ bytes: number; objects: number; state: string }>> {
    return await outcome(async () => {
      const gatekeeper = await this.gatekeeper(facetName, props) as unknown as ProjectFacet;
      using transfer = await gatekeeper.gitPull(oids, { type: "commit", commitHistory: { kind: "depth", depth: 1 } });
      const pack = new Uint8Array(await new Response(await transfer.stream()).arrayBuffer());
      const objects = new DataView(pack.buffer).getUint32(8);
      return { bytes: pack.byteLength, objects, state: (await transfer.status()).state };
    });
  }
}
