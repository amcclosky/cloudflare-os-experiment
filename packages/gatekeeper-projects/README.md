# Projects Gatekeeper

Git projects for each user, stored in [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/).
A sidebar page, **Projects**, lists the signed-in user's projects and lets them browse each one
much as GitHub does: files, branches and tags, history, single commits with their diffs, and
comparisons between refs. From the same page a user creates, imports, forks and deletes projects,
and gets a `git clone` command with a day-long write token. A workspace connects to a project as it
connects to a GitHub repository: its agents read it, and push to it once the user approves,
through `src/types.d.ts`.

`cf-os` deploys it as the optional Gatekeeper `projects` when `deployment.jsonc` selects it under
`gatekeepers`, with the Artifacts namespace it uses (see `docs/customization.md#optional-gatekeepers`):

```jsonc
"projects": { "name": "cfos-exp-gk-projects", "artifacts": { "namespace": "cfos-exp-projects" } }
```

The deploy token needs **Artifacts > Edit** on the account.

## Accounts and ownership

The Gatekeeper provisions an account for each user automatically, as Context Library does; there is
nothing to connect. Every user sees only the projects they own. Each project is a repository named
`p<hash>.<project>`, where `<hash>` is the first 16 hex digits of the SHA-256 of the user's
account ID. Ownership comes from that prefix alone, so the Gatekeeper keeps no index of its own.
The page and the agent API name projects only by `<project>`.

A project name is 1 to 64 characters of letters, digits, `.`, `_` and `-`, and can't start with
`.`. Imports take only public HTTPS remotes.

## Connections

A project's URL is `<BASE_URL>/<project>`, such as
`https://os.example.com/gatekeeper/projects/site`. Opened in a browser, it redirects to the
Projects page. Bound in a workspace, it gives agents a `Project` with:

| Method | Reads |
| --- | --- |
| `getMetadata()` | Name, description, default branch, last push |
| `listBranches()`, `listTags()` | Refs and the commits they point to |
| `resolveRef(ref?)` | A ref's commit, the default branch's when omitted |
| `getCommit(ref?)`, `listCommits(filter?)` | Commits, newest first |
| `compare(base, head)` | Merge base, commits and per-file patches |
| `listFiles(path?, ref?)`, `readFile(path, ref?)` | Folders and file text |

Only the account that owns a project can bind it. Every read reports the project as the session's
subresource, so only its owner may observe what the session read. Every commit a read returns is
advertised to the workspace's Git cache, and `gitPull` fetches those commits from Artifacts with a
ten-minute read token, so a worktree can check them out. Artifacts serves only the `blob:none` fetch filter, so the
workspace's other filters are widened to it or dropped, fetching more than asked.

## Pushes and branch deletes

An agent commits in a worktree and calls `push(branch, commitId)`, or `deleteBranch(branch)`. Each
is an action the user approves (`src/actions.ts`):

| Action | Approved without review in Auto mode |
| --- | --- |
| A push that keeps every commit of a branch other than the default one, or creates one | Yes |
| A push to the default branch, which an empty project's first push makes | No: a governance gate |
| A forced push, which drops commits the branch has | No: it removes content |
| A branch delete | No: it removes content |

A push that would drop commits is refused unless it passes `{ force: true }`; one whose commit the
branch already has is not queued. The default branch can't be deleted. Each action binds the
branch's head when it is queued, after the pushes and deletes already queued on it, and applies
through receive-pack's compare-and-swap against that head, so one whose branch moved in between
fails instead of overwriting it. Applying makes a ten-minute write token and revokes it once it is
used.

Reads show every queued push and delete as if it had landed, so the agent keeps working while the
user decides: a branch reads at the head its queued actions leave it at, a deleted one is left out,
and a queued commit's history, files and diffs are read from the workspace's Git cache
(`src/simulation.ts`) until Artifacts has them. A comparison involving a queued commit follows first
parents to its merge base, at most 250 commits back. A commit read from the cache is never
advertised, since Artifacts can't serve it yet. Rejecting an action puts the branch back. None can
be reverted from the Workshop. People can also push with `git` and a token from the page.

## Developing

```sh
pnpm exec vp run -F gatekeeper-projects build   # the page, the picker, the Worker
pnpm exec vp run -F gatekeeper-projects test    # Vitest, against Miniflare's local Artifacts
```

The tests run on Miniflare's local Artifacts simulator. It serves real Git repositories, so they
push commits over HTTP (`__tests__/git.ts`) and read them back through the Gatekeeper.

The page is the Kumo Artifacts block (`app/components/kumo/artifacts`, added with
`pnpm exec kumo add Artifacts`), wired to `ProjectsAppApi` in `app/ProjectsPage.tsx`. It is built
into one HTML file, `src/generated/app.txt`. The build escapes every character above U+00FF,
because upstream's release build requires a Worker bundle to stay within Latin-1.
