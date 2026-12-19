// The Amp login bridge: a minimal OpenID Connect identity provider that Cloudflare Access trusts as a
// login method, and that signs in exactly one identity, the deployment's Amp account, and only for
// an Amp orb that proves itself with an Amp workload identity token.
//
//   1. POST /exchange: an orb sends `amp orb id-token --audience <this origin>`. Its signature, issuer,
//      audience, lifetime, single use and project are checked; the answer is a one-time login URL.
//   2. GET /start: the URL. Its ticket is spent, a short-lived cookie on this origin remembers the
//      login, and the browser is sent to LANDING_PATH on the router, which a path-scoped Access
//      application covers with this bridge as its only login method and instant auth.
//   3. GET /authorize: Access sends the browser here. The cookie is spent and Access gets a
//      one-time code.
//   4. POST /token: Access's servers trade the code, with the client secret, for an ID token naming
//      the Amp account's email. Access then issues its own session for that email, which is what
//      the Workshop verifies: nothing behind Access trusts this Worker directly.
//
// Every credential here is single use and expires within minutes. The session Access issues lasts
// as long as the Access application's session duration says.
//
//   5. GET LANDING_PATH: once signed in, the router forwards it here, and the browser goes on to the
//      page it asked for. Access's global session signs it in there without another login page.

import { randomToken, s256, signRs256, verifyRs256, type Claims, type SigningKey } from "./jwt.js";

export const AMP_ISSUER = "https://ampcode.com/api/workload-identity";
const AMP_JWKS_URL = `${AMP_ISSUER}/jwks.json`;

/** Longest orb token accepted, `exp - iat`: Amp's thread claims describe the thread when it was minted. */
export const MAX_AMP_TOKEN_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 60;
const TICKET_SECONDS = 120;
const PENDING_SECONDS = 120;
const CODE_SECONDS = 60;
const ID_TOKEN_SECONDS = 300;
const PENDING_COOKIE = "__Host-amp_login";

/**
 * Where a login lands on the router, which forwards `/gatekeeper/amplogin/*` to this Worker. Its own
 * Access application gives the login instant auth, which the router's main one cannot while it
 * offers its users their own login method beside this one.
 */
export const LANDING_PATH = "/gatekeeper/amplogin/land";

/**
 * The same hop for the deployment's own users: a bookmark whose path-scoped Access application has
 * their usual login method alone, and so instant auth, which the main one gave up to offer this
 * bridge beside it. Access's global session then carries them to the page they asked for.
 */
export const SIGN_IN_PATH = "/gatekeeper/amplogin/sign-in";

/** One way in: orbs of `projectId` in `workspaceId`, and only threads `userIds` created when set. */
export interface AllowRule {
  workspaceId: string;
  projectId: string;
  userIds?: string[];
}

export interface BridgeConfig {
  /** This Worker's public origin: the audience orb tokens must name, and the issuer of its ID tokens. */
  origin: string;
  /** The router's public origin, behind the Access application that has this bridge as a login method. */
  routerOrigin: string;
  /** The Access team origin, `https://<team>.cloudflareaccess.com`. */
  accessTeam: string;
  clientId: string;
  clientSecret: string;
  /** The Amp account's email, the one identity this bridge ever asserts. */
  email: string;
  allow: AllowRule[];
}

/** Single-use, expiring records. A Durable Object in production, so a take is atomic. */
export interface Store {
  /** Saves `value` under `key` until `expiresAt` (ms). False, saving nothing, when `key` is held. */
  add(key: string, value: unknown, expiresAt: number): Promise<boolean>;
  /** Removes and returns the value under `key`; undefined when absent or expired. */
  take(key: string): Promise<unknown>;
  signingKey(): Promise<SigningKey>;
}

export interface Deps {
  store: Store;
  /** Amp's public key `kid`, from its JWKS. */
  ampKey: (kid: string) => Promise<JsonWebKey | undefined>;
  now: () => number;
  log: (event: Record<string, unknown>) => void;
}

