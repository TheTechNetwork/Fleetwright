// The auth host's Apple notification, told to every fleet
// (src/fleet/coordinator/apple-notify.js says why there is one address).
//
// A FLEET THAT DID NOT TAKE IT MAKES THE ANSWER 502, so Apple sends the
// notification again, and every fleet is told again. Revoking is the same
// the second time (core.js revokePerson finds nothing left to revoke), so a
// repeat costs a fleet nothing, and Apple's own retry is a queue this Worker
// does not have to keep: no row here holds a person's address waiting to be
// retried. A 200 is said only once every fleet in the directory that is not
// deleted has taken it.

import { verifyAppleNotification, isWithdrawal } from '../../src/fleet/coordinator/oidc.js';
import { APPLE_WITHDRAWAL_HEADER, APPLE_WITHDRAWAL_PATH } from '../../src/fleet/coordinator/apple-notify.js';
import { FLEET_HEADER, fleetHeader, canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { askDirectory, objectOf } from './tenants-do.js';

/** @param {unknown} body @param {number} [status] */
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** @param {unknown} v */
const split = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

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
  /** @type {{ type: string, email: string|null }} */
  let note;
  try {
    note = await verifyAppleNotification(String(body?.payload || ''), { audiences });
  } catch {
    return json({ ok: false, text: 'that notification did not verify' }, 401);
  }
  // Housekeeping Apple tells us about, an email relay switched off or on, is
  // not a withdrawal and changes nobody's sign-in anywhere.
  if (!isWithdrawal(note.type) || !note.email) return json({ ok: true });

  const mode = tenantMode(env);
  const { tenants } = /** @type {any} */ (await askDirectory(env, 'list', {}));
  const told = await Promise.allSettled(
    (Array.isArray(tenants) ? tenants : [])
      .filter((/** @type {any} */ t) => t?.status !== 'deleted')
      .map(async (/** @type {any} */ t) => {
        const row = /** @type {any} */ (await askDirectory(env, 'get', { slug: t.slug }))?.row;
        if (!row || row.status === 'deleted') return true;
        const origin = canonicalOf(row, mode, Date.now());
        const res = await objectOf(env, row).fetch(new Request(`${origin}${APPLE_WITHDRAWAL_PATH}`, {
          method: 'POST',
          headers: {
            [FLEET_HEADER]: fleetHeader({ ...row, canonicalOrigin: origin }),
            [APPLE_WITHDRAWAL_HEADER]: JSON.stringify({ email: note.email, type: note.type }),
          },
        }));
        if (!res.ok) throw new Error(`${row.slug} answered ${res.status}`);
        return true;
      }),
  );
  const failed = told.filter((r) => r.status === 'rejected').map((r) => String(/** @type {any} */ (r).reason?.message ?? r));
  if (failed.length) {
    console.warn(`apple: a withdrawal did not reach every fleet, so Apple is asked to send it again: ${failed.join('; ')}`);
    return json({ ok: false, text: 'not every fleet took it yet' }, 502);
  }
  return json({ ok: true });
}
