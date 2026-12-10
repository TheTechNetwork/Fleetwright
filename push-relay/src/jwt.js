// The two signatures the providers ask for, with WebCrypto so they run
// unchanged in a Worker and under Node: ES256 for Apple's provider token
// (apns.js) and RS256 for Google's service-account assertion (fcm.js).
//
// Adapted from Fleetwright's src/fleet/push.js (`signJwtES256`,
// `signJwtRS256`, `pemToBytes`).

/**
 * An APNs provider token, signed with ES256.
 *
 * WebCrypto returns the signature as raw r||s, which is exactly what a JWS
 * wants. The DER wrapping that trips people up belongs to other APIs, and is
 * what Apple answers with `InvalidProviderToken`.
 *
 * @param {Record<string, unknown>} claim
 * @param {string} pem PKCS#8, the contents of the .p8
 * @param {string} keyId
 */
export async function signJwtES256(claim, pem, keyId) {
  const unsigned = `${encodePart({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${encodePart(claim)}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(signature))}`;
}

/**
 * A service-account assertion, signed with RS256.
 *
 * @param {Record<string, unknown>} claim
 * @param {string} pem PKCS#8, as it appears in the service-account JSON
 */
export async function signJwtRS256(claim, pem) {
  const unsigned = `${encodePart({ alg: 'RS256', typ: 'JWT' })}.${encodePart(claim)}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToBytes(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(signature))}`;
}

/**
 * A PEM private key as bytes. The newlines in a service-account JSON are
 * often a literal backslash-n by the time it has been through a secret store,
 * which makes an import error that says nothing useful, so both are accepted.
 *
 * @param {string} pem
 */
export function pemToBytes(pem) {
  const body = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/, '')
    .replace(/-----END [^-]+-----/, '')
    .replace(/\s+/g, '');
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** @param {unknown} part */
function encodePart(part) {
  return b64url(new TextEncoder().encode(JSON.stringify(part)));
}

/** @param {Uint8Array} bytes */
export function b64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
