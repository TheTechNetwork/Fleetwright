// The auth host's answers, on `auth.<domain>` (CONTRACT-T §3.6): the one
// address every provider sends a person back to for every fleet on a
// coordinator that holds several, and the one JavaScript origin Google is
// given for all of them. It holds no fleet and keeps nothing. It reads which
// fleet a sign-in is for off the front of the state (coordinator/auth-host.js),
// and sends the person to that fleet's own callback with the code and the
// state, where the fleet's object checks the state is one it minted.
//
// TWO WORKERS SERVE IT, AND THIS IS THE ONE COPY. The coordinator answers
// `auth.<domain>` itself, under the `*.<domain>/*` route every fleet's
// address already has (worker/src/auth-host.js), so the auth host is there
// whether or not the relay is. The relay's Worker answers it instead when it
// is deployed (FLEETWRIGHT_RELAY=1): the deploy then gives it
// `auth.<domain>/*`, which is more specific than the wildcard and wins
// (worker/deploy-hosts.sh), and it serves this same module. What differs is
// only what each Worker can know: the coordinator holds the directory and
// passes a fleet only when it exists and is active, and at the canonical
// origin its row names (`known`), which is the legacy fleet's own address
// until it moves; the relay holds none, passes every well-formed name to
// `<slug>.<domain>`, and the fleet's object decides. So the relay, if it is
// ever turned on before the legacy fleet moves, sends that fleet's browser
// finishes to an address that holds none of its people's credentials, and
// would need the directory's answer first.
//
// DORMANT WITHOUT A DOMAIN. The relay is told the tenant domain
// (FLEETWRIGHT_TENANT_DOMAIN) only when the deploy routes `auth.<domain>` to
// it, and the coordinator has one only in tenant mode; without it every path
// below is not found. Nothing is sent here by a coordinator without
// FLEETWRIGHT_AUTH_HOST; ours has it (worker/wrangler.production.toml).
//
// NEVER ANYWHERE ELSE. The host a person is sent to is one of two, and
// nothing in the request picks it: the fleet's own address under the
// tenant domain, built from a slug that passed the fleet-name rules, or, for
// the legacy fleet on the coordinator, the configured legacy host
// (FLEETWRIGHT_LEGACY_HOST), which is outside the tenant domain and is the
// origin on that fleet's directory row until it moves. A row naming anything
// else is refused (coordinator/auth-host.js, fleetCallback). A state that
// names no fleet is a 400 and goes nowhere. Raw
// codes cross here in a redirect as they cross a browser already, and a
// fleet sends them through here only with PKCE (oauth.js, sentBack), so a
// code is worth nothing without the verifier the box or phone kept.
//
// PORTABLE, like the rest of src/fleet/: nothing here imports from `node:`.

import { SIGNED_IN, appleService, fleetCallback, googleClient, hostname, routeOf, tenantOrigin } from '../coordinator/auth-host.js';
import { tenantMode } from '../coordinator/tenants.js';
import { escape, html, page, reply } from './pages.js';

/** The provider callbacks this host forwards, each to the same path on the fleet's address. */
const AUTH_CALLBACKS = new Set(['/oauth/github/callback', '/oauth/cloudflare/callback']);

/** The browser sign-in page, for pages on a fleet's address (auth-host.js, authHostScript). */
const SIGN_IN_PATH = '/signin';

/** What a provider's code looks like, as far as this will pass one on (oauth.js, CODE_RE). */
const AUTH_CODE_RE = /^[A-Za-z0-9._-]{8,256}$/;

const NO_FLEET = 'This sign-in does not say which fleet it is for, so it was not passed on. Start again from the app.';

/**
 * The refusal for a code that is not one, said as that: the state may name
 * a fleet perfectly well, and telling the person it did not sent them
 * looking for the wrong fault.
 */
const BAD_CODE = 'This sign-in came back with a code that does not look like one GitHub or Cloudflare issues, so it was not passed on. Start again from the app.';

/**
 * Whether a fleet of this name is one to send a person to, and where:
 * `true` for its address under the tenant domain, a string for the one
 * canonical origin its own directory row names (the legacy fleet's, until it
 * moves), `false` for the same refusal as a state that names no fleet, or
 * the answer to give instead, such as a coordinator's "too many lookups".
 *
 * @callback KnownFleet
 * @param {string} slug  one label that passed the fleet-name rules
 * @returns {Promise<boolean|string|Response>}
 */

/** The relay's: it holds no directory, so every well-formed name is passed on and the fleet's object decides. */
const ANY_FLEET = async () => true;

/**
 * One request to the auth host, or null when the path is not one of its own
 * and the Worker answering asks its own paths instead.
 *
 * @param {Request} request @param {Record<string, string|undefined>} env
 * @param {{ known?: KnownFleet, here?: string }} [o]
 *   `known`: the coordinator's directory, which says whether the fleet a
 *   state names exists and is active; the relay has none. `here`: how the
 *   two refusals below name the Worker that gave them.
 * @returns {Promise<Response|null>}
 */
