// SIGN IN WITH APPLE'S ONE NOTIFICATION ADDRESS, for every fleet at once.
//
// Apple takes ONE server-to-server notification endpoint per App ID, and a
// coordinator that holds several fleets has one App ID for all of them. A
// person who withdraws consent at Apple, or deletes their Apple account, is
// told about once, to that one address, and has to be signed out of every
// fleet they are in, not only the one whose address was registered.
//
// So in tenant mode the address is the auth host's,
// `https://auth.<domain>/apple/notifications` (worker/src/apple.js): the
// front door checks Apple's signature there once, with the same audiences
// and the same `isWithdrawal` rule a fleet uses, and then tells each fleet
// in the directory that is not deleted to revoke that address. What it tells
// a fleet is the VERIFIED RESULT, in a header the front door deletes from
// every request that arrives from outside (worker.js toObject), never the
// notification's body: no request from outside can tell a fleet to revoke
// anybody, only one the front door made after Apple's signature held.
//
// Each fleet's own `/apple/notifications` keeps answering as it always did,
// on its own address and on the legacy one, so nothing breaks while Apple's
// setting is moved. Single mode is unchanged.

import { verifyAppleNotification, isWithdrawal, APPLE_NOTIFICATION_MAX_AGE_S } from './oidc.js';

/** The verified withdrawal, `{ email, type }`, as the front door tells a fleet. */
export const APPLE_WITHDRAWAL_HEADER = 'x-fleetwright-apple-withdrawal';

/** The path Apple posts to, on a fleet's address and on the auth host alike. */
export const APPLE_NOTIFICATIONS_PATH = '/apple/notifications';

/** How many times a fleet is asked to take a withdrawal before it is given up on (fanOutAppleNotification). */
export const TELL_ATTEMPTS = 3;

/** The internal path a fleet is told a withdrawal on. Never routed from outside. */
export const APPLE_WITHDRAWAL_PATH = '/internal/apple-withdrawal';

/**
 * Is this request the auth host's Apple notification? In tenant mode, on
 * `auth.<domain>`, the one name the coordinator answers as the auth host
 * (tenants.js authHostOf, worker/src/auth-host.js), whether or not
 * FLEETWRIGHT_AUTH_HOST is set yet.
 *
 * @param {Request} request @param {Record<string, unknown>} _env @param {{ domain: string }} mode
 */
export function isAppleAuthHost(request, _env, mode) {
  const url = new URL(request.url);
  if (url.pathname !== APPLE_NOTIFICATIONS_PATH) return false;
  let host = url.hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host === `auth.${mode.domain}`;
}

/**
 * The verified withdrawal a header carries, or null for one in no shape the
 * front door writes: Apple's user id, and the address where Apple sent one,
 * which for a withdrawal it does not (verifyAppleNotification).
 *
 * @param {string|null} raw @returns {{ sub: string|null, email: string|null, type: string }|null}
 */
export function readWithdrawal(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    const email = typeof o?.email === 'string' && o.email.includes('@') ? o.email.trim().toLowerCase() : null;
    const sub = typeof o?.sub === 'string' && o.sub ? o.sub : null;
    const type = typeof o?.type === 'string' ? o.type : '';
    return (email || sub) && type ? { sub, email, type } : null;
  } catch {
    return null;
  }
}

/**
 * THE FAN-OUT ITSELF, owing nothing to which Worker received the POST: the
 * coordinator's front door calls it today (worker/src/apple.js), and so
 * could the sign-in relay's Worker if it ever answers this path, given the
 * same two things to do with the directory. Apple's JWT is verified here,
 * once; `fleets` lists the fleets to tell and `tell` tells one, with the
 * verified `{ email, type }` and nothing of the body.
 *
 * Answers what to say to Apple: 401 for a notification that did not verify,
 * 200 for one verified and either not a withdrawal or taken by every fleet,
 * 502 when a fleet did not take it.
 *
 * NOTHING HERE COUNTS ON APPLE SENDING IT AGAIN. Apple documents retries for
 * App Store Server Notifications, and no such promise for Sign in with
 * Apple's server-to-server notifications, so a fleet is asked TELL_ATTEMPTS
 * times, here, before it is given up on. Revoking twice changes nothing, so
 * a repeat costs a fleet nothing. WHAT IS LOST when a fleet still does not
 * take it: in that fleet, and only there, the person stays signed in until
 * an admin removes them or another notification arrives; `failed` names it,
 * and the caller logs it. The 502 is for anyone reading the answer, Apple
 * included if it does retry, not a queue this relies on.
 *
 * ONCE: `seen` asks whether a notification's `jti` was acted on already,
 * and `spend` writes it down once every fleet took it. One sent again is
 * answered 200 and acts on nobody; one a fleet did not take is not spent,
 * so it is acted on if it comes again. A fleet that knows nobody by that
 * Apple id still took it, answering 200, so a notification nobody matched is
 * spent too: sent again it would match nobody again, since an id is only
 * written down when its person signs in, and a person who signs in after
 * withdrawing has consented afresh.
 *
 * @template F
 * @param {unknown} payload  the `payload` field Apple posted
 * @param {{
 *   audiences: string[],
 *   fleets: () => Promise<F[]>,
 *   tell: (fleet: F, withdrawal: { sub: string|null, email: string|null, type: string }) => Promise<boolean>,
 *   name?: (fleet: F) => string,
 *   seen?: (jti: string) => Promise<boolean>,
 *   spend?: (jti: string, untilMs: number) => Promise<void>,
 * }} o
 * @returns {Promise<{ status: 200|401|502, failed: string[], again?: boolean }>}
 */
export async function fanOutAppleNotification(payload, { audiences, fleets, tell, name = (f) => String(f), seen, spend }) {
  /** @type {{ type: string, email: string|null, sub: string|null, jti: string|null, iat: number }} */
  let note;
  try {
    note = await verifyAppleNotification(String(payload || ''), { audiences });
  } catch {
    return { status: 401, failed: [] };
  }
  // Housekeeping Apple tells us about, an email relay switched off or on, is
  // not a withdrawal and changes nobody's sign-in anywhere.
  //
  // BY APPLE'S USER ID. A withdrawal names the person by `sub` alone, with
  // no email (Apple, "Processing changes for Sign in with Apple accounts"):
  // each fleet finds who that is from the credentials Apple sign-ins bought
  // there (core.js withdrawnAtApple). An address goes along only where Apple
  // sent one.
  if (!isWithdrawal(note.type) || (!note.sub && !note.email)) return { status: 200, failed: [] };
  const withdrawal = { sub: note.sub, email: note.email, type: note.type };
  if (note.jti && seen && (await seen(note.jti))) return { status: 200, failed: [], again: true };
  const all = await fleets();
  const told = await Promise.allSettled(all.map(async (f) => {
    /** @type {unknown} */
    let last = null;
    for (let attempt = 1; attempt <= TELL_ATTEMPTS; attempt += 1) {
      try {
        if (await tell(f, withdrawal)) return;
        last = new Error(`${name(f)} did not take it`);
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }));
  const failed = told.flatMap((r, i) => (r.status === 'rejected' ? [`${name(all[i])}: ${String(/** @type {any} */ (r).reason?.message ?? r.reason)}`] : []));
  if (!failed.length && note.jti && spend) await spend(note.jti, (note.iat + APPLE_NOTIFICATION_MAX_AGE_S) * 1000);
  return { status: failed.length ? 502 : 200, failed };
}
