// The operator's control plane, on `ops.<domain>` (CONTRACT-T §4.1).
//
// WHO. Whoever runs a coordinator that holds several fleets, signed in as an
// address on FLEETWRIGHT_OPERATORS (a secret, whole addresses only). Sign-in
// is the only way in: the ID token from Apple or Google, verified against the
// deployment's issuers and audiences exactly as a fleet's sign-in is
// (identity.js), and spent by that one sign-in (tenants-do.js,
// spendOperatorToken). There is no operator token, for the reason there is no
// admin token (§3.9): a credential that names nobody is the one that cannot
// be revoked from one person.
//
// ONE SIGN-IN, THIRTY MINUTES (Eli's decision 1). `POST /ops/session` takes
// the ID token and gives a session cookie for this host alone: HttpOnly,
// Secure, SameSite=Strict, thirty minutes, kept in the directory by its hash.
// Every other route takes the cookie, and asks FLEETWRIGHT_OPERATORS again on
// every request, so an operator taken off the list is refused at their next
// click, not at the end of the half hour. `POST /ops/logout` ends it. A
// request that changes something and says it came from another page
// (`origin`) is refused, beside what SameSite already refuses.
//
// WHAT. A fleet's life, and nothing that opens one (CONTRACT-T §4.1, §6;
// Eli's decision 3):
//
//   GET  /ops/tenants                          every fleet's slug, status,
//        when it was made and last asked anything, how many machines and
//        phones it has, and its standing: a deletion scheduled and who
//        confirmed it, an admin asking for one, the GitHub organizations it
//        mints into. From the directory and only from the directory
//   GET  /                                     the operator's page
//        (src/fleet/coordinator/ops-page.js): a form and a script, never
//        framed, the same for whoever asks; everything it shows comes from
//        the routes below, which ask for the session
//   POST /ops/session                          { idToken }: sign in, and the
//        cookie; GET says who is signed in; POST /ops/logout ends it
//   GET|POST|DELETE /ops/tenants/<slug>/api/…  the fleet itself, while its
//        admins have turned operator access on, at the level they chose
//        (fleet-do.js #operatorApi, operator.js OPERATOR_ROUTES)
//   POST /ops/tenants                          { slug, firstAdmin }: make a
//        fleet. Its object sends the first admin an invitation naming the
//        fleet's own address, and tells the minter it exists (fleet-do.js
//        #opsInit). 201 with the fleet and whether the invitation went
//   POST /ops/tenants/<slug>/recovery-admin    { email }: on a fleet's own
//        request, name the person whose next sign-in makes them its admin.
//        The fleet's object records it in its own `opaudit:` rows and tells
//        its admins' phones (fleet-do.js #operator)
//   POST /ops/tenants/<slug>/suspend           { reason? }: everything the
//        fleet answers is 503 "This fleet is suspended." until lifted, and
//        nothing in it is deleted
//   POST /ops/tenants/<slug>/unsuspend
//   POST   /ops/tenants/<slug>/delete          schedule the fleet's deletion
//        seven days from now, asked or not; every admin is told each day and
//        any of them may cancel (decision 3)
//   DELETE /ops/tenants/<slug>/delete          cancel it
//
// Each is written into the fleet's own record of what the operator did to it
// (`opaudit:`), by the fleet's object, and said to its admins.
//
// WHERE. Only on `ops.<domain>`, which `ops` being a reserved label keeps
// from ever being a fleet's address (tenants.js), and only in tenant mode.
// The same paths on a fleet's address are not found (worker.js), whoever
// asks, so an operator's sign-in is worth nothing anywhere else. Unreachable
// in production until the domain's DNS exists (CONTRACT-T §9).

import { identify } from '../../src/fleet/coordinator/identity.js';
import { credentialFrom } from '../../src/fleet/coordinator/credential.js';
import { FLEET_HEADER, fleetHeader, slugRefusal, canonicalOf, tenantMode } from '../../src/fleet/coordinator/tenants.js';
import { OPERATOR_HEADER, OPERATOR_COOKIE, OPERATOR_SESSION_MS, operatorsFrom } from '../../src/fleet/coordinator/operator.js';
import { toB64Url } from '../../src/fleet/crypto.js';
import { opsPage, opsPolicy } from '../../src/fleet/coordinator/ops-page.js';
import { signInClients } from '../../src/fleet/coordinator/member-page.js';
import { NOT_FRAMED } from './pages.js';
import { askDirectory, objectOf } from './tenants-do.js';
import { tokenDigest } from '../../src/fleet/coordinator/spent-tokens.js';
import { limitKey, noFleet } from './limit-key.js';

