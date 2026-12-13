// The one address every fleet's sign-ins come back through (CONTRACT-T §3.6).
//
// WHY ONE. GitHub takes a short fixed list of callback URLs, Cloudflare's
// OAuth client a list of redirects, and Google a list of JavaScript origins
// with no wildcard. A coordinator that holds a fleet per address cannot put
// every fleet's address on those lists, so each provider is given one,
// `auth.<domain>` (FLEETWRIGHT_AUTH_HOST), and whichever Worker answers it
// hands what comes back to the fleet that asked: the coordinator itself
// (worker/src/auth-host.js), or the relay's when that is deployed, both
// with src/fleet/relay/auth-answer.js. It holds no fleet: the fleet's object
// still checks the state it minted, so a forged route lands on an object
// that never minted that state and finishes nothing.
//
// ONLY WHERE SET. FLEETWRIGHT_AUTH_HOST unset, or a deployment with one
// fleet, and every flow uses the fleet's own callbacks exactly as before.
// Ours sets it (worker/wrangler.production.toml), after the owner listed the
// address with every provider (docs/tenancy.md, steps 10 and 11).
//
// THE ROUTE IS IN THE STATE, because a provider hands back nothing else of
// ours. One grammar, read in two places (the auth Worker, to know where to
// send the person; the fleet, to know the state was its own):
//
//   <slug>.<nonce>      a state a fleet minted for a box's sign-in
//   d.<slug>.<nonce>    a phone's own sign-in (it makes the state)
//   s.<slug>.<nonce>    the browser's signing page's own sign-in
//
// The marker comes first so a phone or a page that knows only `d.` and `s.`
// still tells its own sign-ins from a box's by the prefix it always had. No
// slug is one character, so the marker is never read as a fleet.

import { slugRefusal, tenantMode } from './tenants.js';

/** What a hostname's label may be: letters, digits and inner hyphens, 63 at most. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A hostname of two labels or more, lower-cased and without a trailing dot,
 * or null. Split rather than matched whole, so no pattern here can backtrack
 * on a long input. The dot goes because it is the same name to DNS, and
 * tenantMode reads the tenant domain the same way: a domain configured as
 * `fltwrt.com.` is one name to both.
 *
 * @param {unknown} value  a hostname, or an https origin naming one
 * @returns {string|null}
 */
export function hostname(value) {
  let host = String(value ?? '').trim().toLowerCase();
  if (host.startsWith('https://')) host = host.slice('https://'.length);
  host = host.replace(/\.+$/, '');
  if (!host || host.length > 253) return null;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every((l) => LABEL.test(l)) ? host : null;
}

/**
 * Where a fleet's sign-ins go through, or null when they use its own
 * address.
 *
 * Only for a fleet with a slug, which only a deployment holding several
 * fleets gives one: single mode has no route and keeps its own callbacks.
 *
 * AND ONLY `auth.<domain>`, the one name the coordinator answers as the auth
 * host (worker/src/auth-host.js) and the deploy routes. Any other name would
 * send every sign-in to an address nothing answers, so it is no route at all,
 * and tenantMode says why (`authRefusal`).
 *
 * @typedef {{ origin: string, slug: string }} AuthRoute
 * @param {{ authHost: unknown, domain: unknown, slug: string|null|undefined }} args
 * @returns {AuthRoute|null}
 */
export function authRoute({ authHost, domain, slug }) {
  const host = hostname(authHost);
  const zone = hostname(domain);
  if (!host || !zone || host !== `auth.${zone}` || typeof slug !== 'string' || slugRefusal(slug)) return null;
  return { origin: `https://${host}`, slug };
}

/**
 * A state as it travels, with the route in front of it. Anchored, bounded
 * and with one shape per part, so nothing in it can name a host but a slug.
 */
const ROUTED = /^(?:([ds])\.)?([a-z0-9-]{3,30})\.([A-Za-z0-9_-]{16,128})$/;

/**
 * Which fleet a state is for, or null when it does not name one.
 *
 * @param {unknown} state
 * @returns {{ slug: string, marker: 'd'|'s'|null, nonce: string }|null}
 */
export function routeOf(state) {
  const raw = typeof state === 'string' ? state : '';
  const m = ROUTED.exec(raw);
  if (!m || slugRefusal(m[2])) return null;
  // A phone's and the signing page's own randomness is 24 bytes and more,
  // as it always had to be (oauth.js, DEVICE_STATE_RE).
  if (m[1] && m[3].length < 22) return null;
  return { slug: m[2], marker: /** @type {'d'|'s'|null} */ (m[1] || null), nonce: m[3] };
}

