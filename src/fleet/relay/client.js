// The relays, from a coordinator's side: where they are, who this coordinator
// is to each, and the key a GitHub token comes back sealed to. There are two,
// and since Round A they are two services, not one:
//
//   THE PUSH RELAY is push-apn-relay at https://push.consultinc.group, which
//   relays notifications to APNs and FCM with the app's credentials and keeps
//   nothing about them. It lives in push-relay/ of this repository for now,
//   self-contained, and moves to a repository of its own later; this side
//   imports nothing from it and speaks only its published contracts
//   (push-relay/contract/v1.json and v2.json). push.js builds and seals every
//   request before it leaves. What it keeps is in docs/relay-terms.md.
//
//   THE SIGN-IN RELAY (`fleetwright-auth` in the docs; the script is still
//   called fleetwright-relay, because its Durable Object namespace is the
//   script's) finishes a GitHub sign-in with the App's secret and seals the
//   token to this coordinator's key. That one is in relay.js, here.
//
// OUR COORDINATOR reaches the push relay through a service binding, `PUSH`
// (wrangler.production.toml), which names it with no secret at all: the
// binding is the credential. EVERY OTHER COORDINATOR is a sender of its own
// over HTTPS, and since contract v2 (CONTRACT-T §16) a sender is a KEY, not a
// secret:
//
//   FLEETWRIGHT_PUSH_RELAY_INVITE  the owner's invite for this coordinator's
//                                  key and host, `invite1.…`. Not a secret
//   FLEETWRIGHT_PUSH_RELAY_URL     https://push.consultinc.group, which is
//                                  also what an unset one means
//
// The key is made by the coordinator itself, the first time it starts with
// push on, and kept in its Durable Object (registrar.js); the public half is
// shown at https://<host>/.well-known/push-apn-relay, which is what the
// self-hoster sends the relay's owner, and the private half never leaves the
// object. With the invite set, the coordinator registers by itself: the relay
// checks the invite, issues a challenge, and fetches
// https://<host>/.well-known/push-apn-relay/<challenge> to see the same key
// answered from the host the invite names. Every request after that is
// signed over its method, path, the relay's host, the time, a nonce and the
// digest of its exact body (signRequest, below), so a leaked log line or
// header is one request, unusable after five minutes or once used.
//
// THE NAME IS FLEETWRIGHT_PUSH_RELAY_INVITE, NOT FLEETWRIGHT_RELAY_INVITE:
// FLEETWRIGHT_RELAY_* is the sign-in relay's namespace (below).
//
// v1 SENDERS KEEP SENDING UNTIL 2027-03-10. A coordinator registered under
// contract v1 has an id and a secret:
//
//   FLEETWRIGHT_PUSH_RELAY_SENDER  the sender id the relay issued
//   FLEETWRIGHT_PUSH_RELAY_SECRET  SECRET. That sender's secret
//
// and goes on sending with them, unchanged, until it is registered under v2
// or the relay's v1Until for this app arrives (PUSH_RELAY_V1_UNTIL), so
// moving to an invite loses no notification. Once v2 registration completes
// it tells the relay to forget the v1 sender, once, and signs from then on.
//
// THE OLD NAMES STILL WORK FOR v1 PUSH until then too. A fleet registered with
// the relay on fleet.thetech.network has FLEETWRIGHT_RELAY_URL, _FLEET and
// _SECRET, and its registration was copied to push-apn-relay with the same id
// and the same secret's hash (scripts/relay-import.mjs, run before the old
// relay starts forwarding). So the fleet id is a sender id and its secret is
// that sender's secret, read when the new names are not set, and once the
// import is done a self-hoster changes the URL and nothing else:
//
//   FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group, with the old
//   _FLEET and _SECRET kept as they are. Not FLEETWRIGHT_RELAY_URL, which is
//   the sign-in relay's address as well and stays where it is.
//
// A coordinator that changes nothing keeps working too, until v1Until: with
// only the old names, a notification goes to
// <FLEETWRIGHT_RELAY_URL>/relay/v1/push in the old relay's own words, as
// before. The old relay delivers it itself until the registrations are copied
// and its forwarding is switched on, and then translates it and hands it on
// to push-apn-relay (relay.js, `proxyPush`).
//
// The sign-in relay needs one more, unchanged:
//
//   FLEETWRIGHT_RELAY_KEY      SECRET. The private half of the key GitHub
//                              tokens are sealed to, as a P-256 JWK.
//
// PORTABLE, like push.js: the Worker coordinator runs this.

