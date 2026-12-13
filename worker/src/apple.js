// The auth host's Apple notification, on the coordinator's Worker
// (src/fleet/coordinator/apple-notify.js says why there is one address, and
// does the verifying and the fan-out; this file only gives it the directory).
//
// WHICH WORKER ANSWERS IT. `auth.<domain>/*` is the sign-in relay's Worker's
// once the relay deploys (worker/deploy-hosts.sh, `auth`), and until then the
// coordinator's `*.<domain>/*` answers the name. The coordinator also holds
// `auth.<domain>/apple/notifications` itself, a more specific route than
// either, and Cloudflare gives a request to the most specific pattern that
// matches. So this path reaches the coordinator whichever of the two owns the
// rest of the auth host, and the relay needs no binding to every fleet.
//
// A FLEET THAT DID NOT TAKE IT MAKES THE ANSWER 502, so Apple sends the
// notification again, and every fleet is told again. Revoking is the same
// the second time (core.js revokePerson finds nothing left to revoke), so a
// repeat costs a fleet nothing, and Apple's own retry is a queue this Worker
// does not have to keep: no row here holds a person's address waiting to be
// retried.

import { APPLE_WITHDRAWAL_HEADER, APPLE_WITHDRAWAL_PATH, fanOutAppleNotification } from '../../src/fleet/coordinator/apple-notify.js';
import { FLEET_HEADER, fleetHeader, canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { askDirectory, objectOf } from './tenants-do.js';

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** @param {unknown} v */
const split = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

const SAID = /** @type {const} */ ({
  200: { ok: true },
  401: { ok: false, text: 'that notification did not verify' },
  502: { ok: false, text: 'not every fleet took it yet' },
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
  if (failed.length) console.warn(`apple: a withdrawal did not reach every fleet, so Apple is asked to send it again: ${failed.join('; ')}`);
  return json(SAID[status], status);
}