/** The most deleted fleets one listing asks to report, so a list of many costs a bounded few subrequests. */
const SILENT_TOMBS_ASKED = 8;

/** The bucket the operator's sign-ins spend: not a fleet, and never a real fleet id, which is twenty characters. */
export const OPS_FLEET = 'ops';

/** The fleet itself, through the operator's own host, while its admins allow it. */
const INTO_FLEET = /^\/ops\/tenants\/([^/]+)(\/api\/.+)$/;

/** A fleet's routes: its name, and what is asked of it. */
const ONE_FLEET = /^\/ops\/tenants\/([^/]+)\/(recovery-admin|suspend|unsuspend|delete)$/;

/** The methods each of a fleet's routes answers. */
const METHODS = /** @type {Record<string, string[]>} */ ({
  'recovery-admin': ['POST'],
  suspend: ['POST'],
  unsuspend: ['POST'],
  delete: ['POST', 'DELETE'],
});

/** The status each of the directory's refusals to make a fleet goes back with. */
const CREATE_STATUS = /** @type {Record<string, number>} */ ({ bad_slug: 400, bad_admin: 400, taken: 409, suspended: 409, not_tenant_mode: 503 });

/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [extra] */
function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

/**
 * The cookie an operator's session is kept in: this host alone, never a
 * script's, never sent from another site's page.
 *
 * @param {string} value @param {number} maxAgeS
 */
function cookie(value, maxAgeS) {
  return `${OPERATOR_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeS}`;
}

/** The session id the request's cookie carries, or null. @param {Request} request */
function sessionId(request) {
  for (const part of String(request.headers.get('cookie') ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === OPERATOR_COOKIE) {
      const value = rest.join('=');
      return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
    }
  }
  return null;
}

/**
 * Who is asking, by their session: a live one, for an address that is still
 * on FLEETWRIGHT_OPERATORS now.
 *
 * @param {Request} request @param {any} env
 * @returns {Promise<{ ok: true, email: string, expiresAt: number } | { ok: false, response: Response }>}
 */
async function session(request, env) {
  const id = sessionId(request);
  /** @type {any} */
  const read = id ? await askDirectory(env, 'opsession', { op: 'read', hash: await tokenDigest(id) }) : null;
  const s = read?.session;
  if (!s) return { ok: false, response: json({ ok: false, error: { code: 'unauthorised' }, text: 'Sign in as an operator.' }, 401) };
  // ASKED AGAIN EVERY TIME: an address taken off the list is no operator
  // from that moment, whatever its session says.
  if (!operatorsFrom(env.FLEETWRIGHT_OPERATORS).includes(s.email)) {
    return { ok: false, response: json({ ok: false, error: { code: 'not_operator' }, text: 'That address is not an operator of this coordinator.' }, 403) };
  }
  return { ok: true, email: s.email, expiresAt: s.expiresAt };
}

/**
 * A request that changes something from a page that is not the operator's
 * own: refused. SameSite=Strict keeps the cookie off it already; this is the
 * second lock on the same door, and it is shut on a request that says
 * nothing about where it came from too: a browser names the page on every
 * request that is not a GET, so one with no Origin is not the operator's
 * page. Signing in and signing out are the exceptions: signing in carries
 * its ID token in the body and no cookie, signing out only ends a session,
 * and both are what a command line does, which names no page.
 *
 * @param {Request} request @param {{ domain: string }} mode @param {boolean} signingIn
 */