import { toBase64Url, fromBase64 } from '../push-crypto.js';
import { canonicalJson, sign } from '../crypto.js';

/** Where push-apn-relay answers. A self-hoster's FLEETWRIGHT_PUSH_RELAY_URL is normally this. */
export const PUSH_RELAY_ORIGIN = 'https://push.consultinc.group';

/**
 * The app every request names. A sender is bound to one app in push-apn-relay
 * (its apps.json), which takes the APNs topic and the credentials from that
 * record and never from the request, so this is the whole of what a
 * coordinator says about whose phones these are.
 */
export const PUSH_RELAY_APP = 'fleetwright';

/**
 * A push-apn-relay request's body (`POST /v1/push` and the signed
 * `POST /v2/push`), over the binding and over HTTPS alike: the app, the
 * items, and `scope` when this coordinator sends for one fleet of several.
 * The relay counts a scope as it counted a whole fleet, so one fleet cannot
 * spend the hour of a sender that sends for all of them (CONTRACT-T §8.4).
 * The scope is the fleet's id, never its slug or its address: it is a
 * counter key to the relay, and says nothing about whose fleet it is. Signed,
 * it is covered by the body's digest like the rest (§16.7).
 *
 * @param {unknown[]} items @param {string|null} [scope]
 */
export function pushBody(items, scope = null) {
  return { app: PUSH_RELAY_APP, ...(scope ? { scope } : {}), items };
}

/**
 * When push-apn-relay stops taking v1 calls from Fleetwright's senders: the
 * start of 2027-03-10 UTC, its apps.json `v1Until` for this app. Kept here
 * because the coordinator is deployed apart from the relay and cannot read
 * that file; the relay is the authority, and answers `410 version_retired`
 * from that day whatever this says.
 */
export const PUSH_RELAY_V1_UNTIL = Date.UTC(2027, 2, 10);

/**
 * The context prefix of every push relay signature (CONTRACT-T §16.3): the
 * same construction as crypto.js `signingInput`, which signs
 * `agent-fleet/v1/<context>`, under a prefix of the relay's own, so no
 * signature made for a fleet purpose ever verifies as a relay signature or
 * the reverse. The `v1` is the signing format's version, not the API's.
 */
export const RELAY_SIGNING = 'push-apn-relay/v1/';

/**
 * @typedef {{ url: string, sender: string, secret: string, legacy: boolean }} V1Door
 *   a v1 sender: where it sends, its id and its secret, and whether that is
 *   the old relay spoken to in its own words (push.js, relayPusher)
 */

/**
 * The push relay over HTTPS in this environment, or null when the address
 * set for it is not one.
 *
 * `url` is push-apn-relay's base for v2, which is
 * FLEETWRIGHT_PUSH_RELAY_URL or, unset, push.consultinc.group: a coordinator
 * with no credentials of its own sends there once it is registered, and
 * makes its key whether or not an invite is set yet, so the key is there to
 * ask for one with. `invite` is FLEETWRIGHT_PUSH_RELAY_INVITE as set, or
 * null; it is checked by the relay, never here. `v1` is a v1 sender, or null
 * when there is none: optional now, and used only until v2 registration
 * completes or PUSH_RELAY_V1_UNTIL.
 *
 * THE v1 SENDER AND ITS SECRET ARE A PAIR, taken from one set of names: the
 * new pair when either new name is set, the old pair otherwise. Mixed, a new
 * sender with an old fleet's secret was a 401 on every notification with
 * nothing in the log to say why.
 *
 * A URL THAT IS SET AND IS NOT ONE IS SAID, and nothing is chosen instead:
 * whoever set FLEETWRIGHT_PUSH_RELAY_URL meant it, and quietly sending
 * somewhere else would be a guess.
 *
 * @param {Record<string, unknown>} env
 * @param {{ warn: Function }} [logger]
 * @returns {{ url: string, invite: string|null, v1: V1Door|null }|null}
 */