/**
 * Where a person who signed in on the auth host goes next: the fleet whose
 * route the state carries, on the same callback path, at its own address
 * under the tenant domain or at `origin`, the one canonical origin the
 * fleet's own directory row names. Null for anything that does not name a
 * fleet, so the auth host forwards nobody anywhere else.
 *
 * WHY THE ROW'S ORIGIN. The legacy fleet's people hold their browser
 * credential on the address it always had (fleet.thetech.network), and the
 * page that finishes a box's sign-in reads it there (oauth.js,
 * finishingPage). Sent to `bbb.<domain>` instead, that page found nothing
 * and fell back to the app, which on a desktop is nowhere. The row says
 * which address is the fleet's. Nothing rewrites the legacy row's origin
 * yet: it names the legacy host until the round that moves that fleet to
 * `bbb.<domain>` changes it, and then this follows without a change here.
 *
 * Built from the slug and the domain, or from the row, never from the
 * request. The slug is one label of [a-z0-9-] that passed the fleet-name
 * rules. A row's origin is accepted only when it is exactly one of the two
 * a fleet can have: `https://<slug>.<domain>`, or `https://<legacyHost>`,
 * the configured legacy host. Anything else a row might hold is the same
 * refusal, so a bad row is never an open redirect. And the host is checked
 * again once the URL is built.
 *
 * @param {{ path: string, state: unknown, code?: string|null, domain: string, origin?: string|null, legacyHost?: string|null }} args
 *   `origin`: the canonical origin on the directory row of the fleet the
 *   state names, which only the caller holding that row can pass.
 *   `legacyHost`: the configured legacy host (tenants.js, tenantMode), the
 *   one address outside the tenant domain a row may name
 * @returns {string|null}
 */
export function fleetCallback({ path, state, code = null, domain, origin = null, legacyHost = null }) {
  const route = routeOf(state);
  const zone = hostname(domain);
  if (!route || !zone) return null;
  const own = `${route.slug}.${zone}`;
  const legacy = hostname(legacyHost);
  const host = origin === null ? own : hostname(origin);
  if (!host || (origin !== null && origin !== `https://${host}`)) return null;
  if (host !== own && host !== legacy) return null;
  const target = new URL(`https://${host}${path}`);
  if (target.hostname !== host || target.origin !== `https://${host}`) return null;
  if (code) target.searchParams.set('code', code);
  target.searchParams.set('state', /** @type {string} */ (state));
  return target.toString();
}

/**
 * A fleet's address under the tenant domain, `https://<slug>.<domain>`, or
 * null for any other string. The browser sign-in page on the auth host hands
 * an ID token only to a window on one of these.
 *
 * @param {unknown} origin @param {string} domain
 * @returns {string|null}
 */
export function tenantOrigin(origin, domain) {
  const zone = hostname(domain);
  const raw = String(origin ?? '');
  if (!zone || !raw.startsWith('https://') || !raw.endsWith(`.${zone}`)) return null;
  const label = raw.slice('https://'.length, -(zone.length + 1));
  return slugRefusal(label) ? null : `https://${label}.${zone}`;
}

/** What a Google web client id and an Apple Services ID look like, as far as a page will pass one on. */
const GOOGLE_CLIENT = /^[0-9]{1,30}-[a-z0-9]{1,64}\.apps\.googleusercontent\.com$/;
const APPLE_SERVICE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/;

/** @param {unknown} v */
export const googleClient = (v) => (typeof v === 'string' && GOOGLE_CLIENT.test(v) ? v : null);
/** @param {unknown} v */
export const appleService = (v) => (typeof v === 'string' && APPLE_SERVICE.test(v) ? v : null);

/** The message the auth host's sign-in window sends the page that opened it. */
export const SIGNED_IN = 'fleetwright-signin';

/**
 * The browser half for a page whose own address is not a registered
 * JavaScript origin: its sign-in button opens the auth host's sign-in page
 * in a window, and takes an ID token back only from that window, from the
 * auth host's origin. The page then posts it to its own fleet as it always
 * did, and the fleet checks issuer, audience and its own allowlist.
 *
 * A string of script for a page that defines `finish(idToken)` and
 * `failed(text)`, with a `<button id="signin-auth">`. No backtick and no
 * dollar-brace in it: the pages that include it are template literals.
 *
 * @param {{ auth: string, google?: string|null, apple?: string|null }} signIn
 */
export function authHostScript({ auth, google = null, apple = null }) {
  const json = (/** @type {unknown} */ v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `
(function () {
  var AUTH = ${json(auth)};
  var query = 'origin=' + encodeURIComponent(location.origin)
    + ${json(google ? `&google=${encodeURIComponent(google)}` : '')}
    + ${json(apple ? `&apple=${encodeURIComponent(apple)}` : '')};
  var win = null;
  document.getElementById('signin-auth').addEventListener('click', function () {
    win = window.open(AUTH + '/signin?' + query, 'fleetwright-signin', 'popup,width=480,height=640');
    if (!win) failed('The browser did not open the sign-in window. Allow pop-ups for this page and try again.');
  });
  window.addEventListener('message', function (e) {
    if (e.origin !== AUTH || !win || e.source !== win) return;
    var m = e.data || {};
    if (m.type !== ${json(SIGNED_IN)} || typeof m.idToken !== 'string') return;
    win = null;
    finish(m.idToken);
  });
})();
`;
}

/**
 * The auth host a page on `host` signs people in through, or null for the
 * page's own address.
 *
 * Only a fleet's address under the tenant domain: those are the ones no
 * provider can list one by one. The legacy host is a registered JavaScript
 * origin already and keeps signing in on its own page until it retires, and
 * a deployment with one fleet has no domain at all.
 *
 * @param {Record<string, unknown>} env @param {string} host the request's host
 * @returns {string|null}
 */
export function pageAuthHost(env, host) {
  const mode = tenantMode(env);
  return mode?.authHost && tenantOrigin(`https://${String(host).toLowerCase()}`, mode.domain) ? `https://${mode.authHost}` : null;
}