function fromElsewhere(request, mode, signingIn) {
  if (request.method === 'GET' || request.method === 'HEAD') return false;
  const origin = request.headers.get('origin');
  if (origin === null) return !signingIn;
  return origin !== `https://ops.${mode.domain}`;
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
 * @param {Request} request @param {any} env @param {string|null} [given] the ID token, from the body
 * @returns {Promise<{ ok: true, email: string } | { ok: false, response: Response }>}
 */
async function operator(request, env, given = null) {
  const idToken = given || credentialFrom(request.headers.get('authorization'), null);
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
  const url = new URL(request.url);
  const { pathname } = url;
  // THE PAGE, for anybody: it holds nothing, and asks the routes below for
  // everything it shows. Never in somebody else's frame, where a click could
  // be borrowed for an action the operator did not mean.
  if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
    const split = String(env.FLEETWRIGHT_AUTH_AUDIENCES ?? '').split(/[,\s]+/).filter(Boolean);
    const google = signInClients({ audiences: split }).google;
    const nonce = toB64Url(crypto.getRandomValues(new Uint8Array(18)));
    return new Response(request.method === 'HEAD' ? null : opsPage({ google, nonce }), {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...NOT_FRAMED, 'content-security-policy': opsPolicy(nonce, Boolean(google)) },
    });
  }
  const mode = /** @type {NonNullable<ReturnType<typeof tenantMode>>} */ (tenantMode(env));
  const one = ONE_FLEET.exec(pathname);
  const into = INTO_FLEET.exec(pathname);
  const listing = pathname === '/ops/tenants';
  const signing = pathname === '/ops/session' && ['GET', 'POST'].includes(request.method);
  const leaving = pathname === '/ops/logout' && request.method === 'POST';
  const routed = signing || leaving
    || (listing ? ['GET', 'POST'].includes(request.method)
      : into ? ['GET', 'POST', 'DELETE'].includes(request.method)
        : Boolean(one && METHODS[one[2]].includes(request.method)));
  if (!routed) return noFleet(request, env);
  if (fromElsewhere(request, mode, (signing && request.method === 'POST') || leaving)) return json({ ok: false, error: { code: 'not_here' }, text: 'Operator actions are taken from the operator’s own page.' }, 403);

  // SIGNING IN: one ID token for a half-hour session on this host.
  if (signing && request.method === 'POST') {
    /** @type {any} */
    const asked = await request.json().catch(() => ({}));
    const who = await operator(request, env, typeof asked?.idToken === 'string' ? asked.idToken : null);
    if (who.ok === false) return who.response;
    const id = toB64Url(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = Date.now() + OPERATOR_SESSION_MS;
    await askDirectory(env, 'opsession', { op: 'make', hash: await tokenDigest(id), email: who.email, expiresAt });
    return json({ ok: true, email: who.email, expiresAt }, 200, { 'set-cookie': cookie(id, OPERATOR_SESSION_MS / 1000) });
  }
  if (leaving) {
    const id = sessionId(request);
    if (id) await askDirectory(env, 'opsession', { op: 'end', hash: await tokenDigest(id) });
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  }

  const who = await session(request, env);
  if (who.ok === false) return who.response;
  if (signing) return json({ ok: true, email: who.email, expiresAt: who.expiresAt });

  if (into) {
    let slug;
    try {
      slug = decodeURIComponent(into[1]);
    } catch {
      return json({ ok: false, error: { code: 'unknown' }, text: 'That is not the name of a fleet.' }, 404);
    }
    const row = slugRefusal(slug) ? null : (await askDirectory(env, 'get', { slug }))?.row;
    if (!row || row.status === 'deleted') return json({ ok: false, error: { code: 'unknown' }, text: `There is no fleet "${slug}".` }, 404);
    // THE FLEET'S OWN OBJECT DECIDES, on its stored grant, every time
    // (fleet-do.js #operatorApi): nothing here is cached about whether
    // operator access is on.
    return toFleet(env, row, request.method, `${into[2]}${url.search}`, who.email, request.method === 'GET' ? null : await request.text());
  }

  if (listing && request.method === 'GET') {
    let { tenants } = await askDirectory(env, 'list', {});
    // A DELETED FLEET THE LIST HAS HEARD NOTHING FROM is asked once, a few
    // at a time: a tombstone whose purge ended before it reported says what
    // the minter owes on the first request that reaches it (fleet-do.js
    // #tombAnswer), and nothing else would ever reach it, since the front
    // door answers a deleted fleet's address itself.
    const silent = (Array.isArray(tenants) ? tenants : []).filter((/** @type {any} */ t) => t?.status === 'deleted' && t.minterOwed === null).slice(0, SILENT_TOMBS_ASKED);
    if (silent.length) {
      await Promise.allSettled(silent.map(async (/** @type {any} */ t) => {
        const row = /** @type {any} */ (await askDirectory(env, 'get', { slug: t.slug }))?.row;
        if (!row || row.status !== 'deleted') return;
        await objectOf(env, row).fetch(new Request(`${row.canonicalOrigin}/api/health`, { headers: { [FLEET_HEADER]: fleetHeader(row) } }));
      }));
      ({ tenants } = await askDirectory(env, 'list', {}));
    }
    return json({ ok: true, tenants: Array.isArray(tenants) ? tenants : [] });
  }
  if (listing) return create(request, env, who.email);

  // A malformed escape is no fleet's name. decodeURIComponent throws on one,
  // which answered the operator a 500 for a typo.
  let slug;
  try {
    slug = decodeURIComponent(/** @type {RegExpExecArray} */ (one)[1]);
  } catch {
    return json({ ok: false, error: { code: 'unknown' }, text: 'That is not the name of a fleet.' }, 404);
  }
  const row = slugRefusal(slug) ? null : (await askDirectory(env, 'get', { slug }))?.row;
  if (!row || row.status === 'deleted') return json({ ok: false, error: { code: 'unknown' }, text: `There is no fleet "${slug}".` }, 404);
  const action = /** @type {RegExpExecArray} */ (one)[2];
  if (action === 'recovery-admin') return toFleet(env, row, 'POST', '/ops/recovery-admin', who.email, await request.text());
  if (action === 'delete') return toFleet(env, row, request.method, '/ops/delete', who.email, null);

  // SUSPENDED IN THE OBJECT FIRST, which is what enforces it, and then in
  // the directory, which is what the list shows: a directory that cannot be
  // told costs a list that is behind, never a fleet that is not suspended.
  /** @type {any} */
  const asked = await request.json().catch(() => ({}));
  const status = action === 'suspend' ? 'suspended' : 'active';
  const reason = typeof asked?.reason === 'string' ? asked.reason.slice(0, 300) : undefined;
  const res = await toFleet(env, row, 'POST', '/ops/status', who.email, JSON.stringify({ status, ...(reason ? { reason } : {}) }));
  /** @type {any} */
  const said = await res.json().catch(() => null);
  if (!res.ok || !said?.ok) return json(said ?? { ok: false, error: { code: 'no_answer' }, text: `${slug}'s object did not answer.` }, res.ok ? 502 : res.status);
  const listed = await askDirectory(env, 'status', { slug, status });
  return json({ ...said, listed: listed?.ok === true });
}

