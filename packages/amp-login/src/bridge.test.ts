import { beforeEach, describe, expect, test } from "vitest";
import { AMP_ISSUER, LANDING_PATH, SIGN_IN_PATH, handle, type BridgeConfig, type Deps, type Store } from "./bridge.js";
import { generateSigningKey, s256, signRs256, verifyRs256, type Claims, type SigningKey } from "./jwt.js";

const config: BridgeConfig = {
  origin: "https://amp-login.example.com",
  routerOrigin: "https://os.example.com",
  accessTeam: "https://team.cloudflareaccess.com",
  clientId: "cloudflare-access",
  clientSecret: "s3cret-value",
  email: "amp@example.com",
  allow: [
    { workspaceId: "ws-1", projectId: "proj-1" },
    { workspaceId: "ws-1", projectId: "proj-2", userIds: ["user-b"] },
  ],
};
const CALLBACK = `${config.accessTeam}/cdn-cgi/access/callback`;

function memoryStore(now: () => number): Store {
  const records = new Map<string, { value: unknown; expiresAt: number }>();
  const key = generateSigningKey();
  return {
    async add(name, value, expiresAt) {
      const held = records.get(name);
      if (held && held.expiresAt > now()) return false;
      records.set(name, { value: structuredClone(value), expiresAt });
      return true;
    },
    async take(name) {
      const held = records.get(name);
      records.delete(name);
      return held && held.expiresAt > now() ? held.value : undefined;
    },
    signingKey: () => key,
  };
}

let clock: number;
let amp: SigningKey;
let deps: Deps;

beforeEach(async () => {
  clock = Date.UTC(2026, 11, 19, 12);
  amp = await generateSigningKey();
  deps = {
    store: memoryStore(() => clock),
    ampKey: async (kid) => kid === amp.kid ? amp.publicJwk : undefined,
    now: () => clock,
    log: () => {},
  };
});

let jtiCounter = 0;
function orbClaims(overrides: Claims = {}): Claims {
  const now = Math.floor(clock / 1000);
  return {
    iss: AMP_ISSUER, aud: config.origin, sub: "workspace:ws-1:project:proj-1:user:user-a:thread:T-1",
    jti: `jti-${++jtiCounter}`, iat: now, exp: now + 300, token_use: "exchanged",
    workspace_id: "ws-1", project_id: "proj-1", user_id: "user-a", thread_id: "T-1",
    thread_visibility: "private", thread_multiplayer: false, thread_non_owner_can_influence: false,
    ...overrides,
  };
}

const call = (method: string, path: string, init: RequestInit = {}) =>
  handle(new Request(`${config.origin}${path}`, { method, redirect: "manual", ...init }), config, deps);

async function exchange(token: string, body?: unknown) {
  return call("POST", "/exchange", {
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** Runs the browser's and Access's side from a login URL to the token response. */
async function login(loginUrl: string, { pkce = false, secret = config.clientSecret } = {}) {
  const started = await handle(new Request(loginUrl), config, deps);
  expect(started.status).toBe(302);
  const pending = started.headers.get("Set-Cookie")!.split(";")[0]!;
  const verifier = "a-verifier-of-sufficient-length-1234567890";
  const query = new URLSearchParams({
    client_id: config.clientId, redirect_uri: CALLBACK, response_type: "code", scope: "openid email",
    state: "access-state", nonce: "access-nonce",
    ...(pkce ? { code_challenge: await s256(verifier), code_challenge_method: "S256" } : {}),
  });
  const authorized = await call("GET", `/authorize?${query}`, { headers: { Cookie: pending } });
  expect(authorized.status).toBe(302);
  const back = new URL(authorized.headers.get("Location")!);
  const tokenResponse = await call("POST", "/token", {
    headers: { Authorization: `Basic ${btoa(`${config.clientId}:${secret}`)}` },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: CALLBACK,
      ...(pkce ? { code_verifier: verifier } : {}),
    }),
  });
  return { started, pending, back, tokenResponse };
}

describe("the full login", () => {
  test("ends with an ID token for the Amp account that verifies against the bridge's JWKS", async () => {
    const exchanged = await exchange(await signRs256(orbClaims(), amp), { next: "/workspaces/abc" });
    expect(exchanged.status).toBe(200);
    const { url } = await exchanged.json<{ url: string }>();

    const { started, back, tokenResponse } = await login(url, { pkce: true });
    expect(started.headers.get("Location")).toBe(`https://os.example.com${LANDING_PATH}?next=%2Fworkspaces%2Fabc`);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("access-state");
    expect(tokenResponse.status).toBe(200);

    const { id_token } = await tokenResponse.json<{ id_token: string }>();
    const { keys } = await (await call("GET", "/jwks.json")).json<{ keys: (JsonWebKey & { kid: string })[] }>();
    const claims = await verifyRs256(id_token, async (kid) => keys.find((key) => key.kid === kid));
    expect(claims).toMatchObject({
      iss: config.origin, aud: config.clientId, email: "amp@example.com", email_verified: true,
      nonce: "access-nonce", amp_thread_id: "T-1", amp_user_id: "user-a", amp_project_id: "proj-1",
    });
  });

  test("the landing and the users' sign-in bookmark send the browser on to the page it asked for", async () => {
    for (const path of [LANDING_PATH, SIGN_IN_PATH]) {
      const landed = await handle(new Request(`https://os.example.com${path}?next=%2Fworkspaces%2Fabc`), config, deps);
      expect(landed.status).toBe(302);
      expect(landed.headers.get("Location")).toBe("https://os.example.com/workspaces/abc");
      const bare = await handle(new Request(`https://os.example.com${path}`), config, deps);
      expect(bare.headers.get("Location")).toBe("https://os.example.com/");
    }
  });

  test("lands on / for a next that is not a path on the router", async () => {
    for (const next of ["//evil.example.com/x", "https://evil.example.com", "/\\evil.example.com"]) {
      const { url } = await (await exchange(await signRs256(orbClaims(), amp), { next })).json<{ url: string }>();
      const started = await handle(new Request(url), config, deps);
      expect(started.headers.get("Location")).toBe(`https://os.example.com${LANDING_PATH}?next=%2F`);
      // A next written straight into the landing URL is held to the same rule.
      const landed = await handle(new Request(`https://os.example.com${LANDING_PATH}?next=${encodeURIComponent(next)}`), config, deps);
      expect(landed.headers.get("Location")).toBe("https://os.example.com/");
    }
  });
});

describe("the orb token", () => {
  const refusals: [string, () => Promise<string>][] = [
    ["another audience", () => signRs256(orbClaims({ aud: "https://other.example.com" }), amp)],
    ["another issuer", () => signRs256(orbClaims({ iss: "https://evil.example.com" }), amp)],
    ["an expired token", () => signRs256(orbClaims({ iat: Math.floor(clock / 1000) - 400, exp: Math.floor(clock / 1000) - 100 }), amp)],
    ["a lifetime over five minutes", () => signRs256(orbClaims({ exp: Math.floor(clock / 1000) + 301 }), amp)],
    ["a token not minted by `amp orb id-token`", () => signRs256(orbClaims({ token_use: undefined }), amp)],
    ["a project not allowed", () => signRs256(orbClaims({ project_id: "proj-3" }), amp)],
    ["an allowed project in another workspace", () => signRs256(orbClaims({ workspace_id: "ws-2" }), amp)],
    ["a user the project's rule leaves out", () => signRs256(orbClaims({ project_id: "proj-2", user_id: "user-a" }), amp)],
    ["a thread others can steer", () => signRs256(orbClaims({ thread_non_owner_can_influence: true }), amp)],
    ["a setup token without a thread", () => signRs256(orbClaims({ thread_id: undefined, user_id: undefined }), amp)],
    ["another key under Amp's kid", async () => {
      const forged = await generateSigningKey();
      return signRs256(orbClaims(), { ...forged, kid: amp.kid });
    }],
  ];
  for (const [what, mint] of refusals) {
    test(`refuses ${what}`, async () => {
      const response = await exchange(await mint());
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.json()).not.toHaveProperty("url");
    });
  }

  test("accepts a user the project's rule names", async () => {
    const response = await exchange(await signRs256(orbClaims({ project_id: "proj-2", user_id: "user-b" }), amp));
    expect(response.status).toBe(200);
  });

  test("is spent by its first exchange", async () => {
    const token = await signRs256(orbClaims(), amp);
    expect((await exchange(token)).status).toBe(200);
    expect((await exchange(token)).status).toBe(401);
  });
});

