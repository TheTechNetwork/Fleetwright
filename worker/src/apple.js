// The auth host's Apple notification, on the coordinator's Worker
// (src/fleet/coordinator/apple-notify.js says why there is one address, and
// does the verifying and the fan-out; this file only gives it the directory).
//
// WHICH WORKER ANSWERS IT: the coordinator's, which serves the auth host
// itself, reached by its `*.<domain>/*` wildcard; the relay is not deployed.
// IF THE RELAY IS EVER TURNED ON, its `auth.<domain>/*` route takes that
// host, and `auth.<domain>/apple/*` then needs a coordinator route of its
// own, more specific than the relay's, which Cloudflare would give the
// request to (worker/deploy-hosts.sh). The verifying and the fan-out owe
// nothing to which Worker calls them (apple-notify.js).
//
// A FLEET THAT DID NOT TAKE IT is asked again, up to TELL_ATTEMPTS times, and
// then given up on and named in the log, with a 502 to whoever reads the
// answer. No retry by Apple is counted on: Apple documents none for these
// notifications (apple-notify.js says what is lost). No row here holds a
// person's address waiting to be retried.

import { APPLE_WITHDRAWAL_HEADER, APPLE_WITHDRAWAL_PATH, TELL_ATTEMPTS, fanOutAppleNotification } from '../../src/fleet/coordinator/apple-notify.js';
import { FLEET_HEADER, fleetHeader, canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { askDirectory, objectOf } from './tenants-do.js';
import { overNoFleet } from './limit-key.js';
import { tokenDigest } from '../../src/fleet/coordinator/spent-tokens.js';

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** @param {unknown} v */
const split = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

const SAID = /** @type {const} */ ({
  200: { ok: true },
  401: { ok: false, text: 'that notification did not verify' },
  502: { ok: false, text: 'not every fleet took it' },
});

/**
 * @param {Request} request @param {any} env
 * @returns {Promise<Response>}
 */
export async function answerAppleNotification(request, env) {
  if (request.method !== 'POST') return json({ ok: false, text: 'Apple posts its notifications here.' }, 405);
  const audiences = split(env.FLEETWRIGHT_AUTH_AUDIENCES);
  if (!audiences.length) return json({ ok: false, text: 'no audience configured' }, 503);
  /** @type {any} */
  const body = await request.json().catch(() => null);
  const mode = tenantMode(env);
  const { status, failed } = await fanOutAppleNotification(body?.payload, {
    // ONCE, by `jti`, in the directory, until it is too old to verify.
    seen: async (jti) => /** @type {any} */ (await askDirectory(env, 'apple', { hash: await tokenDigest(jti) }))?.seen === true,
    spend: async (jti, untilMs) => void (await askDirectory(env, 'apple', { hash: await tokenDigest(jti), expiresAt: untilMs, spend: true })),
    audiences,
    // Every fleet in the directory that is not deleted, suspended ones
    // included: a person who withdrew consent is signed out of those too.
    fleets: async () => {
      const { tenants } = /** @type {any} */ (await askDirectory(env, 'list', {}));
      const rows = await Promise.all((Array.isArray(tenants) ? tenants : [])
        .filter((/** @type {any} */ t) => t?.status !== 'deleted')
        .map(async (/** @type {any} */ t) => /** @type {any} */ (await askDirectory(env, 'get', { slug: t.slug }))?.row));
      return rows.filter((row) => row && row.status !== 'deleted');
    },
    tell: async (/** @type {any} */ row, withdrawal) => {
      const origin = canonicalOf(row, mode, Date.now());
      const res = await objectOf(env, row).fetch(new Request(`${origin}${APPLE_WITHDRAWAL_PATH}`, {
        method: 'POST',
        headers: {
          [FLEET_HEADER]: fleetHeader({ ...row, canonicalOrigin: origin }),
          [APPLE_WITHDRAWAL_HEADER]: JSON.stringify(withdrawal),
        },
      }));
      return res.ok;
    },
    name: (/** @type {any} */ row) => row.slug,
  });
  // NAMED, so an admin of each can be told to remove the person by hand: in
  // that fleet, and only there, they are still signed in.
  // WHAT DID NOT VERIFY SPENDS THE NO-FLEET BUCKET, as the auth host's other
  // refusals do (auth-host.js): a flood of forged notifications is held to
  // it. A notification that verifies spends nothing, so Apple's own are
  // never refused for somebody else's flood from the same address.
  if (status === 401) {
    const over = await overNoFleet(request, env);
    if (over) return over;
  }
  if (failed.length) console.error(`apple: a withdrawal at Apple did not reach every fleet after ${TELL_ATTEMPTS} tries each, so the person is still signed in there: ${failed.join('; ')}`);
  return json(SAID[status], status);
}