export function pushRelayFromEnv(env, logger) {
  const warn = (/** @type {string} */ m) => logger?.warn(`push: ${m}`);
  const given = text(env.FLEETWRIGHT_PUSH_RELAY_URL);
  const url = given ? origin(given) : PUSH_RELAY_ORIGIN;
  if (!url) {
    warn('FLEETWRIGHT_PUSH_RELAY_URL is not an https origin, such as https://push.consultinc.group. Not sending through the relay.');
    return null;
  }
  return { url, invite: text(env.FLEETWRIGHT_PUSH_RELAY_INVITE) || null, v1: v1Sender(env, warn, given ? url : '') };
}

/**
 * The v1 sender in this environment, or null.
 *
 * @param {Record<string, unknown>} env @param {(m: string) => void} warn
 * @param {string} pushUrl  FLEETWRIGHT_PUSH_RELAY_URL's origin, or '' when unset
 * @returns {V1Door|null}
 */
function v1Sender(env, warn, pushUrl) {
  const fresh = text(env.FLEETWRIGHT_PUSH_RELAY_SENDER) || text(env.FLEETWRIGHT_PUSH_RELAY_SECRET);
  const sender = fresh ? text(env.FLEETWRIGHT_PUSH_RELAY_SENDER) : text(env.FLEETWRIGHT_RELAY_FLEET);
  const secret = fresh ? text(env.FLEETWRIGHT_PUSH_RELAY_SECRET) : text(env.FLEETWRIGHT_RELAY_SECRET);
  if (!sender || !secret) {
    if (fresh) warn('FLEETWRIGHT_PUSH_RELAY_SENDER and FLEETWRIGHT_PUSH_RELAY_SECRET go together, and one of them is not set. Not sending through the relay.');
    return null;
  }
  if (pushUrl) return { url: pushUrl, sender, secret, legacy: false };
  // THE OLD ADDRESS, spoken to as it always was: its paths are under /relay,
  // and it delivers what it is sent until it forwards to push-apn-relay. The
  // new relay's own address under the old name is taken as it is: a fleet
  // that pointed FLEETWRIGHT_RELAY_URL straight at push-apn-relay meant that.
  const old = origin(env.FLEETWRIGHT_RELAY_URL);
  if (!old) {
    if (text(env.FLEETWRIGHT_RELAY_URL)) warn('FLEETWRIGHT_RELAY_URL is not an https origin. Not sending through the relay.');
    return null;
  }
  return old === PUSH_RELAY_ORIGIN ? { url: old, sender, secret, legacy: false } : { url: `${old}/relay`, sender, secret, legacy: true };
}

/**
 * An invite's fields, decoded for the coordinator's own checks before it asks
 * the relay anything: that it names this coordinator's key and the host it is
 * served on (registrar.js). NOT VERIFIED, and it does not need to be: the
 * relay checks the owner's signature, and nothing here trusts a field for
 * more than deciding not to send a request that would be refused.
 *
 * @param {unknown} invite  `invite1.<base64url(payload)>.<base64url(signature)>`
 * @returns {{ v?: unknown, app?: unknown, domain?: unknown, key?: unknown, kid?: unknown, nonce?: unknown, issuedAt?: unknown, expires?: unknown }|null}
 */
export function inviteFields(invite) {
  const m = /^invite1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{86})$/.exec(text(invite));
  if (!m) return null;
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(m[1])));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The proof of possession for `POST /v2/senders/verify`: the new key's
 * signature over the registration, `push-apn-relay/v1/register` and the
 * canonical `{ app, challenge, domain?, host, invite, key, ts }`. `invite` is
 * the invite's nonce, `host` the relay's host as it is asked, and `domain` is
 * left out for an app that proves none, because canonical JSON drops
 * `undefined`.
 *
 * @param {{ app: string, challenge: string, domain?: string, host: string, invite: string, key: string, ts: number }} fields
 * @param {import('node:crypto').webcrypto.JsonWebKey} privateJwk
 * @returns {Promise<string>} 86 characters of base64url, raw r‖s
 */
export function registerProof({ app, challenge, domain, host, invite, key, ts }, privateJwk) {
  return sign(privateJwk, relaySigningInput('register', { app, challenge, domain, host: host.toLowerCase(), invite, key, ts }));
}

