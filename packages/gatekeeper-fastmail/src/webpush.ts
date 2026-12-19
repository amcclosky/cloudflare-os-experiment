// Receiving Web Push messages (RFC 8291): Fastmail encrypts every push to a JMAP
// `PushSubscription` with the keys the subscription gave it, as one `aes128gcm` record (RFC 8188),
// and refuses a subscription without keys.

/** A subscription's keys: the private half kept here, the public half and secret given to Fastmail. */
export type PushKeys = {
  /** The P-256 private key, as a JWK. */
  privateKey: JsonWebKey;
  /** The P-256 public key, uncompressed and base64url-encoded: the subscription's `p256dh`. */
  p256dh: string;
  /** 16 random bytes, base64url-encoded: the subscription's `auth`. */
  auth: string;
};

/** The largest push Web Push allows (RFC 8030 §7.2). */
export const MAX_PUSH_BYTES = 4096;

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const SALT_BYTES = 16;
const HEADER_BYTES = SALT_BYTES + 4 + 1;
const PUBLIC_KEY_BYTES = 65;
const TAG_BYTES = 16;

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

/** A new key pair and auth secret for one subscription. */
export async function generatePushKeys(): Promise<PushKeys> {
  const pair = await crypto.subtle.generateKey(P256, true, ["deriveBits"]) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
  return {
    privateKey: await crypto.subtle.exportKey("jwk", pair.privateKey) as JsonWebKey,
    p256dh: base64url(publicKey),
    auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
  };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const text = (value: string) => new TextEncoder().encode(value);

/**
 * Decrypts one push sent to the subscription `keys` made.
 * @returns The plaintext, its padding removed.
 * @throws For a message these keys didn't encrypt, or one that isn't a single `aes128gcm` record.
 */
export async function decryptPush(keys: PushKeys, body: Uint8Array): Promise<Uint8Array> {
  if (body.length > MAX_PUSH_BYTES || body.length < HEADER_BYTES + PUBLIC_KEY_BYTES + TAG_BYTES + 1) {
    throw new Error("Not a Web Push message.");
  }
  const salt = body.subarray(0, SALT_BYTES);
  const recordSize = new DataView(body.buffer, body.byteOffset + SALT_BYTES, 4).getUint32(0);
  if (body[HEADER_BYTES - 1] !== PUBLIC_KEY_BYTES) throw new Error("Not a Web Push message.");
  const senderKey = body.subarray(HEADER_BYTES, HEADER_BYTES + PUBLIC_KEY_BYTES);
  const ciphertext = body.subarray(HEADER_BYTES + PUBLIC_KEY_BYTES);
  // Web Push sends one record, so it must hold the whole message.
  if (ciphertext.length > recordSize) throw new Error("Not a single-record Web Push message.");

  const [privateKey, sender] = await Promise.all([
    crypto.subtle.importKey("jwk", keys.privateKey, P256, false, ["deriveBits"]),
    crypto.subtle.importKey("raw", senderKey, P256, false, []),
  ]);
  // workers-types spell the member `$public`; the runtime reads `public`, as WebCrypto names it.
  const ecdh = { name: "ECDH", public: sender } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, privateKey, 256));
  const ikm = await hkdf(fromBase64url(keys.auth), shared,
    concat(text("WebPush: info\0"), fromBase64url(keys.p256dh), senderKey), 32);
  const [cek, nonce] = await Promise.all([
    hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16),
    hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12),
  ]);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  // The last record ends with a 0x02 delimiter, then any zero padding.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (end < 0 || padded[end] !== 2) throw new Error("A Web Push message's padding is malformed.");
  return padded.subarray(0, end);
}
