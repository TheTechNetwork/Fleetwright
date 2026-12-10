// The relays, from a coordinator's side: where they are, who this coordinator
// is to each, and the key a GitHub token comes back sealed to. There are two,
// and since Round A they are two services, not one:
//
//   THE PUSH RELAY is push-apn-relay at https://push.consultinc.group, its own
//   private repository, which relays notifications to APNs and FCM with the
//   app's credentials and keeps nothing about them. Fleetwright holds the
//   public copy of its API (contracts/push-apn-relay/v1.json) and this side of
//   it; push.js builds and seals every request before it leaves. What it keeps
//   is in docs/relay-terms.md, which stays here, public.
//
//   THE SIGN-IN RELAY (`fleetwright-auth` in the docs; the script is still
//   called fleetwright-relay, because its Durable Object namespace is the
//   script's) finishes a GitHub sign-in with the App's secret and seals the
//   token to this coordinator's key. That one is in relay.js, here.
//
// OUR COORDINATOR reaches the push relay through a service binding, `PUSH`
// (wrangler.production.toml), which names it with no secret at all: the
// binding is the credential. EVERY OTHER COORDINATOR, a fork or a
// self-hosted one, registers a sender once and sets three values:
//
//   FLEETWRIGHT_PUSH_RELAY_URL     https://push.consultinc.group
//   FLEETWRIGHT_PUSH_RELAY_SENDER  the sender id the relay issued
//   FLEETWRIGHT_PUSH_RELAY_SECRET  SECRET. That sender's secret
//
// THE OLD NAMES STILL WORK FOR PUSH until the old address is retired. A fleet
// registered with the relay on fleet.thetech.network has FLEETWRIGHT_RELAY_URL,
// _FLEET and _SECRET, and its registration was copied to push-apn-relay with
// the same id and the same secret's hash (scripts/relay-import.mjs). So the
// fleet id is a sender id and its secret is that sender's secret, read when
// the new names are not set, and a self-hoster changes the URL and nothing
// else:
//
//   FLEETWRIGHT_PUSH_RELAY_URL=https://push.consultinc.group, with the old
//   _FLEET and _SECRET kept as they are. Not FLEETWRIGHT_RELAY_URL, which is
//   the sign-in relay's address as well and stays where it is.
//
// A coordinator that changes nothing keeps working too: with only the old
// names, a notification goes to <FLEETWRIGHT_RELAY_URL>/relay/v1/push, which
// the old relay now hands on to push-apn-relay (relay.js, `proxyPush`).
//
// The sign-in relay needs one more, unchanged:
//
//   FLEETWRIGHT_RELAY_KEY      SECRET. The private half of the key GitHub
//                              tokens are sealed to, as a P-256 JWK.
//
// PORTABLE, like push.js: the Worker coordinator runs this.

import { toBase64Url, fromBase64 } from '../push-crypto.js';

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
 * The push relay over HTTPS in this environment, or null when there is none.
 * `url` is the base the contract's paths go under (`${url}/v1/push`).
 *
 * @param {Record<string, unknown>} env
 * @returns {{ url: string, sender: string, secret: string }|null}
 */
export function pushRelayFromEnv(env) {
  const sender = text(env.FLEETWRIGHT_PUSH_RELAY_SENDER) || text(env.FLEETWRIGHT_RELAY_FLEET);
  const secret = text(env.FLEETWRIGHT_PUSH_RELAY_SECRET) || text(env.FLEETWRIGHT_RELAY_SECRET);
  if (!sender || !secret) return null;
  const url = origin(env.FLEETWRIGHT_PUSH_RELAY_URL);
  if (url) return { url, sender, secret };
  // THE OLD ADDRESS, through the old relay's hand-on. Its paths were under
  // /relay, so the contract's /v1/push lands on /relay/v1/push there. The new
  // relay's own address under the old name is taken as it is: a fleet that
  // pointed FLEETWRIGHT_RELAY_URL straight at push-apn-relay meant that.
  const old = origin(env.FLEETWRIGHT_RELAY_URL);
  if (!old) return null;
  return { url: old === PUSH_RELAY_ORIGIN ? old : `${old}/relay`, sender, secret };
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