/** What an orb proved, carried from exchange to ID token for Access's audit trail. */
interface OrbIdentity {
  thread_id: string;
  user_id: string;
  workspace_id: string;
  project_id: string;
}

interface Pending {
  orb: OrbIdentity;
}

interface Code {
  orb: OrbIdentity;
  redirectUri: string;
  nonce?: string;
  codeChallenge?: string;
}

class Refused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reads the Worker's vars and secret; throws naming the first missing one. */
export function readConfig(env: Record<string, unknown>): BridgeConfig {
  const text = (name: string) => {
    const value = env[name];
    if (typeof value !== "string" || !value) throw new Error(`${name} is not set.`);
    return value;
  };
  const allow: unknown = JSON.parse(text("AMP_LOGIN_ALLOW"));
  if (!Array.isArray(allow) || !allow.length || !allow.every((rule: AllowRule) =>
      typeof rule?.workspaceId === "string" && rule.workspaceId &&
      typeof rule.projectId === "string" && rule.projectId &&
      (rule.userIds === undefined || Array.isArray(rule.userIds) && rule.userIds.every((id) => typeof id === "string")))) {
    throw new Error("AMP_LOGIN_ALLOW must be a non-empty array of { workspaceId, projectId, userIds? }.");
  }
  return {
    origin: text("AMP_LOGIN_ORIGIN"),
    routerOrigin: text("AMP_LOGIN_ROUTER_ORIGIN"),
    accessTeam: text("AMP_LOGIN_ACCESS_TEAM"),
    clientId: text("AMP_LOGIN_CLIENT_ID"),
    clientSecret: text("AMP_LOGIN_CLIENT_SECRET"),
    email: text("AMP_LOGIN_EMAIL"),
    allow: allow as AllowRule[],
  };
}

let ampJwks: { keys: (JsonWebKey & { kid?: string })[]; fetchedAt: number } | undefined;

/** Amp's signing key `kid`, from a JWKS cached for ten minutes and refetched for an unknown `kid`. */
export async function fetchAmpKey(kid: string): Promise<JsonWebKey | undefined> {
  const find = () => ampJwks?.keys.find((key) => key.kid === kid);
  if (ampJwks && Date.now() - ampJwks.fetchedAt < 600_000 && find()) return find();
  const response = await fetch(AMP_JWKS_URL);
  if (!response.ok) throw new Error(`Amp's JWKS answered ${response.status}.`);
  ampJwks = { keys: (await response.json<{ keys: (JsonWebKey & { kid?: string })[] }>()).keys, fetchedAt: Date.now() };
  return find();
}

/** The orb an Amp ID token proves, once every check passes; throws {@link Refused} otherwise. */
async function verifyOrb(token: string, config: BridgeConfig, deps: Deps): Promise<OrbIdentity> {
  let claims: Claims;
  try {
    claims = await verifyRs256(token, deps.ampKey);
  } catch (error) {
    throw new Refused(401, `The Amp ID token is not valid: ${(error as Error).message}.`);
  }
  const now = Math.floor(deps.now() / 1000);
  const { iss, aud, iat, exp, jti, token_use } = claims;
  if (iss !== AMP_ISSUER) throw new Refused(401, "The token is not from Amp.");
  if (aud !== config.origin) throw new Refused(401, `The token's audience must be ${config.origin}.`);
  if (typeof iat !== "number" || typeof exp !== "number" || exp <= now || iat > now + CLOCK_SKEW_SECONDS) {
    throw new Refused(401, "The token has expired or is not valid yet.");
  }
  if (exp - iat > MAX_AMP_TOKEN_SECONDS) {
    throw new Refused(401, `The token may live at most ${MAX_AMP_TOKEN_SECONDS} seconds: mint it with --ttl-seconds ${MAX_AMP_TOKEN_SECONDS} or less.`);
  }
  if (token_use !== "exchanged") throw new Refused(401, "Only tokens from `amp orb id-token` are accepted.");
  const orb = {
    thread_id: claims.thread_id, user_id: claims.user_id,
    workspace_id: claims.workspace_id, project_id: claims.project_id,
  };
  if (!Object.values(orb).every((value) => typeof value === "string" && value)) {
    throw new Refused(403, "Only a thread's token is accepted: it must name its workspace, project, user and thread.");
  }
  const identity = orb as OrbIdentity;
  // Someone besides the thread's owner could steer it, so they could log in through it.
  if (claims.thread_non_owner_can_influence !== false) {
    throw new Refused(403, "This thread can be steered by someone other than its owner, which this login does not allow.");
  }
  const allowed = config.allow.some((rule) =>
    rule.workspaceId === identity.workspace_id && rule.projectId === identity.project_id &&
    (!rule.userIds || rule.userIds.includes(identity.user_id)));
  if (!allowed) throw new Refused(403, "This thread's project is not allowed to log in.");
  if (typeof jti !== "string" || !jti) throw new Refused(401, "The token has no jti.");
  if (!await deps.store.add(`jti:${jti}`, true, (exp + CLOCK_SKEW_SECONDS) * 1000)) {
    throw new Refused(401, "This token was already used. Mint a new one.");
  }
  return identity;
}

