// How a user's projects are named: in the page and connection URLs, and in the Artifacts
// namespace every user's projects share.
//
// Artifacts has no users, only a namespace and repo-scoped tokens, so ownership is in the name: a
// project's repo is `<owner>.<project>`, where `<owner>` is derived from the account's random ID.
// Every lookup goes through `repoName()` with the caller's own account, so no account can name
// another's repo, and the namespace needs no index of who owns what.

import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

/** What a project name may be: what Artifacts takes in a repo name, without a leading dot. */
const PROJECT_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

/** Throws unless `name` is a project name; returns it. */
export function checkProjectName(name: string): string {
  if (!PROJECT_NAME.test(name)) {
    throw new Error(
      "A project name is 1 to 64 letters, digits, dots, hyphens and underscores, and doesn't start with a dot.");
  }
  return name;
}

/** The repo-name prefix of `accountId`'s projects, `p<16 hex digits>.`. */
export async function ownerPrefix(accountId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accountId)));
  return `p${Array.from(digest.subarray(0, 8), byte => byte.toString(16).padStart(2, "0")).join("")}.`;
}

/** The Artifacts repo name of `project`, owned by the account whose prefix is `prefix`. */
export function repoName(prefix: string, project: string): string {
  return prefix + checkProjectName(project);
}

/** The project a repo name names, when `prefix`'s account owns it; else undefined. */
export function projectOf(prefix: string, repo: string): string | undefined {
  if (!repo.startsWith(prefix)) return undefined;
  const project = repo.slice(prefix.length);
  return PROJECT_NAME.test(project) ? project : undefined;
}

/**
 * A project's URL: under this Worker's own route, `<BASE_URL>/<project>`, which redirects to the
 * Projects page. It names the project only; the account it belongs to is the one connecting it.
 */
export function projectUrl(baseUrl: string, project: string): string {
  return `${baseUrl}/${encodeURIComponent(checkProjectName(project))}`;
}

/** The project `url` names, or undefined when it is not a project URL under `baseUrl`. */
export function parseProjectUrl(baseUrl: string, url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const base = new URL(baseUrl);
  if (parsed.origin !== base.origin || parsed.search || parsed.hash) return undefined;
  const prefix = base.pathname.replace(/\/+$/, "") + "/";
  if (!parsed.pathname.startsWith(prefix)) return undefined;
  const rest = parsed.pathname.slice(prefix.length).replace(/\/$/, "");
  let project: string;
  try {
    project = decodeURIComponent(rest);
  } catch {
    return undefined;
  }
  return PROJECT_NAME.test(project) ? project : undefined;
}

/** The URL pattern every project URL under `baseUrl` matches. */
export function projectUrlPattern(baseUrl: string): string {
  return `${baseUrl}/:project`;
}

/**
 * The subresource a read of the project whose Artifacts repo is `repo` reports. The repo name
 * carries its owner, so the ID keeps its meaning whoever's binding reports it.
 */
export function projectSubresource(repo: string): string {
  return formatSubresourceId({ fragments: [{ name: "project", id: repo }] });
}
