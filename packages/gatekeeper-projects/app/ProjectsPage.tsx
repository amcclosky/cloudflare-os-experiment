import { useMemo } from "react";
import type { RpcStub } from "capnweb";
import { Artifacts, type ArtifactsCreateRepoInput, type ArtifactsProps } from "./components/kumo/artifacts/artifacts";
import type { ProjectsAppApi } from "../src/app-api";

/**
 * Cloudflare's Kumo Artifacts block, with each of its loaders and actions answered by the
 * gatekeeper's `ui`. The block addresses a repo by name; here that is the project's name, which the
 * gatekeeper turns into the user's own repo, so the page can reach nothing else.
 */
export function ProjectsPage({ api }: { api: RpcStub<ProjectsAppApi> }) {
  const props = useMemo(() => loaders(api), [api]);
  return (
    <div className="min-h-full px-6 py-5">
      <Artifacts {...props} allowWriteTokens />
    </div>
  );
}

/** The block's props over `api`. Its results are the SDK's loader results, as the block takes them. */
export function loaders(api: RpcStub<ProjectsAppApi>): ArtifactsProps {
  const create = async (input: ArtifactsCreateRepoInput) => {
    if (input.mode === "import") {
      await api.importProject(input.name, input.url ?? "", input.branch ?? "", input.description ?? "");
    } else {
      await api.createProject(input.name, input.description ?? "");
    }
    return { name: input.name };
  };
  return {
    repos: async ({ query }) => {
      const items = await api.listProjects(query);
      return { items, hasMore: false, totalCount: items.length };
    },
    repo: ({ repo }) => api.getProject(repo),
    refs: ({ repo }) => api.refs(repo),
    tree: ({ repo, ref, path }) => api.tree(repo, ref, path),
    file: ({ repo, ref, path }) => api.file(repo, ref, path),
    paths: ({ repo, ref }) => api.paths(repo, ref),
    commits: ({ repo, ref, offset }) => api.commits(repo, ref, offset),
    commit: ({ repo, hash }) => api.commit(repo, hash),
    commitDiff: ({ repo, hash }) => api.commitDiff(repo, hash),
    compare: ({ repo, base, head, mode }) => api.compare(repo, base, head, mode ?? "branch"),
    tokens: async ({ repo }) => ({ items: await api.listTokens(repo), hasMore: false }),
    onCreateRepo: create,
    onImportRepo: create,
    onForkRepo: async (name, source) => {
      await api.forkProject(source.repo, name);
      return { name };
    },
    onDeleteRepo: (repo) => api.deleteProject(repo),
    onCreateToken: (_scope, { repo }) => api.createToken(repo),
    onRevokeToken: (id, { repo }) => api.revokeToken(repo, id),
  } as ArtifactsProps;
}
