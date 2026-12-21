import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildGitFetchRequest } from "@gadgets/gatekeeper-kit/git-transport";
import { failure, unwrap } from "@gadgets/gatekeeper-kit/testing";
import { ProjectsAppApi } from "../src/app.js";
import { artifactsPullHints } from "../src/projects.js";
import { projectSubresource, projectUrl } from "../src/names.js";
import { ProjectStore } from "../src/store.js";
import { commitObjects, pack, push } from "./git.js";

const BASE = "https://os.example.com/gatekeeper/projects";

/** A fresh account's store, and its project `name` with `main` and a `feature` branch on top. */
async function projectWithHistory(name: string) {
  const accountId = crypto.randomUUID();
  const store = await ProjectStore.open(env, accountId);
  await store.create(name);
  using repo = await store.repo(name);
  const { remote } = await repo.info();
  const { plaintext } = await repo.createToken("write", 600);
  await repo.revokeToken((await repo.listTokens()).tokens[0]!.id);
  const main = await push(remote, (await (await store.repo(name)).createToken("write", 600)).plaintext, "main",
    { "README.md": "# Site\n", "src/index.ts": "export const answer = 41;\n" }, "Start the site");
  const feature = await push(remote, (await (await store.repo(name)).createToken("write", 600)).plaintext, "feature",
    { "README.md": "# Site\n", "src/index.ts": "export const answer = 42;\n", "src/extra.ts": "export {};\n" },
    "Fix the answer", { parent: main, time: 1_700_000_100 });
  void plaintext;
  return { accountId, store, main, feature, repo: store.repoName(name) };
}

describe("ownership", () => {
  it("keeps each account to its own projects, even under the same name", async () => {
    const a = await projectWithHistory("site");
    const b = await ProjectStore.open(env, crypto.randomUUID());
    await b.create("site");
    await b.create("notes", "Only B's");
    const pageA = new ProjectsAppApi(a.store);
    const pageB = new ProjectsAppApi(b);

    expect((await pageA.listProjects("")).map(project => project.name)).toEqual(["site"]);
    expect((await pageB.listProjects("")).map(project => project.name).toSorted()).toEqual(["notes", "site"]);
    expect((await pageB.listProjects("only b")).map(project => project.name)).toEqual(["notes"]);
    // B's "site" is its own empty repo, not A's.
    expect((await pageA.refs("site")).branches.map(branch => branch.name)).toEqual(["feature", "main"]);
    expect((await pageB.refs("site")).branches).toEqual([]);
    await expect(pageA.getProject("notes")).rejects.toThrow();
    await expect(pageA.deleteProject("notes")).rejects.toThrow();
    expect((await pageB.listProjects("")).length).toBe(2);
  });

  it("refuses a connection to a project the account doesn't have, or a URL that isn't a project's", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("classes");
    expect(unwrap(await host.resourceTypeFor(a.accountId, projectUrl(BASE, "site")))).toBe("project");
    expect(failure(await host.resourceTypeFor(crypto.randomUUID(), projectUrl(BASE, "site")))).toMatch(/not found/i);
    expect(failure(await host.resourceTypeFor(a.accountId, "https://elsewhere.example.com/gatekeeper/projects/site")))
      .toMatch(/Not a project URL/);
    expect(failure(await host.resourceTypeFor(a.accountId, `${BASE}/.hidden`))).toMatch(/Not a project URL/);
  });

  it("rejects a project name Artifacts would read differently", async () => {
    const store = await ProjectStore.open(env, crypto.randomUUID());
    await expect(store.create(".git")).rejects.toThrow(/project name/);
    await expect(store.create("a/b")).rejects.toThrow(/project name/);
  });
});