/** A path on the router to land on, or `/`. Only a path: never another origin. */
function landingPath(next: unknown): string {
  return typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\")
    ? next : "/";
}

function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function page(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(`<!doctype html><title>Amp login</title><p>${message}</p>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      ...headers,
    },
  });
}

function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...headers },
  });
}

async function exchange(request: Request, config: BridgeConfig, deps: Deps): Promise<Response> {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) throw new Refused(401, "Send `Authorization: Bearer $(amp orb id-token --audience <origin>)`.");
  const orb = await verifyOrb(token, config, deps);
  const body: { next?: unknown } = request.headers.get("Content-Type")?.startsWith("application/json")
    ? await request.json<{ next?: unknown }>().catch(() => ({})) : {};
  const ticket = randomToken();
  const expiresAt = deps.now() + TICKET_SECONDS * 1000;
  await deps.store.add(`ticket:${ticket}`, { orb, next: landingPath(body.next) }, expiresAt);
  deps.log({ event: "amp-login.exchange", ...orb });
  return json({
    url: `${config.origin}/start?ticket=${ticket}`,
    expiresAt: new Date(expiresAt).toISOString(),
    lands: config.routerOrigin,
  });
}

async function start(url: URL, config: BridgeConfig, deps: Deps): Promise<Response> {
  const ticket = url.searchParams.get("ticket");
  const record = ticket ? await deps.store.take(`ticket:${ticket}`) as { orb: OrbIdentity; next: string } | undefined : undefined;
  if (!record) return page(410, "This login link was already used or has expired. Ask the orb for a new one.");
  const pending = randomToken();
  await deps.store.add(`pending:${pending}`, { orb: record.orb } satisfies Pending, deps.now() + PENDING_SECONDS * 1000);
  return redirect(`${config.routerOrigin}${LANDING_PATH}?next=${encodeURIComponent(record.next)}`, {
    "Set-Cookie": `${PENDING_COOKIE}=${pending}; Path=/; Max-Age=${PENDING_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
  });
}

