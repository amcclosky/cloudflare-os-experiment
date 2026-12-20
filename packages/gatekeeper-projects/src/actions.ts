// What a project's sessions submit for approval: pushing a commit to a branch, and deleting a
// branch. Each binds, when it is queued, the head it expects the branch to be at, and applies
// through receive-pack's compare-and-swap, so a branch that moved in between is never clobbered.
//
// Nothing is simulated: reads go to Artifacts, which has the commits only once a push applies. So
// every action is `await-decision`, and the agent's turn waits for the user instead of reading a
// project that doesn't show its push yet.

import type { RpcStub } from "cloudflare:workers";
import type { ActionKind, GitCache, GitOid } from "@gadgets/workshop-shared/gatekeeper";
import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import { ActionApplyError, defineActions, type ActionPresentation, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { GitRefUpdateRejectedError, ZERO_OID, pushGitRefUpdate } from "@gadgets/gatekeeper-kit/git-transport";

/** A commit to set a branch to. `expectedOldSha` is `ZERO_OID` when the push creates the branch. */
export type PushPayload = {
  branch: string;
  expectedOldSha: GitOid;
  newSha: GitOid;
  /** Why a person must review it, if one must: the project's default branch, or history it drops. */
  review?: "default branch" | "overwrite";
};

/** A branch to delete, from the head it was at when the delete was queued. */
export type DeleteBranchPayload = { branch: string; expectedOldSha: GitOid };

export type ProjectActions = {
  push: PushPayload;
  pushReviewed: PushPayload;
  deleteBranch: DeleteBranchPayload;
};

export type ProjectAction = TaggedAction<ProjectActions>;

/** What applying needs of the facet: the branch's head now, and a write to receive-pack. */
export type ProjectActionHost = {
  head(branch: string): Promise<GitOid | null>;
  receivePack(body: ReadableStream<Uint8Array>): Promise<Response>;
};

const PUSH: ActionKind = { tag: "projects.push", label: "Push to a project's branch" };
const DELETE_BRANCH: ActionKind = { tag: "projects.deleteBranch", label: "Delete a project's branch" };

function describePush(payload: PushPayload): ActionPresentation {
  const short = payload.newSha.slice(0, 12);
  const intro = payload.expectedOldSha === ZERO_OID
    ? "Creates the branch at this commit, sending every commit it needs that the project doesn't have."
    : payload.review === "overwrite"
      ? "Moves the branch to this commit, which doesn't include the branch's current head: the commits " +
        "only the branch had are no longer on it."
      : "Moves the branch forward to this commit, sending every commit it needs that the project doesn't have.";
  const builder = buildDescription(intro).inline("Branch", payload.branch).inline("Commit", payload.newSha);
  if (payload.expectedOldSha !== ZERO_OID) builder.inline("Current head", payload.expectedOldSha);
  return {
    title: `Push ${short} to ${payload.branch}`,
    ...builder.finish(),
    pushedCommits: [payload.newSha],
    implementsRevert: false,
  };
}

/**
 * Sets the branch to the pushed commit with the overseer's pack of everything it needs. Succeeds
 * when the branch ends at that commit: a retry whose first attempt landed finds it there.
 */
async function applyPush(payload: PushPayload, host: ProjectActionHost, id: number, cache?: RpcStub<GitCache>) {
  if (await host.head(payload.branch) === payload.newSha) return;
  if (!cache) throw new Error("The push has no git cache to build its pack from. Try again.");
  const pack = await cache.buildPack([id]);
  try {
    await pushGitRefUpdate(host.receivePack,
      { branch: payload.branch, oldSha: payload.expectedOldSha, newSha: payload.newSha }, pack);
  } catch (error) {
    if (!(error instanceof GitRefUpdateRejectedError)) throw error;
    if (await host.head(payload.branch) === payload.newSha) return;
    throw new ActionApplyError(payload.expectedOldSha === ZERO_OID
      ? `Branch ${payload.branch} was created after this push was queued, so it wasn't pushed. ` +
        `Read the branch again and push onto its head. Artifacts said: ${error.reason}`
      : `Branch ${payload.branch} moved from ${payload.expectedOldSha} after this push was queued, so it ` +
        `wasn't pushed. Read the branch again and push onto its head. Artifacts said: ${error.reason}`,
      { cause: error });
  }
}

export const actions = defineActions<ProjectActionHost, ProjectActions>({
  push: {
    kind: PUSH,
    autoApprovable: true,
    delivery: "await-decision",
    describe: describePush,
    apply: (payload, host, ctx) => applyPush(payload, host, ctx.id, ctx.gitCache),
  },
  pushReviewed: {
    kind: PUSH,
    // Rule 5 for the default branch; rule 1 for a push that drops commits from the branch.
    autoApprovable: false,
    delivery: "await-decision",
    describe: describePush,
    apply: (payload, host, ctx) => applyPush(payload, host, ctx.id, ctx.gitCache),
  },
  deleteBranch: {
    kind: DELETE_BRANCH,
    // Rule 1: deletes a branch, and the commits only it had.
    autoApprovable: false,
    delivery: "await-decision",
    describe: payload => ({
      title: `Delete branch ${payload.branch}`,
      ...buildDescription("Deletes the branch. Commits no other branch or tag has are no longer reachable.")
        .inline("Branch", payload.branch).inline("Current head", payload.expectedOldSha).finish(),
      implementsRevert: false,
    }),
    apply: async (payload, host) => {
      if (await host.head(payload.branch) === null) return;
      try {
        await pushGitRefUpdate(host.receivePack,
          { branch: payload.branch, oldSha: payload.expectedOldSha, newSha: ZERO_OID }, null);
      } catch (error) {
        if (!(error instanceof GitRefUpdateRejectedError)) throw error;
        if (await host.head(payload.branch) === null) return;
        throw new ActionApplyError(`Branch ${payload.branch} moved from ${payload.expectedOldSha} after this ` +
          `delete was queued, so it wasn't deleted. Artifacts said: ${error.reason}`, { cause: error });
      }
    },
  },
}, { fence: "none", vendorId: "projects" });
