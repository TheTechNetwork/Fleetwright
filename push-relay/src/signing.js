// The relay's signatures: what an owner's invite, a sender's proof of
// possession and a sender's request are signed over, and how a signature is
// checked. ECDSA P-256 with SHA-256 through WebCrypto, so it runs unchanged in
// a Worker and under Node (scripts/invite.mjs signs with it).
//
// THE SAME CONSTRUCTION AS FLEETWRIGHT'S, WITH ITS OWN PREFIX. Fleetwright's
// src/fleet/crypto.js signs `agent-fleet/v1/<context>\n<canonical JSON>`; this
// signs `push-apn-relay/v1/<context>\n<canonical JSON>`. The relay is
// app-neutral and moves to its own repository, and a distinct prefix means no
// signature any Fleetwright key makes for a fleet purpose can verify here, or
// the reverse, even if a key were reused by mistake. The `v1` is the signing
// format's version, not the API's. This is a copy and not an import because
// nothing here imports from the rest of Fleetwright (CLAUDE.md); the fixture
// ../test/fixtures/push-apn-relay/v2/signing.json holds the exact strings and
// signatures, and both copies are checked against it, so they cannot drift.
//
// The forms (CONTRACT.md, "Keys and signatures"):
//
//   a public key   the uncompressed point 0x04‖x‖y, 65 bytes, base64url: 87 characters
//   a signature    WebCrypto's raw r‖s (IEEE P1363), 64 bytes, base64url: 86 characters
//   a kid          16 hex characters of SHA-256 over {"crv","kty","x","y"}, Fleetwright's fingerprint()
//   a nonce        16 random bytes, base64url: 22 characters
//   a challenge    32 random bytes, base64url: 43 characters
//
// ONE SPELLING PER VALUE. base64url has more than one string for some byte
// strings (the spare bits of the last character), and a key compared as text
// in two spellings would be two keys: a revoked key could come back under
// another spelling. `fromB64url` refuses anything that does not re-encode to
// itself.

export const SIGNING_PREFIX = 'push-apn-relay/v1/';

export const KEY_RE = /^[A-Za-z0-9_-]{87}$/;
export const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;
export const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
export const KID_RE = /^[0-9a-f]{16}$/;

const ECDSA = /** @type {const} */ ({ name: 'ECDSA', namedCurve: 'P-256' });
const SIGN = /** @type {const} */ ({ name: 'ECDSA', hash: 'SHA-256' });

/**
 * JSON with keys sorted, `undefined` dropped and no whitespace: the same as
 * Fleetwright's `canonical()`, so two encoders of one object agree byte for
 * byte.
 *
 * @param {unknown} value @returns {string}
 */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(/** @type {Record<string, unknown>} */ (value))
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/**
 * The exact text a signature covers: the context line, a newline, and the
 * payload as canonical JSON. `invite`, `register` and `request` are the three
 * contexts, and a signature for one never verifies as another.
 *
 * @param {'invite'|'register'|'request'} context @param {Record<string, unknown>} payload
 */
export function relaySigningInput(context, payload) {
  return `${SIGNING_PREFIX}${context}\n${canonical(payload)}`;
}

/**
 * A public key as a JWK, or null when it is not 65 bytes starting 0x04 in
 * the one spelling. Whether the point is on the curve is WebCrypto's to say,
 * when it is imported.
 *
 * @param {string} key87 @returns {{ kty: 'EC', crv: 'P-256', x: string, y: string }|null}
 */
export function keyOf(key87) {
  if (typeof key87 !== 'string' || !KEY_RE.test(key87)) return null;
  const raw = fromB64url(key87);
  if (!raw || raw.length !== 65 || raw[0] !== 0x04) return null;
  return { kty: 'EC', crv: 'P-256', x: b64url(raw.subarray(1, 33)), y: b64url(raw.subarray(33)) };
}

/**
 * The key, imported for verifying, or null when it is not a P-256 point.
 *
 * @param {string} key87 @returns {Promise<CryptoKey|null>}
 */
export async function importPublic(key87) {
  const jwk = keyOf(key87);
  if (!jwk) return null;
  try {
    return await crypto.subtle.importKey('jwk', jwk, ECDSA, false, ['verify']);
  } catch {
    return null;
  }
}

/**
 * Whether `sig86` is `key87`'s signature over `text`. False for anything
 * malformed rather than a throw: every caller answers "not signed" either way.
 *
 * @param {string} key87 @param {string} sig86 @param {string} text
 */
export async function verifyP256(key87, sig86, text) {
  if (typeof sig86 !== 'string' || !SIGNATURE_RE.test(sig86)) return false;
  const signature = fromB64url(sig86);
  const key = await importPublic(key87);
  if (!signature || signature.length !== 64 || !key) return false;
  try {
    return await crypto.subtle.verify(SIGN, key, /** @type {BufferSource} */ (signature), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/**
 * A signature over `text` with a private key, raw r‖s in base64url. WebCrypto
 * and not `openssl dgst`, which makes DER.
 *
 * @param {CryptoKey} privateKey @param {string} text
 */
export async function signP256(privateKey, text) {
  return b64url(new Uint8Array(await crypto.subtle.sign(SIGN, privateKey, new TextEncoder().encode(text))));
}

/**
 * A key's kid: Fleetwright's `fingerprint()`, 16 hex characters of SHA-256
 * over the canonical `{ crv, kty, x, y }`. For messages and for telling keys
 * apart, never as the binding: an invite binds the whole key.
 *
 * @param {string} key87 @returns {Promise<string|null>}
 */
export async function kidOf(key87) {
  const jwk = keyOf(key87);
  if (!jwk) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(jwk))));
  return hex(digest.subarray(0, 8));
}

/** The 87-character form of a public JWK's point. @param {{ x?: string, y?: string }} jwk */
export function publicOf(jwk) {
  const x = fromB64url(String(jwk.x ?? ''));
  const y = fromB64url(String(jwk.y ?? ''));
  if (!x || !y || x.length !== 32 || y.length !== 32) throw new Error('not a P-256 public key');
  const raw = new Uint8Array(65);
  raw[0] = 0x04;
  raw.set(x, 1);
  raw.set(y, 33);
  return b64url(raw);
}

/** SHA-256 of bytes, in hex: the `body` of a signed request. @param {Uint8Array} bytes */
export async function sha256Hex(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes))));
}

/** `n` random bytes in base64url. @param {number} n */
export function randomB64url(n) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

/** @param {Uint8Array} bytes */
export function b64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * base64url to bytes, or null for anything that is not exactly one spelling
 * of some bytes (above, "One spelling per value").
 *
 * @param {string} text @returns {Uint8Array|null}
 */
export function fromB64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  let binary;
  try {
    binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return b64url(bytes) === text ? bytes : null;
}

/** @param {Uint8Array} bytes */
function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
