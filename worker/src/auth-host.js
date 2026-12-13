// The auth host, answered by the coordinator itself (CONTRACT-T §3.6).
//
// WHY HERE. `auth.<domain>` is the one address the providers send a person
// back to for every fleet, and it used to be served only by the relay's
// Worker, on a route the deploy adds only when that Worker is deployed
// (FLEETWRIGHT_RELAY=1). With the relay off, the request fell under the
// coordinator's `*.<domain>/*` route, `auth` named no fleet, and the answer
// was "Not found.": every sign-in sent there would have stopped at that page.
// So the coordinator answers it, with the same module the relay serves
// (src/fleet/relay/auth-answer.js), and the auth host is there whichever
// Worker the route reaches.
//
// IF THE RELAY IS TURNED ON, its `auth.<domain>/*` route is more specific
// than the wildcard and takes this address over, and nothing here runs. That
// is fine and on purpose: the forwarding is the same code. The one thing only
// this side does is ask the directory, because only this side has one.
//
// WHAT, AND NOTHING ELSE:
//
//   /oauth/github/callback, /oauth/cloudflare/callback
//                    a 302 to the same path on the fleet the state names, at
//                    the canonical origin on its directory row (its address
//                    under the domain, or the legacy fleet's own address),
//                    only when the directory holds that fleet and it is
//                    active; else a 400 that names no host
//   /signin          the browser sign-in window, for a page on a fleet's own
//                    address, again only for a fleet there is
//   /relay/...      the relay's, never this Worker's: a 404 that says so
//   anything else    a 404 that says what this address is for
//
// It never reaches a fleet's object, and holds and keeps nothing. Only in
// tenant mode: with one fleet there is no domain and no auth host, and the
// request goes where it always went.

import { answerAuthHost } from '../../src/fleet/relay/auth-answer.js';
import { page } from '../../src/fleet/relay/pages.js';
import { rowFor, NOT_ASKED } from './tenants-do.js';
import { canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { mayLookUp, overNoFleet, tooManyLookups } from './limit-key.js';

/**
 * The relay's paths: `/relay/*`, the pattern its route on a fleet's hostname
 * has (worker.yml), written out rather than imported so the coordinator does
 * not bundle the relay to know where it lives.
 */
const RELAY_PATH = /^\/relay(?:\/|$)/;

const PLAIN = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };

/**
 * Is this request for the auth host? `auth` is a reserved label (tenants.js),
 * so it is never a fleet's address.
 *
 * @param {Request} request @param {{ domain: string }} mode
 */
export function isAuthHost(request, mode) {
  let host = new URL(request.url).host.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host === `auth.${mode.domain}`;
}

/**
 * One request to the auth host, in tenant mode.
 *
 * @param {Request} request @param {any} env
 * @returns {Promise<Response>}
 */
export async function answerAuth(request, env) {
  // THE DIRECTORY'S WORD on the fleet a state names, asked the way the front
  // door asks it for a fleet's own address (worker.js, resolveTenant): from
  // this isolate's copy when it has one, and spending the asker's lookups
  // when it does not, so a flood of made-up names stops here too.
  //
  // WHERE TO, from the same row: its canonical origin, which is
  // `https://<slug>.<domain>` for every fleet but the legacy one, whose
  // people hold their browser credential on the address it always had
  // (fleet.thetech.network) until it moves. Re-checked in fleetCallback.
  //
  // AFTER THE MOVE, its new address (canonicalOf), not the old one. The old
  // address does not send an OAuth path on (moving.js isLegacyPage leaves
  // `/oauth/` where it was asked), so a callback forwarded there finished on
  // the old address while it answered, away from the credential a browser
  // now holds on the new one, and on a 410 once it retired.
  const known = async (/** @type {string} */ slug) => {
    let row;
    try {
      row = await rowFor(env, slug, Date.now(), () => mayLookUp(request, env));
    } catch (e) {
      // The directory did not answer. Nobody is sent anywhere, and the
      // person is told to try again rather than shown a 500.
      console.error(`auth host: the directory did not answer for ${slug}: ${/** @type {Error} */ (e)?.message || e}`);
      return page(503, 'The list of fleets did not answer, so this sign-in was not passed on. Try again in a minute, from the app.');
    }
    if (row === NOT_ASKED) return tooManyLookups();
    if (!row || row.status !== 'active' || row.slug !== slug) return false;
    return canonicalOf(row, tenantMode(env), Date.now());
  };
  const answer = await answerAuthHost(request, env, { known, here: 'this address' });
  if (answer) return answer;

  const { pathname } = new URL(request.url);
  // SIGN IN WITH APPLE'S server-to-server notifications
  // (`/apple/notifications`) are answered on this address too, by their own
  // handler, which the front door calls before this one (worker.js,
  // apple-notify.js), so the two refusals below never answer its path as
  // nobody's.

  // NOBODY'S, LIKE AN ADDRESS THAT NAMES NO FLEET (limit-key.js, noFleet):
  // each refusal spends the same bucket, so this address is no way round it.
  const over = await overNoFleet(request, env);
  if (over) return over;
  if (RELAY_PATH.test(pathname)) {
    return new Response('The sign-in relay is not deployed on this address, so nothing under /relay is answered here.\n', { status: 404, headers: PLAIN });
  }
  return new Response('This address answers the providers’ sign-in callbacks and the browser sign-in window, and nothing else.\n', { status: 404, headers: PLAIN });
}
