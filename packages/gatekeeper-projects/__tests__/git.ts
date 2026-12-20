// Pushes commits to a local Artifacts repo from inside the test pool, which has no `git`: it writes
// the blob, tree and commit objects into a pack by hand and sends it with the kit's send-pack client.

import { pushGitRefUpdate, ZERO_OID } from "@gadgets/gatekeeper-kit/git-transport";

/** A file tree to commit: a path's text, by path from the root. */
export type Files = Record<string, string>;

type GitObject = { type: "blob" | "tree" | "commit"; body: Uint8Array; id: string };

const encoder = new TextEncoder();
const TYPE_CODES = { commit: 1, tree: 2, blob: 3 } as const;

async function object(type: GitObject["type"], body: Uint8Array): Promise<GitObject> {
  const header = encoder.encode(`${type} ${body.byteLength}\0`);
  const digest = await crypto.subtle.digest("SHA-1", concat([header, body]));
  return { type, body, id: hex(new Uint8Array(digest)) };
}

/** Commits `files` on top of `parent` (or as a root commit) and returns its objects, commit last. */
export async function commitObjects(files: Files, message: string, parent?: string, time = 1_700_000_000): Promise<GitObject[]> {
  const objects: GitObject[] = [];
  const tree = await writeTree(files, objects);
  const who = `Test Person <test@example.com> ${time} +0000`;
  const commit = await object("commit", encoder.encode(
    `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${who}\ncommitter ${who}\n\n${message}\n`));
  objects.push(commit);
  return objects;
}

async function writeTree(files: Files, objects: GitObject[]): Promise<string> {
  const here = new Map<string, { mode: string; id: string }>();
  const folders = new Map<string, Files>();
  for (const [path, text] of Object.entries(files)) {
    const [first, ...rest] = path.split("/");
    if (rest.length) {
      folders.set(first, { ...folders.get(first), [rest.join("/")]: text });
    } else {
      const blob = await object("blob", encoder.encode(text));
      objects.push(blob);
      here.set(first, { mode: "100644", id: blob.id });
    }
  }
  for (const [name, inner] of folders) here.set(name, { mode: "40000", id: await writeTree(inner, objects) });
  // Git sorts a folder as if its name ended in "/".
  const sortKey = (name: string) => here.get(name)!.mode === "40000" ? `${name}/` : name;
  const entries = [...here.keys()].toSorted((a, b) => sortKey(a) < sortKey(b) ? -1 : 1).map(name => {
    const { mode, id } = here.get(name)!;
    return concat([encoder.encode(`${mode} ${name}\0`), unhex(id)]);
  });
  const tree = await object("tree", concat(entries));
  objects.push(tree);
  return tree.id;
}

/** A version 2 pack holding `objects`, none of them deltas. */
export async function pack(objects: GitObject[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = [new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, ...u32(objects.length)])];
  for (const { type, body } of objects) {
    let size = body.byteLength;
    const header = [(TYPE_CODES[type] << 4) | (size & 0x0f)];
    size >>= 4;
    while (size > 0) {
      header[header.length - 1] |= 0x80;
      header.push(size & 0x7f);
      size >>= 7;
    }
    parts.push(new Uint8Array(header), await deflate(body));
  }
  const content = concat(parts);
  return concat([content, new Uint8Array(await crypto.subtle.digest("SHA-1", content))]);
}

/** Sets `branch` of the repo at `remote` to a new commit of `files`, returning the commit's id. */
export async function push(
  remote: string, token: string, branch: string, files: Files, message: string,
  options: { parent?: string; oldHead?: string; time?: number } = {},
): Promise<string> {
  const objects = await commitObjects(files, message, options.parent, options.time);
  const commit = objects.at(-1)!.id;
  const bytes = await pack(objects);
  await pushGitRefUpdate(async body => fetch(`${remote}/git-receive-pack`, {
    method: "POST",
    headers: { "Content-Type": "application/x-git-receive-pack-request", Authorization: `Bearer ${token}` },
    body: await new Response(body).arrayBuffer(),
  }), { branch, oldSha: options.oldHead ?? ZERO_OID, newSha: commit }, new Response(bytes).body!);
  return commit;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
}

function u32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function unhex(id: string): Uint8Array {
  return Uint8Array.from(id.match(/../g)!, pair => parseInt(pair, 16));
}
