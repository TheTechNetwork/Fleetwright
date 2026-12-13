// The operator's control plane, on `ops.<domain>` (CONTRACT-T §4.1).
//
// WHO. Whoever runs a coordinator that holds several fleets, signed in as an
// address on FLEETWRIGHT_OPERATORS (a secret, whole addresses only). Sign-in
// is the only way in: the ID token from Apple or Google is presented on each
// request, verified against the deployment's issuers and audiences exactly
// as a fleet's sign-in is (identity.js), and nothing is issued for it. There
// is no operator token, for the reason there is no admin token (§3.9): a
// credential that names nobody is the one that cannot be revoked from one
// person. Each ID token is good for one request and is spent by it, so every
// request needs a fresh sign-in (tenants-do.js, spendOperatorToken).
//
// WHAT. Two things, and nothing that opens a fleet:
//
//   GET  /ops/tenants                          every fleet's slug, status,
//        when it was made and last asked anything, and how many machines and
//        phones it has, from the directory and only from the directory
//   POST /ops/tenants/<slug>/recovery-admin    { email }: on a fleet's own
//        request, name the person whose next sign-in makes them its admin.
//        The fleet's object records it in its own `opaudit:` rows and tells
//        its admins' phones (fleet-do.js #operator)
//
// WHERE. Only on `ops.<domain>`, which `ops` being a reserved label keeps
// from ever being a fleet's address (tenants.js), and only in tenant mode.
// The same paths on a fleet's address are not found (worker.js), whoever
// asks, so an operator's sign-in is worth nothing anywhere else. Unreachable
// in production until the domain's DNS exists (CONTRACT-T §9).

import { identify } from '../../src/fleet/coordinator/identity.js';
import { credentialFrom } from '../../src/fleet/coordinator/credential.js';
import { FLEET_HEADER, fleetHeader, slugRefusal, canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { OPERATOR_HEADER, operatorsFrom } from '../../src/fleet/coordinator/operator.js';
import { askDirectory, objectOf } from './tenants-do.js';
import { tokenDigest } from '../../src/fleet/coordinator/spent-tokens.js';
import { limitKey, noFleet } from './limit-key.js';

/** The bucket the operator's sign-ins spend: not a fleet, and never a real fleet id, which is twenty characters. */
export const OPS_FLEET = 'ops';

const RECOVERY = /^\/ops\/tenants\/([^/]+)\/recovery-admin$/;

/** @param {unknown} body @param {number} [status] */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * Is this request for the operator's host?
 *
 * @param {Request} request @param {{ domain: string }} mode
 */
export function isOpsHost(request, mode) {
  let host = new URL(request.url).host.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  return host === `ops.${mode.domain}`;
}

/**
 * Who is asking, if it is an operator.
 *
 * @param {Request} request @param {any} env
 * @returns {Promise<{ ok: true, email: string } | { ok: false, response: Response }>}
 */
async function operator(request, env) {
  const idToken = credentialFrom(request.headers.get('authorization'), null);
  if (!idToken) return { ok: false, response: json({ ok: false, error: { code: 'unauthorised' }, text: 'Sign in as an operator.' }, 401) };
  // Ten a minute from one address, like a fleet's sign-in: each one is a
  // key-set fetch and a signature verification for whoever asks.
  if (env.SIGNIN_RATE_LIMIT) {
    const address = request.headers.get('cf-connecting-ip') || 'unknown';
    if (!(await env.SIGNIN_RATE_LIMIT.limit({ key: limitKey(OPS_FLEET, 'signin', address) })).success) {
      return { ok: false, response: json({ ok: false, error: { code: 'rate_limited' }, text: 'Too many sign-in attempts. Try again in a minute.' }, 429) };
    }
  }
  const split = (/** @type {unknown} */ v) => String(v ?? '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const who = await identify(idToken, {
    issuers: split(env.FLEETWRIGHT_AUTH_ISSUERS),
    audiences: split(env.FLEETWRIGHT_AUTH_AUDIENCES),
    allow: operatorsFrom(env.FLEETWRIGHT_OPERATORS),
    // Nobody is invited to be an operator.
    invites: { has: () => false },
    // ONE REQUEST A SIGN-IN. Nothing is issued here, so the token is
    // presented every time, and a token that could be presented again was
    // the operator for the rest of its life to whoever saw it once
    // (tenants-do.js, spendOperatorToken). Spent last, once it has passed
    // every other check, as a fleet's sign-in spends its own.
    spent: {
      spend: async (token, expiresAt) =>
        (await askDirectory(env, 'spend', { hash: await tokenDigest(token), expiresAt }))?.first === true,
    },
  });
  if (who.ok === false) {
    // NOT ON THE LIST is a 403 that says only that: whose list it is, and
    // who is on it, are not the business of somebody who is not.
    const forbidden = who.code === 'not_allowed' || who.code === 'private_relay';
    return {
      ok: false,
      response: json(
        { ok: false, error: { code: forbidden ? 'not_operator' : who.code }, text: forbidden ? 'That address is not an operator of this coordinator.' : who.text },
        forbidden ? 403 : who.status,
      ),
    };
  }
  return { ok: true, email: who.email.toLowerCase() };
}

/**
 * The operator's routes. Everything else on this host is not found, in the
 * same bytes as an address that names no fleet (limit-key.js noFleet), so
 * this host says nothing to a stranger that `auth.` or `www.` does not.
 *
 * @param {Request} request @param {any} env
 * @returns {Promise<Response>}
 */
export async function answerOps(request, env) {
  const { pathname } = new URL(request.url);
  const recovery = RECOVERY.exec(pathname);
  const listing = pathname === '/ops/tenants';
  if ((!listing || request.method !== 'GET') && (!recovery || request.method !== 'POST')) return noFleet(request, env);

  const who = await operator(request, env);
  if (who.ok === false) return who.response;

  if (listing) {
    const { tenants } = await askDirectory(env, 'list', {});
    return json({ ok: true, tenants: Array.isArray(tenants) ? tenants : [] });
  }

  // A malformed escape is no fleet's name. decodeURIComponent throws on one,
  // which answered the operator a 500 for a typo.
  let slug;
  try {
    slug = decodeURIComponent(/** @type {RegExpExecArray} */ (recovery)[1]);
  } catch {
    return json({ ok: false, error: { code: 'unknown' }, text: 'That is not the name of a fleet.' }, 404);
  }
  const row = slugRefusal(slug) ? null : (await askDirectory(env, 'get', { slug }))?.row;
  if (!row || row.status === 'deleted') return json({ ok: false, error: { code: 'unknown' }, text: `There is no fleet "${slug}".` }, 404);
  const body = await request.text();
  // To the fleet's own object, which alone writes its record and tells its
  // admins: the fleet header as every request to it carries, and the
  // operator's, which no request from outside can (worker.js toObject).
  // THE ADDRESS IT HANDS OUT NOW, as every request the Worker passes it says
  // (worker.js resolveTenant): the stored row's would tell the legacy fleet,
  // after its move, that it had moved back.
  const origin = canonicalOf(row, tenantMode(env), Date.now());
  return objectOf(env, row).fetch(new Request(`${origin}/ops/recovery-admin`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [FLEET_HEADER]: fleetHeader({ ...row, canonicalOrigin: origin }),
      [OPERATOR_HEADER]: JSON.stringify({ email: who.email }),
    },
    body,
  }));
}