async function authorize(request: Request, url: URL, config: BridgeConfig, deps: Deps): Promise<Response> {
  const params = url.searchParams;
  const redirectUri = params.get("redirect_uri");
  if (params.get("client_id") !== config.clientId || redirectUri !== `${config.accessTeam}/cdn-cgi/access/callback`) {
    return page(400, "Unknown client or redirect URI.");
  }
  if (params.get("response_type") !== "code") return page(400, "Only the code flow is supported.");
  const method = params.get("code_challenge_method");
  if (params.get("code_challenge") && method !== "S256") return page(400, "Only S256 PKCE is supported.");
  const clear = `${PENDING_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
  const id = cookie(request, PENDING_COOKIE);
  const pending = id ? await deps.store.take(`pending:${id}`) as Pending | undefined : undefined;
  if (!pending) {
    return page(403, "Sign-in here happens only through a login link an Amp orb asks for.", { "Set-Cookie": clear });
  }
  const code = randomToken();
  await deps.store.add(`code:${code}`, {
    orb: pending.orb,
    redirectUri,
    nonce: params.get("nonce") ?? undefined,
    codeChallenge: params.get("code_challenge") ?? undefined,
  } satisfies Code, deps.now() + CODE_SECONDS * 1000);
  const back = new URL(redirectUri);
  back.searchParams.set("code", code);
  const state = params.get("state");
  if (state !== null) back.searchParams.set("state", state);
  return redirect(back.toString(), { "Set-Cookie": clear });
}

/** Constant-time string comparison, for the client secret. */
function same(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

async function token(request: Request, config: BridgeConfig, deps: Deps): Promise<Response> {
  const form = await request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value : undefined;
  };
  let clientId = field("client_id");
  let clientSecret = field("client_secret");
  const basic = /^Basic (\S+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (basic) {
    const decoded = atob(basic);
    const colon = decoded.indexOf(":");
    clientId = decodeURIComponent(decoded.slice(0, colon));
    clientSecret = decodeURIComponent(decoded.slice(colon + 1));
  }
  if (clientId !== config.clientId || !clientSecret || !same(clientSecret, config.clientSecret)) {
    return json({ error: "invalid_client" }, 401);
  }
  if (field("grant_type") !== "authorization_code") return json({ error: "unsupported_grant_type" }, 400);
  const code = field("code");
  const record = code ? await deps.store.take(`code:${code}`) as Code | undefined : undefined;
  if (!record || record.redirectUri !== field("redirect_uri")) return json({ error: "invalid_grant" }, 400);
  if (record.codeChallenge) {
    const verifier = field("code_verifier");
    if (!verifier || await s256(verifier) !== record.codeChallenge) return json({ error: "invalid_grant" }, 400);
  }
  const now = Math.floor(deps.now() / 1000);
  const idToken = await signRs256({
    iss: config.origin,
    aud: config.clientId,
    sub: "amp",
    email: config.email,
    email_verified: true,
    name: "Amp",
    iat: now,
    exp: now + ID_TOKEN_SECONDS,
    ...(record.nonce ? { nonce: record.nonce } : {}),
    // Which orb signed in, for Access's logs and the session's `custom` claims.
    amp_thread_id: record.orb.thread_id,
    amp_user_id: record.orb.user_id,
    amp_project_id: record.orb.project_id,
  }, await deps.store.signingKey());
  deps.log({ event: "amp-login.issued", ...record.orb });
  return json({ access_token: randomToken(), token_type: "Bearer", expires_in: ID_TOKEN_SECONDS, id_token: idToken });
}

export async function handle(request: Request, config: BridgeConfig, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  try {
    switch (route) {
      case "POST /exchange": return await exchange(request, config, deps);
      case "GET /start": return await start(url, config, deps);
      case "GET /authorize": return await authorize(request, url, config, deps);
      case `GET ${LANDING_PATH}`:
      case `GET ${SIGN_IN_PATH}`: return redirect(`${config.routerOrigin}${landingPath(url.searchParams.get("next"))}`);
      case "POST /token": return await token(request, config, deps);
      case "GET /jwks.json": return json({ keys: [(await deps.store.signingKey()).publicJwk] });
      case "GET /.well-known/openid-configuration": return json({
        issuer: config.origin,
        authorization_endpoint: `${config.origin}/authorize`,
        token_endpoint: `${config.origin}/token`,
        jwks_uri: `${config.origin}/jwks.json`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      });
      default: return json({ error: "not found" }, 404);
    }
  } catch (error) {
    if (error instanceof Refused) {
      deps.log({ event: "amp-login.refused", route, reason: error.message });
      return json({ error: error.message }, error.status);
    }
    throw error;
  }
}