export async function answerAuthHost(request, env, { known = ANY_FLEET, here = 'this relay' } = {}) {
  const url = new URL(request.url);
  if (!AUTH_CALLBACKS.has(url.pathname) && url.pathname !== SIGN_IN_PATH) return null;
  const domain = hostname(env.FLEETWRIGHT_TENANT_DOMAIN);
  if (!domain) return reply(404, { ok: false, text: `Not a path ${here} answers.` });
  if (request.method !== 'GET') return reply(405, { ok: false, text: `Not a method ${here} answers.` });
  if (url.pathname === SIGN_IN_PATH) return signInPage(url, domain, known);

  const state = url.searchParams.get('state');
  // THE APP INSTALLED FROM GITHUB'S OWN PAGE comes back with no state,
  // because nobody here started it. Nothing to hand on, and nothing wrong.
  if (!state && url.pathname === '/oauth/github/callback' && url.searchParams.get('setup_action')) {
    return page(200, 'The Fleetwright GitHub App is installed. To connect it to your sign-in, open the app and choose Connect under GitHub.');
  }
  // A person who pressed Deny comes back with no code: they are still sent
  // to their fleet, which says nothing was connected, in its own words.
  const code = url.searchParams.get('code');
  if (code !== null && !AUTH_CODE_RE.test(code)) return page(400, BAD_CODE);
  if (!fleetCallback({ path: url.pathname, state, code, domain })) return page(400, NO_FLEET);
  // A NAME THE DIRECTORY HOLDS, where there is one: a well-formed slug of no
  // fleet, or of one suspended or deleted, is the same refusal, and the
  // person is sent nowhere. And sent to the address the row names, checked
  // again as the fleet's own address is (fleetCallback).
  const asked = await known(/** @type {{ slug: string }} */ (routeOf(state)).slug);
  if (asked instanceof Response) return asked;
  if (!asked) return page(400, NO_FLEET);
  const target = fleetCallback({
    path: url.pathname,
    state,
    code,
    domain,
    origin: typeof asked === 'string' ? asked : null,
    legacyHost: tenantMode(env)?.legacy?.host ?? null,
  });
  if (!target) return page(400, NO_FLEET);
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      'cache-control': 'no-store',
      // The address carries the code; the fleet's page is not told it.
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * The browser sign-in, for a page on a fleet's address: Google's button and
 * Apple's, on this origin, the one registered for every fleet. The ID token
 * goes to the window that opened this one, and only if that window is on
 * the fleet's address the page was asked for; postMessage with that origin
 * as the target delivers it nowhere else. The fleet then checks issuer,
 * audience and its own allowlist, as it does for a phone.
 *
 * @param {URL} url @param {string} domain @param {KnownFleet} known
 */
async function signInPage(url, domain, known) {
  const origin = tenantOrigin(url.searchParams.get('origin'), domain);
  const google = googleClient(url.searchParams.get('google'));
  const apple = appleService(url.searchParams.get('apple'));
  const refused = () => page(400, 'This window signs you in for a fleet’s own page, and it was not opened by one. Start from your fleet’s page.');
  if (!origin || (!google && !apple)) return refused();
  // And only for a fleet there is, where the Worker can tell: an ID token is
  // never posted to a window on an address that names no fleet.
  const asked = await known(new URL(origin).hostname.slice(0, -(domain.length + 1)));
  if (asked instanceof Response) return asked;
  if (!asked) return refused();
  const json = (/** @type {unknown} */ v) => JSON.stringify(v).replace(/</g, '\\u003c');
  const host = new URL(origin).host;
  return html(200, `${google ? '<script src="https://accounts.google.com/gsi/client" async></script>' : ''}
${apple ? '<script src="https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/en_US/appleid.auth.js" async></script>' : ''}
<h1>Sign in to ${escape(host)}</h1>
<p>Apple or Google signs you in here, and the sign-in goes back to the ${escape(host)} page that opened this window and nowhere else.</p>
${google ? '<div id="g"></div>' : ''}
${apple ? '<div id="appleid-signin" data-color="black" data-border="true" data-type="sign in" style="height:44px"></div>' : ''}
<p id="say" role="status"></p>
<script>
(function () {
  var ORIGIN = ${json(origin)};
  var say = document.getElementById('say');
  function back(idToken) {
    if (!window.opener) { say.textContent = 'Nothing is waiting for this sign-in. Start again from your fleet\\u2019s page.'; return; }
    window.opener.postMessage({ type: ${json(SIGNED_IN)}, idToken: idToken }, ORIGIN);
    window.close();
  }
  window.addEventListener('load', function () {
    ${google ? `if (window.google) {
      google.accounts.id.initialize({ client_id: ${json(google)}, callback: function (r) { back(r.credential); } });
      google.accounts.id.renderButton(document.getElementById('g'), { theme: 'outline', size: 'large', width: 320 });
    } else {
      say.textContent = 'Google\\u2019s sign-in script did not load. Check that accounts.google.com is reachable from this browser.';
    }` : ''}
    ${apple ? `if (window.AppleID) AppleID.auth.init({ clientId: ${json(apple)}, scope: 'email', redirectURI: location.origin + ${json(SIGN_IN_PATH)}, usePopup: true });` : ''}
  });
  document.addEventListener('AppleIDSignInOnSuccess', function (e) { back(e.detail.authorization.id_token); });
  document.addEventListener('AppleIDSignInOnFailure', function () { say.textContent = 'Apple sign-in was cancelled.'; });
})();
</script>`);
}
