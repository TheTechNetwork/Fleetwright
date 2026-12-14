// The central auth host, dormant until FLEETWRIGHT_AUTH_HOST is set
// (CONTRACT-T §3.6, §15.9).
//
// A coordinator that holds a fleet per address cannot put every fleet's
// address on GitHub's, Cloudflare's and Google's lists, so with the setting
// every sign-in comes back through one address, `auth.<domain>`, answered by
// the coordinator itself or, when it is deployed, by the relay's Worker, with
// the same module: it reads the fleet off the front of the state and sends
// the person to that fleet's own callback. Without the setting nothing
// changes, and the first test here says so in numbers.
//
// Driven through the coordinator's own front door (worker/src/worker.js),
// with a directory and a real object per fleet, people signed in with ID
// tokens from a stub issuer on loopback, and a box answering `connect` and
// `exchange` as a sidecar would; and at the auth host through both Workers
// that serve it, the relay's (worker/src/relay.js) and the coordinator's.
// Nothing leaves the process but the issuer's loopback fetch.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/worker.js';
import relayWorker from '../worker/src/relay.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { Tenants } from '../worker/src/tenants-do.js';
import { authorizeUrl, cloudflareAuthorizeUrl } from '../src/fleet/coordinator/oauth.js';
import { fleetCallback } from '../src/fleet/coordinator/auth-host.js';
import { tenantMode } from '../src/fleet/coordinator/tenants.js';
import { answerAuthHost } from '../src/fleet/relay/auth-answer.js';
import { admit } from './helpers/enrolled-hosts.js';
import { startIssuer } from './helpers/stub-issuer.js';

const AUDIENCE = '1234-authhost.apps.googleusercontent.com';
const DOMAIN = 'fltwrt.test';
const AUTH = `auth.${DOMAIN}`;
const LEGACY = 'fleet.legacy.test';
/** What a host's S256 challenge looks like: 43 base64url characters. */
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const NONCE = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

/** The parts of DurableObjectState these objects use. */
function state() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  return {
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
      delete: async (/** @type {string} */ k) => rows.delete(k),
      list: async (/** @type {{ prefix?: string }} */ { prefix = '' } = {}) => new Map([...rows].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
    waitUntil: () => {},
  };
}

const settle = () => new Promise((r) => setImmediate(r));

/**
 * A coordinator holding three fleets: the legacy `bbb` at its old address,
 * and `alpha` and `bravo` made by the directory, both with Pat as their
 * first admin, so the same person holds a credential on each. Alpha has a box
 * Pat enrolled, which answers `connect` with a challenge per provider (or
 * none, `challenge: false`) and records what it is asked to exchange.
 *
 * @param {{ authHost?: string|null, challenge?: boolean }} [o]
 */