describe("every step is single use", () => {
  test("a login URL works once", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    await login(url);
    expect((await handle(new Request(url), config, deps)).status).toBe(410);
  });

  test("a login URL expires after two minutes", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    clock += 121_000;
    expect((await handle(new Request(url), config, deps)).status).toBe(410);
  });

  test("Access's redirect without the login's cookie is refused", async () => {
    const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: CALLBACK, response_type: "code", state: "s" });
    expect((await call("GET", `/authorize?${query}`)).status).toBe(403);
  });

  test("the cookie works once", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    const { pending } = await login(url);
    const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: CALLBACK, response_type: "code", state: "s" });
    expect((await call("GET", `/authorize?${query}`, { headers: { Cookie: pending } })).status).toBe(403);
  });

  test("a code is redeemed once", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    const { back, tokenResponse } = await login(url);
    expect(tokenResponse.status).toBe(200);
    const again = await call("POST", "/token", {
      body: new URLSearchParams({
        grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: CALLBACK,
        client_id: config.clientId, client_secret: config.clientSecret,
      }),
    });
    expect(again.status).toBe(400);
  });
});

describe("Access as the client", () => {
  test("a wrong client secret gets no token", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    const { tokenResponse } = await login(url, { secret: "s3cret-valuf" });
    expect(tokenResponse.status).toBe(401);
  });

  test("a redirect URI other than the team's callback is refused", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    const pending = (await handle(new Request(url), config, deps)).headers.get("Set-Cookie")!.split(";")[0]!;
    const query = new URLSearchParams({
      client_id: config.clientId, redirect_uri: "https://evil.example.com/cdn-cgi/access/callback", response_type: "code",
    });
    expect((await call("GET", `/authorize?${query}`, { headers: { Cookie: pending } })).status).toBe(400);
  });

  test("a PKCE verifier that does not match gets no token", async () => {
    const { url } = await (await exchange(await signRs256(orbClaims(), amp))).json<{ url: string }>();
    const pending = (await handle(new Request(url), config, deps)).headers.get("Set-Cookie")!.split(";")[0]!;
    const query = new URLSearchParams({
      client_id: config.clientId, redirect_uri: CALLBACK, response_type: "code",
      code_challenge: await s256("the-right-verifier"), code_challenge_method: "S256",
    });
    const back = new URL((await call("GET", `/authorize?${query}`, { headers: { Cookie: pending } })).headers.get("Location")!);
    const response = await call("POST", "/token", {
      body: new URLSearchParams({
        grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: CALLBACK,
        client_id: config.clientId, client_secret: config.clientSecret, code_verifier: "the-wrong-verifier",
      }),
    });
    expect(response.status).toBe(400);
  });
});