describe("a connected project", () => {
  it("reports the project on every read and advertises every commit it returns", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("reads");
    const props = { accountId: a.accountId, project: "site" };

    expect(unwrap(await host.run("site", props, [["listBranches"]])))
      .toEqual([{ name: "feature", commit: a.feature }, { name: "main", commit: a.main }]);
    const commit = unwrap(await host.run("site", props, [["getCommit", "feature"]])) as { message: string; parents: string[] };
    // Artifacts reports the message without the newline git stores after it.
    expect(commit.message).toBe("Fix the answer");
    expect(commit.parents).toEqual([a.main]);
    expect(unwrap(await host.run("site", props, [["resolveRef"]]))).toBe(a.main);
    expect((unwrap(await host.run("site", props, [["listCommits", { ref: "feature", limit: 1, offset: 1 }]])) as { id: string }[])
      .map(c => c.id)).toEqual([a.main]);

    const comparison = unwrap(await host.run("site", props, [["compare", "main", "feature"]])) as {
      mergeBase: { id: string }; commits: { id: string }[]; files: { path: string; status: string; patch: string }[];
    };
    expect(comparison.mergeBase.id).toBe(a.main);
    expect(comparison.commits.map(c => c.id)).toEqual([a.feature]);
    expect(comparison.files.map(file => [file.path, file.status])).toEqual([["src/extra.ts", "added"], ["src/index.ts", "modified"]]);
    expect(comparison.files[1]!.patch).toContain("+export const answer = 42;");

    expect(unwrap(await host.run("site", props, [["readFile", "src/index.ts", "feature"]]))).toBe("export const answer = 42;\n");
    expect(unwrap(await host.run("site", props, [["listFiles"]]))).toEqual([
      { name: "src", type: "folder" }, { name: "README.md", type: "file" },
    ]);
    expect(failure(await host.run("site", props, [["getCommit", "nope"]]))).toMatch(/no ref nope/);

    const { observations } = await host.queueLog("site");
    expect(observations.length).toBe(7);
    for (const observation of observations) expect(observation.subresources).toEqual([projectSubresource(a.repo)]);
    expect((await host.advertised("site")).toSorted()).toEqual([a.feature, a.main].toSorted());
  });

  it("lets only the project's owner observe what it read", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("observers");
    const props = { accountId: a.accountId, project: "site" };
    const allowed = unwrap(await host.verify("site", props, [
      { id: "owner", accountId: a.accountId },
      { id: "stranger", accountId: crypto.randomUUID() },
    ], [projectSubresource(a.repo)]));
    expect(allowed).toEqual(["owner"]);
    expect(failure(await host.verify("site", props, [{ id: "owner", accountId: a.accountId }], ["project/other"])))
      .toMatch(/never reported/);
  });

  it("pulls a commit from Artifacts for a worktree", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("pull");
    const pulled = unwrap(await host.pull("site", { accountId: a.accountId, project: "site" }, [a.feature]));
    expect(pulled.state).toBe("complete");
    // The commit, its tree, the src folder and the three files.
    expect(pulled.objects).toBe(6);
  });

  // Production Artifacts answers 400 to any filter but `blob:none`; the local simulator takes them all.
  it("asks Artifacts only for the one filter it serves", () => {
    const oid = "1".repeat(40);
    const filter = (hints: Parameters<typeof artifactsPullHints>[0]) =>
      new TextDecoder().decode(buildGitFetchRequest([oid], artifactsPullHints(hints))).match(/filter [^\n]*/)?.[0];
    const history = { kind: "depth", depth: 1 } as const;
    expect(filter({ type: "commit", commitHistory: history, filterTreeDepth: 0 })).toBe("filter blob:none");
    expect(filter({ type: "tree", commitHistory: history, filterTreeDepth: 1, filterBlobSize: 100 })).toBe("filter blob:none");
    expect(filter({ type: "commit", commitHistory: history, filterBlobSize: 0 })).toBe("filter blob:none");
    expect(filter({ type: "commit", commitHistory: history, filterBlobSize: 100 })).toBeUndefined();
    expect(filter({ type: "blob", commitHistory: history, filterTreeDepth: 0 })).toBeUndefined();
  });
});

