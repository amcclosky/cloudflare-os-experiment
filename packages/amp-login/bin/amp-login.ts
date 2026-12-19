#!/usr/bin/env node
// Signs an Amp orb in to the deployment as its Amp account, through the bridge (src/bridge.ts).
//
//   amp-login url [--next /path]   prints a one-time login URL for a browser (good for 2 minutes)
//   amp-login token                prints an Access token for API calls: CF_ACCESS_TOKEN=$(amp-login token)
//
// The bridge's origin comes from --origin or AMP_LOGIN_ORIGIN. The orb's identity comes from
// `amp orb id-token`, minted fresh for each run with a five-minute lifetime; nothing is stored.
// Results go to stdout, everything else to stderr.

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { origin: { type: "string" }, next: { type: "string" } },
});
const command = positionals[0];
const origin = (values.origin ?? process.env.AMP_LOGIN_ORIGIN ?? "").replace(/\/$/, "");
if ((command !== "url" && command !== "token") || !origin) {
  console.error("usage: amp-login url|token [--next /path] [--origin https://amp-login.example.com]");
  console.error("       (or set AMP_LOGIN_ORIGIN)");
  process.exit(2);
}

const idToken = execFileSync("amp", ["orb", "id-token", "--audience", origin, "--ttl-seconds", "300"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const exchanged = await fetch(`${origin}/exchange`, {
  method: "POST",
  headers: { Authorization: `Bearer ${idToken}`, "Content-Type": "application/json" },
  body: JSON.stringify({ next: values.next ?? "/" }),
});
const body = await exchanged.json() as { url?: string; lands?: string; error?: string };
if (!exchanged.ok || !body.url || !body.lands) {
  console.error(`The bridge refused the login (${exchanged.status}): ${body.error ?? "no reason given"}`);
  process.exit(1);
}

if (command === "url") {
  console.log(body.url);
  process.exit(0);
}

// `token`: follow the login the way a browser would, keeping each host's cookies, to the page it
// lands on. Access sets its cookie on the router's hostname twice: first for the landing's own
// application, then, from its global session, for the main one. The last one is the Access token.
const lands = new URL(body.lands).host;
const jar = new Map<string, Map<string, string>>();
const cookiesFor = (host: string) => [...jar.entries()]
  .filter(([domain]) => host === domain || host.endsWith(`.${domain}`))
  .flatMap(([, cookies]) => [...cookies].map(([name, value]) => `${name}=${value}`)).join("; ");

let url = body.url;
for (let hop = 0; hop < 20; hop++) {
  const host = new URL(url).host;
  const response = await fetch(url, { redirect: "manual", headers: { Cookie: cookiesFor(host) } });
  for (const header of response.headers.getSetCookie()) {
    const [pair = "", ...attributes] = header.split(";");
    const eq = pair.indexOf("=");
    const domain = attributes.map((attribute) => /^\s*domain=\.?(.+)$/i.exec(attribute)?.[1]).find(Boolean) ?? host;
    if (!jar.has(domain)) jar.set(domain, new Map());
    jar.get(domain)!.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  // Access's login page offers each login method as a link (and with only one, follows it by script):
  // follow the link to the bridge's /authorize, and no other.
  const page = response.status === 200 && new URL(url).pathname.startsWith("/cdn-cgi/access/login/")
    ? await response.text() : "";
  const authorize = new RegExp(`href="(${origin.replaceAll(".", "\\.")}/authorize\\?[^"]+)"`).exec(page)?.[1];
  const location = response.headers.get("Location") ?? authorize?.replaceAll("&amp;", "&");
  const token = jar.get(lands)?.get("CF_Authorization");
  if (response.status === 200 && host === lands && !authorize && token) {
    console.log(token);
    process.exit(0);
  }
  if (!location || (!authorize && (response.status < 300 || response.status >= 400))) {
    console.error(`The login stopped at ${new URL(url).origin}${new URL(url).pathname} with HTTP ${response.status}.`);
    process.exit(1);
  }
  url = new URL(location, url).toString();
}
console.error("The login redirected more than 20 times.");
process.exit(1);