/**
 * A NEW FLEET (CONTRACT-T §6): its row in the directory, with the first
 * admin the operator named, then its object told it exists (fleet-do.js
 * #opsInit), which invites that admin at the fleet's own address and tells
 * the minter. A slug once used is never used again, deleted or not.
 *
 * @param {Request} request @param {any} env @param {string} email the operator
 */
async function create(request, env, email) {
  /** @type {any} */
  const asked = await request.json().catch(() => ({}));
  const made = await askDirectory(env, 'create', { slug: asked?.slug, firstAdmin: asked?.firstAdmin });
  if (!made?.ok) {
    const code = String(made?.code || 'refused');
    return json({ ok: false, error: { code }, text: String(made?.text || 'The fleet was not made.') }, CREATE_STATUS[code] ?? 400);
  }
  /** @type {import('../../src/fleet/coordinator/tenants.js').TenantRow} */
  const row = made.row;
  const origin = canonicalOf(row, tenantMode(env), Date.now());
  const res = await toFleet(env, row, 'POST', '/ops/init', email, '{}');
  /** @type {any} */
  const init = await res.json().catch(() => null);
  return json({
    ok: true,
    tenant: { slug: row.slug, origin, status: row.status, createdAt: row.createdAt },
    invite: init?.invite ?? { sent: false, why: 'the fleet did not answer when it was made' },
    // Whether every step of making it is done; asking again for the same
    // name and first admin does the ones that were not (#opsInit).
    finished: init?.finished === true,
  }, made.again ? 200 : 201);
}

/**
 * One request to a fleet's own object, which alone writes its record and
 * tells its admins: the fleet header as every request to it carries, and
 * the operator's, which no request from outside can (worker.js toObject).
 *
 * THE ADDRESS IT HANDS OUT NOW, as every request the Worker passes it says
 * (worker.js resolveTenant): the stored row's would tell the legacy fleet,
 * after its move, that it had moved back.
 *
 * @param {any} env @param {import('../../src/fleet/coordinator/tenants.js').TenantRow} row
 * @param {string} method @param {string} path @param {string} email the operator @param {string|null} body
 */
function toFleet(env, row, method, path, email, body) {
  const origin = canonicalOf(row, tenantMode(env), Date.now());
  return objectOf(env, row).fetch(new Request(`${origin}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      [FLEET_HEADER]: fleetHeader({ ...row, canonicalOrigin: origin }),
      [OPERATOR_HEADER]: JSON.stringify({ email }),
    },
    body,
  }));
}