describe("pushing and deleting branches", () => {
  it("queues them for approval, auto-approvable only for a push that keeps commits off the default branch", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("push");
    const props = { accountId: a.accountId, project: "site" };
    // A commit on main, as a worktree would make it: it doesn't descend from feature.
    const objects = await commitObjects(
      { "README.md": "# Site\n", "src/index.ts": "export const answer = 43;\n" }, "Answer again", a.main, 1_700_000_200);
    const next = objects.at(-1)!.id;
    await host.addCommit("site", next, [a.main], await pack(objects));
    await host.addCommit("site", a.main, [], new Uint8Array());
    await host.addCommit("site", a.feature, [a.main], new Uint8Array());
    const page = new ProjectsAppApi(a.store);
    const tokens = (await page.listTokens("site")).length;

    unwrap(await host.run("site", props, [["push", "topic", next]]));
    unwrap(await host.run("site", props, [["push", "main", next]]));
    expect(failure(await host.run("site", props, [["push", "feature", next]]))).toMatch(/drop commits/);
    unwrap(await host.run("site", props, [["push", "feature", next, { force: true }]]));
    expect(failure(await host.run("site", props, [["deleteBranch", "main"]]))).toMatch(/default branch/);
    expect(failure(await host.run("site", props, [["deleteBranch", "nope"]]))).toMatch(/no branch nope/);
    // Queued behind the forced push, the delete expects the branch where that push leaves it.
    unwrap(await host.run("site", props, [["deleteBranch", "feature"]]));
    // A push of the commit a queued push already sets the branch to is nothing to approve.
    unwrap(await host.run("site", props, [["push", "topic", next]]));

    const { submitted } = await host.queueLog("site");
    const short = next.slice(0, 12);
    // Reads show each queued action, so none asks the agent to wait for the user.
    expect(submitted.map(({ description: d }) => [d.title, d.autoApprovable, d.actionKind?.tag, d.awaitDecision ?? false]))
      .toEqual([
        [`Push ${short} to topic`, true, "projects.push", false],
        [`Push ${short} to main`, false, "projects.push", false],
        [`Push ${short} to feature`, false, "projects.push", false],
        ["Delete branch feature", false, "projects.deleteBranch", false],
      ]);
    expect(submitted[0]!.description.pushedCommits).toEqual([next]);
    expect(JSON.stringify(submitted[3]!.description.fields)).toContain(next);
    const [topic, main, forced, deletion] = submitted.map(({ actionId }) => actionId);

    expect(unwrap(await host.apply("site", props, [topic!, main!])).applied).toEqual([topic, main]);
    const heads = async () => Object.fromEntries((await page.refs("site")).branches.map(ref => [ref.name, ref.hash]));
    expect(await heads()).toEqual({ feature: a.feature, main: next, topic: next });

    // Rejecting the forced push leaves feature where it was, so the delete queued behind it is stale.
    unwrap(await host.rejectAction("site", props, forced!));
    const stale = unwrap(await host.apply("site", props, [deletion!]));
    expect(stale.applied).toEqual([]);
    expect(stale.failed).toMatchObject({ action: deletion, retryable: false });
    expect(stale.failed!.message).toMatch(/moved/);
    expect((await heads()).feature).toBe(a.feature);

    unwrap(await host.run("site", props, [["deleteBranch", "feature"]]));
    const again = (await host.queueLog("site")).submitted.at(-1)!;
    expect(JSON.stringify(again.description.fields)).toContain(a.feature);
    expect(unwrap(await host.apply("site", props, [again.actionId])).applied).toEqual([again.actionId]);
    expect(await heads()).toEqual({ main: next, topic: next });
    // The write tokens applying made are revoked, so the page lists only the ones people made.
    expect((await page.listTokens("site")).length).toBe(tokens);
  });
});