/**
 * The `Authorization` header of a signed v2 request:
 * `Signed <sender>.<ts>.<nonce>.<signature>`, the signature over
 * `push-apn-relay/v1/request` and the canonical
 * `{ body, host, method, nonce, path, sender, ts }`.
 *
 * `body` is the SHA-256, in hex, of THE EXACT BYTES SENT, so the caller
 * serialises once and sends what it signed (push.js, relayPusher); a body
 * serialised twice can differ in a way that changes nothing a parser sees and
 * every bit a digest does. `path` is the whole target, because v2 takes no
 * query string. `ts` and `nonce` are now and 16 random bytes unless given.
 *
 * @param {{ privateJwk: import('node:crypto').webcrypto.JsonWebKey, sender: string, method: string, path: string, host: string,
 *   bodyBytes: Uint8Array, ts?: number, nonce?: string }} request
 * @returns {Promise<string>}
 */
export async function signRequest({ privateJwk, sender, method, path, host, bodyBytes, ts = Date.now(), nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16))) }) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bodyBytes)));
  const body = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
  const signature = await sign(privateJwk, relaySigningInput('request', { body, host: host.toLowerCase(), method: method.toUpperCase(), nonce, path, sender, ts }));
  return `Signed ${sender}.${ts}.${nonce}.${signature}`;
}

/**
 * The exact text a relay signature covers: the context line, a newline and
 * the payload as canonical JSON, keys sorted and `undefined` dropped.
 *
 * @param {'register'|'request'} context @param {Record<string, unknown>} payload
 */
function relaySigningInput(context, payload) {
  return `${RELAY_SIGNING}${context}\n${canonicalJson(payload)}`;
}

/**
 * The sign-in relay's configuration in this environment, or null when there
 * is none. It needs the url, fleet and secret it registered with; the key
 * makes it usable, and `privateJwk`/`publicKey` are null without it.
 *
 * @param {Record<string, unknown>} env
 * @returns {{ url: string, fleet: string, secret: string, privateJwk: import('node:crypto').webcrypto.JsonWebKey|null, publicKey: string|null }|null}
 */
export function relayFromEnv(env) {
  const url = origin(env.FLEETWRIGHT_RELAY_URL);
  const fleet = text(env.FLEETWRIGHT_RELAY_FLEET);
  const secret = text(env.FLEETWRIGHT_RELAY_SECRET);
  if (!url || !fleet || !secret) return null;
  const jwk = parseJwk(text(env.FLEETWRIGHT_RELAY_KEY));
  return { url, fleet, secret, privateJwk: jwk, publicKey: jwk ? publicOf(jwk) : null };
}

/** A setting as text, or '' for anything that is not one. @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * An https origin with nothing after it, or ''. A relay over plain HTTP is no
 * relay: the secret would cross in the clear.
 *
 * @param {unknown} value
 */
function origin(value) {
  const url = text(value).replace(/\/+$/, '');
  return /^https:\/\/[^/\s]+$/.test(url) ? url : '';
}

/**
 * A P-256 private JWK, or null. Parsed, not trusted: a key that is not one
 * is no OAuth relay, said once at boot by whoever reads the null, rather than
 * a sign-in that fails after the person has authorised it.
 *
 * @param {string} raw
 * @returns {import('node:crypto').webcrypto.JsonWebKey|null}
 */
function parseJwk(raw) {
  if (!raw) return null;
  try {
    const jwk = JSON.parse(raw);
    if (jwk?.kty !== 'EC' || jwk?.crv !== 'P-256' || typeof jwk.d !== 'string' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
    return { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y };
  } catch {
    return null;
  }
}

/**
 * The public half as push-crypto.js takes it: the uncompressed point,
 * 0x04 || x || y, base64url. The same form a phone registers its push key in.
 *
 * @param {import('node:crypto').webcrypto.JsonWebKey} jwk
 */
export function publicOf(jwk) {
  const x = fromBase64(String(jwk.x));
  const y = fromBase64(String(jwk.y));
  const raw = new Uint8Array(1 + x.length + y.length);
  raw[0] = 0x04;
  raw.set(x, 1);
  raw.set(y, 1 + x.length);
  return toBase64Url(raw);
}