async function deployment({ authHost = AUTH, challenge = true } = {}) {
  /** @type {Map<string, Fleet>} */
  const objects = new Map();
  /** @type {any} */
  const env = {
    FLEETWRIGHT_AUTH_ISSUERS: issuer.url,
    FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE,
    FLEETWRIGHT_TENANT_DOMAIN: DOMAIN,
    FLEETWRIGHT_LEGACY_HOST: LEGACY,
    FLEETWRIGHT_LEGACY_TENANT: 'bbb',
    FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
    FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST',
    FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'shh',
    FLEETWRIGHT_CLOUDFLARE_CLIENT_ID: 'cf-id',
    FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET: 'cf-shh',
    FLEETWRIGHT_CLOUDFLARE_SCOPES: 'account-settings.read offline_access',
    ...(authHost ? { FLEETWRIGHT_AUTH_HOST: authHost } : {}),
  };
  const directory = new Tenants(/** @type {any} */ (state()), env);
  await settle();
  env.TENANTS = {
    idFromName: (/** @type {string} */ n) => n,
    get: () => ({ fetch: (/** @type {string} */ url, /** @type {RequestInit} */ init) => directory.fetch(new Request(url, init)) }),
  };
  env.FLEET = {
    idFromName: (/** @type {string} */ n) => n,
    get: (/** @type {string} */ name) => ({
      fetch: async (/** @type {Request} */ req) => {
        if (!objects.has(name)) {
          objects.set(name, new Fleet(/** @type {any} */ (state()), env));
          await settle();
        }
        return /** @type {Fleet} */ (objects.get(name)).fetch(req);
      },
    }),
  };
  const alpha = /** @type {any} */ (await directory.create('alpha', 'pat@x.test')).row;
  await directory.create('bravo', 'pat@x.test');

  /** @param {string} host @param {string} path @param {{ method?: string, body?: unknown, token?: string }} [o] */
  const call = (host, path, { method = 'GET', body, token } = {}) =>
    worker.fetch(new Request(`https://${host}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  /** @param {string} host @param {string} path @param {{ method?: string, body?: unknown, token?: string }} [o] */
  const ask = async (host, path, o) => {
    const res = await call(host, path, o);
    return { status: res.status, body: /** @type {any} */ (await res.json().catch(() => null)) };
  };
  /** @param {string} host */
  const signIn = async (host) => {
    const r = await ask(host, '/api/session', { method: 'POST', body: { idToken: await issuer.token('pat@x.test', AUDIENCE) } });
    assert.equal(r.status, 200, `${host}: ${JSON.stringify(r.body)}`);
    return /** @type {string} */ (r.body.token);
  };

  const pat = { alpha: await signIn(`alpha.${DOMAIN}`), bravo: await signIn(`bravo.${DOMAIN}`) };
  /** @type {any[]} */
  const exchanged = [];
  const core = /** @type {Fleet} */ (objects.get(alpha.doName)).core;
  await admit(core, 'pat-box', {
    enrolledBy: 'pat@x.test',
    send: (/** @type {any} */ msg) => {
      if (msg?.kind !== 'intent') return;
      if (msg.verb === 'exchange') exchanged.push(msg.params);
      const reply = msg.verb === 'connect'
        ? { connections: { catalogue: ['github', 'cloudflare'].map((provider) => ({ provider, url: `https://${provider}.example/paste`, ...(challenge ? { codeChallenge: CHALLENGE } : {}) })), connected: [] } }
        : { text: 'Connected.' };
      queueMicrotask(() => core.onHostMessage('pat-box', { kind: 'reply', id: msg.id, ok: true, ...reply }));
    },
  });
  core.registry.recordHealth('pat-box', { hostId: 'pat-box', hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, sessions: [] });

  /** Pat's Connect on alpha's box: each provider's catalogue entry. */
  const connect = async () => {
    const r = await ask(`alpha.${DOMAIN}`, '/api/intent', { method: 'POST', token: pat.alpha, body: { verb: 'connect', params: {}, host: 'pat-box', oauthFinish: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const entry = (/** @type {string} */ p) => r.body.connections.catalogue.find((/** @type {any} */ c) => c.provider === p);
    return { github: entry('github'), cloudflare: entry('cloudflare') };
  };
  return { env, call, ask, pat, exchanged, connect, directory, objects };
}

/** What a callback page hands back to be finished: the `finish` object its script carries. @param {Response} res */
async function handedBack(res) {
  const m = /var finish = (\{[^\n]*\});/.exec(await res.text());
  return m ? JSON.parse(m[1]) : null;
}

/** The relay's Worker at the auth host, as a browser reaches it. @param {string} pathAndQuery @param {Record<string, string>} [env] */
const atAuth = (pathAndQuery, env = { FLEETWRIGHT_TENANT_DOMAIN: DOMAIN }, method = 'GET') =>
  relayWorker.fetch(new Request(`https://${AUTH}${pathAndQuery}`, { method }), /** @type {any} */ (env));

test('with FLEETWRIGHT_AUTH_HOST unset, every sign-in comes back to the fleet’s own address, as before', async () => {
  const d = await deployment({ authHost: null });
  const offer = await d.connect();
  for (const p of /** @type {const} */ (['github', 'cloudflare'])) {
    const u = new URL(offer[p].url);
    assert.equal(u.searchParams.get('redirect_uri'), `https://alpha.${DOMAIN}/oauth/${p}/callback`, p);
    assert.match(String(u.searchParams.get('state')), /^[0-9a-f-]{36}$/, `${p}: the state carries a route nobody asked for`);
  }
  const device = await d.ask(`alpha.${DOMAIN}`, '/api/github/device', { token: d.pat.alpha });
  assert.equal(device.body.redirectUri, `https://alpha.${DOMAIN}/oauth/github/callback`);
  assert.equal(device.body.statePrefix, 'd.');
  // A fleet without the setting has no business with a routed state: it is
  // read as it always was, which is a state this fleet never minted.
  const page = await d.call(`alpha.${DOMAIN}`, `/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`);
  assert.equal(await handedBack(page), null);
  // But a phone's sign-in that set off through the auth host a moment
  // before the setting was taken away is still the phone's: it goes back to
  // the app whole, which checks it against the state it made. Read as a
  // box's, it was told its link had expired.
  const phone = 'd.alpha.0123456789abcdefghijklmnop';
  for (const p of ['github', 'cloudflare']) {
    const back = await d.call(`alpha.${DOMAIN}`, `/oauth/${p}/callback?code=c0de1234&state=${phone}`);
    const said = await back.text();
    assert.ok(said.includes(`fleetwright://${p}?code=c0de1234&amp;state=${phone}`) || said.includes(`fleetwright://${p}?code=c0de1234&state=${phone}`), `${p}: ${said.slice(0, 300)}`);
    assert.doesNotMatch(said, /expired/i, p);
  }
  // And its people sign in on its own page, with Google's own script.
  const me = await (await d.call(`alpha.${DOMAIN}`, '/me')).text();
  assert.match(me, /accounts\.google\.com\/gsi\/client/);
  assert.doesNotMatch(me, /signin-auth/);
});

test('with the setting, every redirect is the auth host’s, and every state names the fleet it is for', async () => {
  const d = await deployment();
  const offer = await d.connect();
  for (const p of /** @type {const} */ (['github', 'cloudflare'])) {
    const u = new URL(offer[p].url);
    assert.equal(u.searchParams.get('redirect_uri'), `https://${AUTH}/oauth/${p}/callback`, p);
    assert.match(String(u.searchParams.get('state')), /^alpha\.[0-9a-f-]{36}$/, p);
    assert.equal(u.searchParams.get('code_challenge'), CHALLENGE, p);
  }
  // A phone's own sign-ins too, and its state still starts `d.`, which is how
  // both apps tell their own sign-ins from a box's.
  for (const p of ['github', 'cloudflare']) {
    const device = await d.ask(`alpha.${DOMAIN}`, `/api/${p}/device`, { token: d.pat.alpha });
    assert.equal(device.body.redirectUri, `https://${AUTH}/oauth/${p}/callback`, p);
    assert.equal(device.body.statePrefix, 'd.alpha.', p);
  }
  // The same function the offer is built with, for a caller with a route.
  const via = { origin: `https://${AUTH}`, slug: 'alpha' };
  const gh = new URL(String(authorizeUrl({ clientId: 'id', origin: `https://alpha.${DOMAIN}`, state: NONCE, codeChallenge: CHALLENGE, via })));
  assert.equal(gh.searchParams.get('redirect_uri'), `https://${AUTH}/oauth/github/callback`);
});

test('a sign-in without PKCE is refused on a fleet that signs in through the auth host', async () => {
  const via = { origin: `https://${AUTH}`, slug: 'alpha' };
  assert.equal(authorizeUrl({ clientId: 'id', origin: `https://alpha.${DOMAIN}`, state: NONCE, via }), null);
  assert.equal(cloudflareAuthorizeUrl({ clientId: 'id', origin: `https://alpha.${DOMAIN}`, state: NONCE, scopes: 'a.read', via }), null);
  // Through the front door: a box that offers no challenge keeps its paste
  // route, where the fleet's own address would have exchanged the code itself.
  const offer = await (await deployment({ challenge: false })).connect();
  for (const p of /** @type {const} */ (['github', 'cloudflare'])) {
    assert.equal(offer[p].url, `https://${p}.example/paste`, `${p}: offered a sign-in without PKCE`);
    assert.notEqual(offer[p].flow, 'app');
  }
  const own = await (await deployment({ authHost: null, challenge: false })).connect();
  assert.equal(own.github.flow, 'app', 'the control: without the auth host the same box is offered the sign-in');
});

test('isolation 8: a state minted in one fleet, sent back naming another, is unknown there', async () => {
  const d = await deployment();
  const state = String(new URL((await d.connect()).github.url).searchParams.get('state'));
  const nonce = state.slice('alpha.'.length);

  // Pat's state, with the route rewritten to bravo, where Pat is signed in too.
  const forged = await atAuth(`/oauth/github/callback?code=FORGEDCODE1&state=bravo.${nonce}`);
  assert.equal(forged.status, 302);
  const there = new URL(String(forged.headers.get('location')));
  assert.equal(there.host, `bravo.${DOMAIN}`);
  const finishAtBravo = await handedBack(await d.call(there.host, there.pathname + there.search));
  assert.ok(finishAtBravo, 'bravo did not hand the code back to be finished');
  const atBravo = await d.ask(`bravo.${DOMAIN}`, '/api/oauth/finish', { method: 'POST', token: d.pat.bravo, body: finishAtBravo });
  assert.equal(atBravo.status, 400);
  assert.equal(atBravo.body.error?.code, 'expired', atBravo.body.text);
  // Nor does alpha's own route take it at bravo's address.
  assert.equal(await handedBack(await d.call(`bravo.${DOMAIN}`, `/oauth/github/callback?code=FORGEDCODE1&state=${state}`)), null);
  assert.deepEqual(d.exchanged, [], 'a code was handed to a box from another fleet’s callback');

  // The control: the same state, unforged, finishes at alpha, and the box
  // exchanges with the redirect the provider was given.
  const back = await atAuth(`/oauth/github/callback?code=RIGHTCODE1&state=${state}`);
  const here = new URL(String(back.headers.get('location')));
  assert.equal(here.host, `alpha.${DOMAIN}`);
  const finish = await handedBack(await d.call(here.host, here.pathname + here.search));
  assert.deepEqual(finish, { provider: 'github', state: nonce, code: 'RIGHTCODE1' });
  const done = await d.ask(`alpha.${DOMAIN}`, '/api/oauth/finish', { method: 'POST', token: d.pat.alpha, body: finish });
  assert.equal(done.status, 200, done.body.text);
  assert.deepEqual(d.exchanged.map((x) => [x.provider, x.code, x.origin]), [['github', 'RIGHTCODE1', `https://${AUTH}`]]);
});

test('the auth host sends a code only to a fleet under the tenant domain, and nowhere else', async () => {
  const nonce = 'abcdefghijklmnopqrstuv0123456789';
  for (const [state, to] of [
    [`alpha.${NONCE}`, `alpha.${DOMAIN}`],
    [`d.alpha.${nonce}`, `alpha.${DOMAIN}`],
    [`s.bbb.${nonce}`, `bbb.${DOMAIN}`],
    [`a-b-1.${nonce}`, `a-b-1.${DOMAIN}`],
  ]) {
    const res = await atAuth(`/oauth/cloudflare/callback?code=c0de.1234&state=${encodeURIComponent(state)}`);
    assert.equal(res.status, 302, state);
    const to2 = new URL(String(res.headers.get('location')));
    assert.equal(to2.origin, `https://${to}`, state);
    assert.equal(to2.pathname, '/oauth/cloudflare/callback');
    assert.deepEqual([...to2.searchParams], [['code', 'c0de.1234'], ['state', state]], state);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  }
  // Every one of these is a 400 that names no host.
  const hostile = [
    '', '.', 'alpha', `.${NONCE}`, `evil.com.${NONCE}`, 'evil.com.x', 'a.b', `a.b.${NONCE}`, `abc.def.${NONCE}`,
    `../${NONCE}`, `..%2f.${NONCE}`, `%2e%2e.${NONCE}`, `evil%2ecom.${NONCE}`, `evil%252ecom.${NONCE}`,
    `ALPHA.${NONCE}`, `Alpha.${NONCE}`, `${'a'.repeat(31)}.${NONCE}`, `alpha.${'n'.repeat(129)}`, `alpha.short`,
    `auth.${NONCE}`, `ops.${NONCE}`, `www.${NONCE}`, `xn--80ak6aa92e.${NONCE}`, `a--b.${NONCE}`, `-ab.${NONCE}`, `ab-.${NONCE}`, `1ab.${NONCE}`,
    `alpha@evil.com.${NONCE}`, `alpha:443.${NONCE}`, `alpha%00.${NONCE}`, `alpha。${NONCE}`, `alpha%EF%BC%8E${NONCE}`,
    `alpha.${NONCE}/../x`, `alpha.${NONCE}#@evil.com`, `https://evil.com/.${NONCE}`, `//evil.com.${NONCE}`,
    `d.evil.com.${nonce}`, `d.alpha.short`, `x.alpha.${nonce}`, `alpha.${NONCE}%0d%0aLocation:https://evil.com`,
  ];
  for (const state of hostile) {
    const res = await atAuth(`/oauth/github/callback?code=c0de1234&state=${state.includes('%') ? state : encodeURIComponent(state)}`);
    assert.equal(res.status, 400, `forwarded ${JSON.stringify(state)}`);
    assert.equal(res.headers.get('location'), null, state);
  }
  // A code that is not one is not carried, and an injected parameter rides
  // inside the code's own value, if at all.
  assert.equal((await atAuth(`/oauth/github/callback?code=${encodeURIComponent('x&state=evil')}&state=alpha.${NONCE}`)).status, 400);
  assert.equal((await atAuth(`/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`, {}, 'POST')).status, 404, 'without a domain the path is nobody’s');
  assert.equal((await atAuth(`/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`, undefined, 'POST')).status, 405);
  // Dormant: a Worker never told the tenant domain answers none of it.
  for (const path of [`/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`, `/signin?origin=https://alpha.${DOMAIN}&google=${AUDIENCE}`]) {
    assert.equal((await atAuth(path, {})).status, 404, path);
  }
  // An installation from GitHub's own page has no state and nothing to hand on.
  const installed = await atAuth('/oauth/github/callback?code=c0de1234&installation_id=1&setup_action=install');
  assert.equal(installed.status, 200);
  assert.match(await installed.text(), /GitHub App is installed/);
  assert.equal((await atAuth('/oauth/cloudflare/callback?code=c0de1234&setup_action=install')).status, 400);
  // The denied sign-in still goes home, with no code, to be told so there.
  const denied = new URL(String((await atAuth(`/oauth/github/callback?error=access_denied&state=alpha.${NONCE}`)).headers.get('location')));
  assert.deepEqual([denied.host, [...denied.searchParams]], [`alpha.${DOMAIN}`, [['state', `alpha.${NONCE}`]]]);
});

test('the auth host’s browser sign-in hands an ID token only to a fleet’s own page', async () => {
  const ok = await atAuth(`/signin?origin=${encodeURIComponent(`https://alpha.${DOMAIN}`)}&google=${AUDIENCE}`);
  assert.equal(ok.status, 200);
  assert.match(String(ok.headers.get('content-security-policy')), /frame-ancestors 'none'/);
  const html = await ok.text();
  assert.match(html, /accounts\.google\.com\/gsi\/client/);
  assert.match(html, /postMessage\(\{ type: "fleetwright-signin", idToken: idToken \}, ORIGIN\)/);
  assert.ok(html.includes(`var ORIGIN = "https://alpha.${DOMAIN}";`), 'the page posts to an origin other than the fleet that opened it');
  for (const origin of [
    'https://evil.com', `https://alpha.${DOMAIN}.evil.com`, `https://a.b.${DOMAIN}`, `http://alpha.${DOMAIN}`, `https://auth.${DOMAIN}`,
    `https://alpha.${DOMAIN}:8443`, `https://alpha.${DOMAIN}/x`, `https://ALPHA.${DOMAIN}`, `https://evil.com/.${DOMAIN}`, `https://${DOMAIN}`, '',
  ]) {
    assert.equal((await atAuth(`/signin?origin=${encodeURIComponent(origin)}&google=${AUDIENCE}`)).status, 400, origin);
  }
  assert.equal((await atAuth(`/signin?origin=${encodeURIComponent(`https://alpha.${DOMAIN}`)}&google=${encodeURIComponent('"</script><script>alert(1)')}`)).status, 400);

  // The fleet's page opens it, and loads no provider's script itself; the
  // legacy address is a registered origin and keeps its own button.
  const d = await deployment();
  const me = await (await d.call(`alpha.${DOMAIN}`, '/me')).text();
  assert.doesNotMatch(me, /accounts\.google\.com\/gsi\/client/);
  assert.match(me, /id="signin-auth"/);
  assert.ok(me.includes(`var AUTH = "https://${AUTH}";`), 'the fleet’s page opens another sign-in host than the auth host');
  assert.match(await (await d.call(LEGACY, '/me')).text(), /accounts\.google\.com\/gsi\/client/);
  // And the MCP sign-in page the same way.
  const registered = await d.ask(`alpha.${DOMAIN}`, '/oauth/register', { method: 'POST', body: { redirect_uris: ['https://client.example/cb'], client_name: 'test' } });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const authorize = `/oauth/authorize?client_id=${registered.body.client_id}&redirect_uri=${encodeURIComponent('https://client.example/cb')}&code_challenge=${CHALLENGE}&code_challenge_method=S256`;
  const mcp = await (await d.call(`alpha.${DOMAIN}`, authorize)).text();
  assert.match(mcp, /id="signin-auth"/);
  assert.doesNotMatch(mcp, /accounts\.google\.com\/gsi\/client/);
});

// ---- the coordinator answers the auth host itself -------------------------
//
// Production runs with the relay's Worker off, so `auth.<domain>` falls under
// the coordinator's wildcard. These drive that address through the
// coordinator's own front door, and nothing through the relay.

test('the legacy fleet’s sign-ins come back through the coordinator’s auth host to the address its people hold their credential on', async () => {
  const d = await deployment();
  // Pat founds the legacy fleet, which reads the deployment's first admin.
  d.env.FLEETWRIGHT_FIRST_ADMIN = 'pat@x.test';
  const bbb = await d.ask(LEGACY, '/api/session', { method: 'POST', body: { idToken: await issuer.token('pat@x.test', AUDIENCE) } });
  assert.equal(bbb.status, 200, JSON.stringify(bbb.body));
  // The legacy address is a registered callback of its own, and with the
  // setting its phones are sent through the auth host all the same: the
  // route belongs to the fleet, not to the address it was asked on.
  const device = await d.ask(LEGACY, '/api/github/device', { token: bbb.body.token });
  assert.equal(device.status, 200, JSON.stringify(device.body));
  assert.equal(device.body.redirectUri, `https://${AUTH}/oauth/github/callback`);
  assert.equal(device.body.statePrefix, 'd.bbb.');
  // What GitHub sends the browser back to, with the state the app made.
  const state = 'd.bbb.0123456789abcdefghijklmnopqrstuv';
  const res = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=${state}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const to = new URL(String(res.headers.get('location')));
  // Its directory row's canonical origin, the legacy address, and not
  // `bbb.<domain>`: a browser's credential for this fleet is on the legacy
  // address, and the page that finishes a box's sign-in reads it there.
  assert.equal(to.origin, `https://${LEGACY}`);
  assert.equal(to.pathname, '/oauth/github/callback');
  assert.deepEqual([...to.searchParams], [['code', 'c0de1234'], ['state', state]]);
  // And the fleet hands the code to the app, which holds the verifier.
  const said = await (await d.call(to.host, to.pathname + to.search)).text();
  assert.ok(said.includes(`fleetwright://github?code=c0de1234&amp;state=${state}`) || said.includes(`fleetwright://github?code=c0de1234&state=${state}`), said.slice(0, 300));
  // A box's state and the signing page's go to the same address, each path.
  for (const [path, routed] of [['/oauth/cloudflare/callback', `bbb.${NONCE}`], ['/oauth/github/callback', 's.bbb.0123456789abcdefghijklmnopqrstuv']]) {
    const there = new URL(String((await d.call(AUTH, `${path}?code=c0de1234&state=${routed}`)).headers.get('location')));
    assert.equal(there.origin, `https://${LEGACY}`, routed);
    assert.equal(there.pathname, path, routed);
  }
});

test('after the legacy fleet moves, the auth host sends its sign-ins to the new address, before and after the old one retires', async () => {
  const d = await deployment();
  d.env.FLEETWRIGHT_FIRST_ADMIN = 'pat@x.test';
  assert.equal((await d.ask(LEGACY, '/api/session', { method: 'POST', body: { idToken: await issuer.token('pat@x.test', AUDIENCE) } })).status, 200);
  const NEW = `https://bbb.${DOMAIN}`;
  for (const [moved, retires] of [['2026-01-04', undefined], ['2025-01-04', '2025-03-04']]) {
    d.env.FLEETWRIGHT_LEGACY_MOVED = moved;
    if (retires) d.env.FLEETWRIGHT_LEGACY_RETIRES = retires;
    for (const [path, state] of [['/oauth/github/callback', 'd.bbb.0123456789abcdefghijklmnopqrstuv'], ['/oauth/cloudflare/callback', `bbb.${NONCE}`]]) {
      const res = await d.call(AUTH, `${path}?code=c0de1234&state=${state}`);
      assert.equal(res.status, 302, `${moved} ${path}`);
      const to = new URL(String(res.headers.get('location')));
      assert.equal(to.origin, NEW, `${moved} ${path}: sent to the old address, which does not pass /oauth/ on`);
      // The query whole: the code and the state the app checks.
      assert.deepEqual([...to.searchParams], [['code', 'c0de1234'], ['state', state]]);
    }
    // AND THE NEW ADDRESS FINISHES IT, as the old one did.
    const said = await (await d.call(`bbb.${DOMAIN}`, '/oauth/github/callback?code=c0de1234&state=d.bbb.0123456789abcdefghijklmnopqrstuv')).text();
    assert.ok(said.includes('fleetwright://github?code=c0de1234'), `${moved}: ${said.slice(0, 200)}`);
  }
});

test('an auth host forwards only to the fleet’s own address or the one origin on its own row, never to one it is handed', () => {
  const args = { path: '/oauth/github/callback', state: `bbb.${NONCE}`, code: 'c0de1234', domain: DOMAIN, legacyHost: LEGACY };
  assert.equal(fleetCallback({ ...args, origin: `https://${LEGACY}` }), `https://${LEGACY}/oauth/github/callback?code=c0de1234&state=bbb.${NONCE}`);
  assert.equal(fleetCallback({ ...args, origin: `https://bbb.${DOMAIN}` }), `https://bbb.${DOMAIN}/oauth/github/callback?code=c0de1234&state=bbb.${NONCE}`);
  assert.equal(fleetCallback(args), `https://bbb.${DOMAIN}/oauth/github/callback?code=c0de1234&state=bbb.${NONCE}`);
  // A row's origin is one of those two or nothing: a bad row is never a
  // redirect to wherever it says, another fleet's address included.
  assert.equal(fleetCallback({ ...args, origin: `https://${LEGACY}`, legacyHost: null }), null, 'the legacy host, on a coordinator with none');
  for (const origin of ['https://evil.com', `https://bravo.${DOMAIN}`, `https://evil.${LEGACY}`, `https://${DOMAIN}`]) {
    assert.equal(fleetCallback({ ...args, origin }), null, origin);
  }
  for (const origin of [
    `https://${LEGACY}:8443`, `https://${LEGACY}/`, `https://${LEGACY}/x`, `http://${LEGACY}`, `https://${LEGACY.toUpperCase()}`,
    `https://user@${LEGACY}`, `https://${LEGACY}.`, `https://${LEGACY}#x`, LEGACY, 'javascript:alert(1)', '', 'https://', 'https://a',
  ]) {
    assert.equal(fleetCallback({ ...args, origin }), null, origin);
  }
});

test('a box’s sign-in through the coordinator’s auth host finishes at its own fleet, whether or not the setting is on', async () => {
  const d = await deployment();
  const state = String(new URL((await d.connect()).github.url).searchParams.get('state'));
  const back = await d.call(AUTH, `/oauth/github/callback?code=RIGHTCODE1&state=${state}`);
  const here = new URL(String(back.headers.get('location')));
  assert.equal(here.host, `alpha.${DOMAIN}`);
  const finish = await handedBack(await d.call(here.host, here.pathname + here.search));
  assert.deepEqual(finish, { provider: 'github', state: state.slice('alpha.'.length), code: 'RIGHTCODE1' });
  // The address answers before any coordinator sends anybody there, which is
  // what makes it safe to deploy before the setting.
  const off = await deployment({ authHost: null });
  const early = await off.call(AUTH, `/oauth/cloudflare/callback?code=c0de.1234&state=alpha.${NONCE}`);
  assert.equal(early.status, 302);
  assert.equal(new URL(String(early.headers.get('location'))).origin, `https://alpha.${DOMAIN}`);
});

test('the coordinator’s auth host forwards only to a fleet its directory holds, and reaches no fleet’s object', async () => {
  const d = await deployment();
  await d.directory.create('gone', 'owner@x.test');
  await d.directory.setStatus('gone', 'suspended');
  await d.directory.create('erased', 'owner@x.test');
  await d.directory.setStatus('erased', 'deleted');
  const objects = d.objects.size;
  const nonce = 'abcdefghijklmnopqrstuv0123456789';
  for (const state of [
    `nobody.${NONCE}`, `d.nobody.${nonce}`, `gone.${NONCE}`, `d.erased.${nonce}`, // well formed, no live fleet
    '', 'alpha', `alpha.short`, `ALPHA.${NONCE}`, `auth.${NONCE}`, // malformed or reserved
    `evil.com.${NONCE}`, `alpha@evil.com.${NONCE}`, `//evil.com.${NONCE}`, `https://evil.com/.${NONCE}`, `alpha.${NONCE}#@evil.com`, // a host in the state
  ]) {
    const res = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=${encodeURIComponent(state)}`);
    assert.equal(res.status, 400, `forwarded ${JSON.stringify(state)}`);
    assert.equal(res.headers.get('location'), null, state);
    assert.match(await res.text(), /does not say which fleet it is for/, state);
  }
  // The browser sign-in window, only for a page on a fleet there is.
  assert.equal((await d.call(AUTH, `/signin?origin=${encodeURIComponent(`https://alpha.${DOMAIN}`)}&google=${AUDIENCE}`)).status, 200);
  for (const slug of ['nobody', 'gone']) {
    assert.equal((await d.call(AUTH, `/signin?origin=${encodeURIComponent(`https://${slug}.${DOMAIN}`)}&google=${AUDIENCE}`)).status, 400, slug);
  }
  // The relay's paths are not answered here while the relay is off, and say so.
  const relay = await d.call(AUTH, '/relay/v1/github/callback?code=c0de1234&state=x.y');
  assert.equal(relay.status, 404);
  assert.match(await relay.text(), /sign-in relay is not deployed/);
  const other = await d.call(AUTH, '/api/hosts');
  assert.equal(other.status, 404);
  assert.match(await other.text(), /sign-in callbacks/);
  assert.equal(d.objects.size, objects, 'the auth host reached a fleet’s object');
});

test('the auth host is auth.<domain> or nothing: any other name is refused, said once, and every fleet signs in at its own address', async () => {
  for (const [given, host] of [[AUTH, AUTH], [`${AUTH}.`, AUTH], [`https://${AUTH.toUpperCase()}`, AUTH]]) {
    assert.deepEqual([tenantMode({ FLEETWRIGHT_TENANT_DOMAIN: `${DOMAIN}.`, FLEETWRIGHT_AUTH_HOST: given })?.authHost, tenantMode({ FLEETWRIGHT_TENANT_DOMAIN: DOMAIN, FLEETWRIGHT_AUTH_HOST: given })?.authRefusal], [host, null], given);
  }
  const wrong = tenantMode({ FLEETWRIGHT_TENANT_DOMAIN: DOMAIN, FLEETWRIGHT_AUTH_HOST: `login.${DOMAIN}` });
  assert.equal(wrong?.authHost, null);
  assert.match(String(wrong?.authRefusal), new RegExp(`login\\.${DOMAIN}.*only auth host .* is auth\\.${DOMAIN}`));
  // Refused on half a legacy setting too: the reason is the auth host's own.
  assert.match(String(tenantMode({ FLEETWRIGHT_TENANT_DOMAIN: DOMAIN, FLEETWRIGHT_LEGACY_HOST: LEGACY, FLEETWRIGHT_AUTH_HOST: 'auth.evil.test' })?.authRefusal), /auth\.evil\.test/);

  const said = [];
  const warn = console.warn;
  console.warn = (/** @type {any[]} */ ...a) => void said.push(a.join(' '));
  try {
    const d = await deployment({ authHost: `login.${DOMAIN}` });
    for (const p of ['github', 'cloudflare']) {
      const device = await d.ask(`alpha.${DOMAIN}`, `/api/${p}/device`, { token: d.pat.alpha });
      assert.equal(device.body.redirectUri, `https://alpha.${DOMAIN}/oauth/${p}/callback`, p);
      assert.equal(device.body.statePrefix, 'd.', p);
    }
    assert.equal(new URL((await d.connect()).github.url).searchParams.get('redirect_uri'), `https://alpha.${DOMAIN}/oauth/github/callback`);
    assert.doesNotMatch(await (await d.call(`alpha.${DOMAIN}`, '/me')).text(), /signin-auth/);
  } finally {
    console.warn = warn;
  }
  assert.ok(said.some((l) => l.includes(`FLEETWRIGHT_AUTH_HOST is login.${DOMAIN}`)), said.join('\n'));
});

test('a tenant domain written with a trailing dot is the same domain to the auth host', async () => {
  const res = await atAuth(`/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`, { FLEETWRIGHT_TENANT_DOMAIN: `${DOMAIN}.` });
  assert.equal(res.status, 302);
  assert.equal(new URL(String(res.headers.get('location'))).origin, `https://alpha.${DOMAIN}`);
});

test('the coordinator’s auth host says when it cannot ask the directory, and sends nobody anywhere', async () => {
  const d = await deployment();
  // Out of lookups: a fleet this isolate already holds is still forwarded,
  // and a name it does not is a 429, because whether it is a fleet was never
  // found out.
  d.env.DIRECTORY_RATE_LIMIT = { limit: async () => ({ success: false }) };
  assert.equal((await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`)).status, 302);
  const spent = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=nobody.${NONCE}`);
  assert.equal(spent.status, 429);
  assert.equal(spent.headers.get('location'), null);
  // The directory down: a page that says so, not a 500.
  d.env.DIRECTORY_RATE_LIMIT = undefined;
  d.env.TENANTS = { idFromName: (/** @type {string} */ n) => n, get: () => ({ fetch: async () => { throw new Error('the directory is down'); } }) };
  const error = console.error;
  console.error = () => {};
  try {
    const down = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=alpha.${NONCE}`);
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('location'), null);
    assert.match(await down.text(), /list of fleets did not answer/);
  } finally {
    console.error = error;
  }
});

test('the shared auth host module leaves /apple/notifications to the Worker, for Round D’s handler', async () => {
  for (const method of ['POST', 'GET']) {
    assert.equal(await answerAuthHost(new Request(`https://${AUTH}/apple/notifications`, { method, body: method === 'POST' ? '{}' : undefined }), { FLEETWRIGHT_TENANT_DOMAIN: DOMAIN }), null, method);
  }
});

test('a directory row naming an origin no fleet can have is refused, not followed', async () => {
  const d = await deployment();
  const row = { id: 'eeeeeeeeeeeeeeeeeeee', slug: 'evil', status: 'active', doName: 'tenant:eeeeeeeeeeeeeeeeeeee', canonicalOrigin: 'https://evil.com' };
  d.env.TENANTS = { idFromName: (/** @type {string} */ n) => n, get: () => ({ fetch: async () => Response.json({ row }) }) };
  for (const state of [`evil.${NONCE}`, 'd.evil.0123456789abcdefghijklmnopqrstuv']) {
    const res = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=${state}`);
    assert.equal(res.status, 400, state);
    assert.equal(res.headers.get('location'), null, state);
    assert.match(await res.text(), /does not say which fleet it is for/, state);
  }
  // The control: the same row with the fleet's own address is followed.
  row.canonicalOrigin = `https://evil.${DOMAIN}`;
  d.env.TENANTS = { idFromName: (/** @type {string} */ n) => n, get: () => ({ fetch: async () => Response.json({ row }) }) };
  const ok = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=evil.${NONCE}`);
  assert.equal(ok.status, 302);
  assert.equal(new URL(String(ok.headers.get('location'))).origin, `https://evil.${DOMAIN}`);
});

test('a malformed code is refused as a code, not as a sign-in that names no fleet', async () => {
  // What a probe sends: a state that names a live fleet and a code no
  // provider issues. The fleet was named; the code was what was refused.
  const d = await deployment();
  const state = 'd.bbb.0123456789abcdefghijklmnopqrstuv';
  for (const code of ['probe', 'x&state=evil', 'a b c d e f']) {
    const q = `/oauth/github/callback?code=${encodeURIComponent(code)}&state=${state}`;
    for (const [who, res] of [['coordinator', await d.call(AUTH, q)], ['relay', await atAuth(q)]]) {
      assert.equal(res.status, 400, `${who}: ${code}`);
      assert.equal(res.headers.get('location'), null, `${who}: ${code}`);
      const said = await res.text();
      assert.match(said, /came back with a code that does not look like one GitHub or Cloudflare issues/, `${who}: ${code}`);
      assert.doesNotMatch(said, /does not say which fleet/, `${who}: ${code}`);
    }
  }
  // An unknown fleet keeps its own words, with a code that is one.
  const unknown = await d.call(AUTH, `/oauth/github/callback?code=c0de1234&state=d.nobody.0123456789abcdefghijklmnopqrstuv`);
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /does not say which fleet it is for/);
});