describe("reads while pushes and deletes are queued", () => {
  it("show each branch where its queued actions leave it, reading queued commits from the workspace cache", async () => {
    const a = await projectWithHistory("site");
    const host = env.TEST_PROJECTS.getByName("simulated");
    const props = { accountId: a.accountId, project: "site" };
    // main's own objects, made again from the same files: the cache pulls them from Artifacts in production.
    const mainObjects = await commitObjects({ "README.md": "# Site\n", "src/index.ts": "export const answer = 41;\n" }, "Start the site");
    expect(mainObjects.at(-1)!.id).toBe(a.main);
    const objects = await commitObjects(
      { "README.md": "# Site\n", "src/index.ts": "export const answer = 43;\n" }, "Answer again", a.main, 1_700_000_200);
    const next = objects.at(-1)!.id;
    await host.addCommit("site", next, [a.main], await pack(objects), objects);
    await host.addCommit("site", a.main, [], new Uint8Array(), mainObjects);
    await host.addCommit("site", a.feature, [a.main], new Uint8Array());

    unwrap(await host.run("site", props, [["push", "topic", next]]));
    unwrap(await host.run("site", props, [["push", "main", next]]));
    unwrap(await host.run("site", props, [["deleteBranch", "feature"]]));
    const read = async (...step: [string, ...unknown[]]) => unwrap(await host.run("site", props, [step]));

    expect(await read("listBranches")).toEqual([{ name: "main", commit: next }, { name: "topic", commit: next }]);
    expect(await read("resolveRef")).toBe(next);
    expect((await read("getCommit", "topic") as { message: string; parents: string[] }))
      .toMatchObject({ message: "Answer again", parents: [a.main] });
    expect(failure(await host.run("site", props, [["resolveRef", "feature"]]))).toMatch(/queued delete/);
    // The queued commit, then main's history from Artifacts, paged across the two.
    expect((await read("listCommits", { ref: "main" }) as { id: string }[]).map(c => c.id)).toEqual([next, a.main]);
    expect((await read("listCommits", { ref: "main", offset: 1, limit: 1 }) as { id: string }[]).map(c => c.id)).toEqual([a.main]);
    expect(await read("readFile", "src/index.ts", "main")).toBe("export const answer = 43;\n");
    expect(await read("listFiles", "", "topic")).toEqual([{ name: "src", type: "folder" }, { name: "README.md", type: "file" }]);
    expect(await read("listFiles", "src", "topic")).toEqual([{ name: "index.ts", type: "file" }]);
    expect(failure(await host.run("site", props, [["readFile", "src", "topic"]]))).toMatch(/isn't a file/);

    const comparison = await read("compare", "main", "topic") as { commits: unknown[]; files: unknown[] };
    expect(comparison.commits).toEqual([]);
    expect(comparison.files).toEqual([]);
    const ahead = await read("compare", a.main, "topic") as {
      mergeBase: { id: string }; head: { id: string }; commits: { id: string }[];
      files: { path: string; status: string; additions: number; deletions: number; patch: string }[];
    };
    expect([ahead.mergeBase.id, ahead.head.id, ahead.commits.map(c => c.id)]).toEqual([a.main, next, [next]]);
    expect(ahead.files).toEqual([{
      path: "src/index.ts", status: "modified", additions: 1, deletions: 1,
      patch: "@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 43;\n",
    }]);
    // A commit Artifacts can't serve yet isn't advertised as one it can.
    expect(await host.advertised("site")).not.toContain(next);

    // Rejecting main's push puts main back where Artifacts has it.
    const { submitted } = await host.queueLog("site");
    unwrap(await host.rejectAction("site", props, submitted[1]!.actionId));
    expect(await read("resolveRef", "main")).toBe(a.main);
    // Once topic's push lands, Artifacts serves it.
    expect(unwrap(await host.apply("site", props, [submitted[0]!.actionId])).applied).toEqual([submitted[0]!.actionId]);
    expect(await read("readFile", "src/index.ts", "topic")).toBe("export const answer = 43;\n");
    expect(await read("resolveRef", "topic")).toBe(next);
    expect(await host.advertised("site")).toContain(next);
  });
});

describe("the Projects page", () => {
  it("lists only the write tokens people made, not the read tokens pulls make", async () => {
    const a = await projectWithHistory("site");
    const page = new ProjectsAppApi(a.store);
    const before = await page.listTokens("site");
    using repo = await a.store.repo("site");
    await repo.createToken("read", 600);
    const made = await page.createToken("site");
    expect(made.scope).toBe("write");
    const listed = await page.listTokens("site");
    expect(listed.length).toBe(before.length + 1);
    expect(listed.every(token => token.scope === "write")).toBe(true);
    const id = listed.find(token => !before.some(old => old.id === token.id))!.id;
    await page.revokeToken("site", id);
    expect((await page.listTokens("site")).map(token => token.id)).not.toContain(id);
  });

  it("is where a project's URL goes", async () => {
    const response = await exports.default.fetch(new Request(`${BASE}/site`, { redirect: "manual" }));
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://os.example.com/gatekeepers/projects");
    expect((await exports.default.fetch(new Request(`${BASE}/site/more`))).status).toBe(404);
  });
});
