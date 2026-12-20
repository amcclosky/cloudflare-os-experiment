import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildGitFetchRequest } from "@gadgets/gatekeeper-kit/git-transport";
import { failure, unwrap } from "@gadgets/gatekeeper-kit/testing";
import { ProjectsAppApi } from "../src/app.js";
import { artifactsPullHints } from "../src/projects.js";
import { projectSubresource, projectUrl } from "../src/names.js";
import { ProjectStore } from "../src/store.js";
import { push } from "./git.js";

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
