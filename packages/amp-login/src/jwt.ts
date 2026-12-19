// RS256 JSON Web Tokens with WebCrypto alone: verifying Amp's orb ID tokens against Amp's JWKS, and
// signing the ID tokens this Worker issues to Cloudflare Access.

export type Claims = Record<string, unknown>;

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function decodeJson(part: string): Claims {
  const value: unknown = JSON.parse(new TextDecoder().decode(fromBase64url(part)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
  return value as Claims;
}

/** Random bytes as base64url: 32 bytes is 256 bits, for tickets, codes and access tokens. */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/**
 * The payload of `token` once its RS256 signature checks out against the key `keyFor` returns for
 * its `kid`. Says nothing about its claims: callers check issuer, audience and lifetime themselves.
 */
export async function verifyRs256(
  token: string,
  keyFor: (kid: string) => Promise<JsonWebKey | undefined>,
): Promise<Claims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJson(headerPart);
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("unexpected token header");
  const jwk = await keyFor(header.kid);
  if (!jwk) throw new Error("unknown signing key");
  const key = await crypto.subtle.importKey("jwk", jwk, RS256, false, ["verify"]);
  const valid = await crypto.subtle.verify(RS256, key, fromBase64url(signaturePart),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`));
  if (!valid) throw new Error("bad signature");
  return decodeJson(payloadPart);
}

/** A signing key pair as JWKs, the public half carrying the `kid` tokens name it by. */
export interface SigningKey {
  kid: string;
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey & { kid: string; alg: "RS256"; use: "sig" };
}

export async function generateSigningKey(): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey(
      { ...RS256, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true,
      ["sign", "verify"]) as CryptoKeyPair;
  const kid = randomToken(12);
  const { n, e } = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey;
  return {
    kid,
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey,
    publicJwk: { kty: "RSA", n, e, kid, alg: "RS256", use: "sig" },
  };
}

export async function signRs256(claims: Claims, key: SigningKey): Promise<string> {
  const encode = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${encode({ alg: "RS256", typ: "JWT", kid: key.kid })}.${encode(claims)}`;
  const privateKey = await crypto.subtle.importKey("jwk", key.privateJwk, RS256, false, ["sign"]);
  const signature = await crypto.subtle.sign(RS256, privateKey, new TextEncoder().encode(input));
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

/** base64url(SHA-256(verifier)): the PKCE S256 code challenge. */
export async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
