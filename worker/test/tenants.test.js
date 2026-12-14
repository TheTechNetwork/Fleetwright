// One coordinator, two fleets, in workerd: what one fleet holds the other
// cannot reach (CONTRACT-T §3.8).
//
// WHY IN WORKERD. A fleet is kept apart from another by being a different
// Durable Object, chosen in the Worker from the directory's row for the
// address the request came to. Every part of that is a runtime fact: which
// object a name reaches, what a stub carries across, what storage the second
// object starts with, what happens to a header between the two. Node can say
// what the code meant to do; this says what the runtime does with it.
//
// THE TWO FLEETS. `a` is the legacy fleet, Eli's, which existed before there
// was a directory: it is first used in single mode, exactly as production runs
// today, and then the same storage is served in tenant mode by the address it
// always had. `b` is a new fleet, made with the directory's own `create`, as
// the operator will make one. Each test is written to fail if the fleet is
// dropped from the path: a request to `b` with `a`'s credential would succeed
// on one shared object.
//
// THROUGH WRANGLER'S TEST HARNESS, not unstable_dev, because two things here
// need it: a request's hostname is what picks the fleet, and making `b` is a
// call on the directory object that no route reaches. The config is the
// committed wrangler.toml with one change, made in a copy: the email binding
// is not `remote`. A remote binding makes a dev session open a preview on
// whatever Cloudflare account the environment holds, and a test must never
// touch an account.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

import { enrol, proveIdentity } from '../../src/fleet/host/identity.js';
import { PROTOCOL_VERSION } from '../../src/fleet/protocol/intents.js';
import { startIssuer } from '../../test/helpers/stub-issuer.js';

const requireWorker = createRequire(new URL('../package.json', import.meta.url));

const DOMAIN = 'fltwrt.test';
const LEGACY = 'fleet.legacy.test';
const A = LEGACY;
const B = `b-fleet.${DOMAIN}`;
const A_ADMIN = 'eli@example.test';
const B_ADMIN = 'yumi@example.test';
const AUDIENCE = 'tenants-test-app';
const HEADER = 'x-fleetwright-fleet';

/** The committed config, its one remote binding made local, beside it so `main` still resolves. */
const DIR = new URL('../.wrangler/tenants-test/', import.meta.url);
const CONFIG = new URL('wrangler.toml', DIR);

let issuer;
let server;
/** Credentials and ids worked out in `before`, which every test reads. */
const fleet = { aToken: '', bToken: '', aId: '', bId: '', bObject: '' };

/** @param {Record<string, string>} more */
const vars = (more = {}) => ({
  FLEETWRIGHT_AUTH_ISSUERS: issuer.url,
  FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE,
  FLEETWRIGHT_AUTH_ALLOW: '@example.test',
  FLEETWRIGHT_FIRST_ADMIN: A_ADMIN,
  FLEETWRIGHT_INSTALL_URL: 'https://example.test/bootstrap.sh',
  ...more,
});

const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: DOMAIN,
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};

/**
 * A request to `host`, as a phone or a box sends one.
 *
 * @param {string} host @param {string} path
 * @param {{ method?: string, token?: string, body?: unknown, headers?: Record<string, string> }} [opts]
 */
function call(host, path, { method = 'GET', token, body, headers = {} } = {}) {
  return server.fetch(`https://${host}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** A device credential for `email` at `host`, through the real sign-in route. */
async function signIn(host, email) {
  const r = await (await call(host, '/api/session', { method: 'POST', body: { idToken: await issuer.token(email, AUDIENCE) } })).json();
  assert.ok(r.token, `no credential for ${email} at ${host}: ${JSON.stringify(r)}`);
  return r.token;
}

/** The directory's row for `slug`, asked of the directory object itself. */
async function row(slug) {
  const env = await server.getWorker().getEnv();
  const res = await env.TENANTS.get(env.TENANTS.idFromName('directory')).fetch('https://directory.internal/get', { method: 'POST', body: JSON.stringify({ slug }) });
  return (await res.json()).row;
}

/** `fetch` for the host's own identity code, aimed at the harness. */
const through = (/** @type {string} */ url, /** @type {any} */ init) => server.fetch(url, init);

/**
 * A real host's key, enrolled in the fleet at `host` with a pin its admin
 * minted there.
 */
async function enrolled(host, token, hostId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const minted = await (await call(host, '/api/enroll', { method: 'POST', token })).json();
  assert.ok(minted.code, `no pin at ${host}: ${JSON.stringify(minted)}`);
  await enrol({ origin: `https://${host}`, code: minted.code, hostId, publicJwk, fetchImpl: through });
  return { hostId, privateJwk };
}

/** Open the host socket at `host` with a proof made there; the response, upgraded or not. */
async function connect(host, key) {
  const { nonce, proof } = await proveIdentity({ origin: `https://${host}`, hostId: key.hostId, privateJwk: key.privateJwk, fetchImpl: through });
  return server.fetch(`https://${host}/host/connect?hostId=${key.hostId}`, {
    headers: { upgrade: 'websocket', 'x-fleet-nonce': nonce, 'x-fleet-proof': proof },
  });
}

before(async () => {
  // Nothing here may reach a Cloudflare account, whatever this machine holds.
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  mkdirSync(DIR, { recursive: true });
  const committed = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const local = committed.replace(/^main = "src\//m, 'main = "../../src/').replace(/^remote = true$/m, '');
  assert.notEqual(local, committed, 'the config copy changed nothing; wrangler.toml moved `main` or the email binding');
  assert.ok(!/^remote = true$/m.test(local), 'a remote binding is left in the test config');
  writeFileSync(CONFIG, local);

  issuer = await startIssuer();
  const { createTestHarness } = await import(requireWorker.resolve('wrangler'));
  server = createTestHarness({ workers: [{ configPath: CONFIG, vars: vars() }] });
  await server.listen();

  // SINGLE MODE, as production runs today: any address is the one fleet.
  // Its admin signs in and a box is enrolled before tenant mode exists.
  fleet.aToken = await signIn('anything.example', A_ADMIN);
  await enrolled('anything.example', fleet.aToken, 'before-the-switch');

  // TENANT MODE, on the same storage: the deploy that sets the four vars.
  await server.update({ workers: [{ configPath: CONFIG, vars: vars(TENANT_MODE) }] });
  fleet.aId = (await row('bbb'))?.id;
  assert.match(String(fleet.aId), /^[a-z0-9]{20}$/, 'the legacy fleet has no row after the switch');

  // And a second fleet, made the way the operator will make one.
  const env = await server.getWorker().getEnv();
  const made = await (await env.TENANTS.get(env.TENANTS.idFromName('directory')).fetch('https://directory.internal/create', {
    method: 'POST',
    body: JSON.stringify({ slug: 'b-fleet', firstAdmin: B_ADMIN }),
  })).json();
  assert.equal(made.ok, true, JSON.stringify(made));
  fleet.bId = made.row.id;
  fleet.bObject = made.row.doName;
  fleet.bToken = await signIn(B, B_ADMIN);
});

after(async () => {
  await server?.close();
  issuer?.close();
  rmSync(DIR, { recursive: true, force: true });
});

test('the legacy address in tenant mode is the object single mode used: what was there before the switch is there after it', async () => {
  // The credential was issued, and the box enrolled, in single mode. Both
  // still work at the legacy address, and at the fleet's own name, because
  // all three reach the one object the row names.
  for (const host of [A, `bbb.${DOMAIN}`, 'FLEET.LEGACY.TEST.']) {
    const me = await (await call(host, '/api/me', { token: fleet.aToken })).json();
    assert.deepEqual([me.ok, me.email, me.admin], [true, A_ADMIN, true], `${host}: ${JSON.stringify(me)}`);
    const known = await (await call(host, '/api/hosts/enrolled', { token: fleet.aToken })).json();
    assert.ok(known.hosts.some((/** @type {any} */ h) => h.hostId === 'before-the-switch'), `${host} does not know the box enrolled before the switch`);
  }
  // And that object now knows which fleet it is: the export names it.
  const copy = await (await call(A, '/api/tenant/export', { token: fleet.aToken })).json();
  assert.deepEqual(copy.fleet, { id: fleet.aId, slug: 'bbb', origin: `https://${LEGACY}` });
  assert.ok(copy.rows.hostIds.some((/** @type {any} */ h) => h.hostId === 'before-the-switch'));
});

test('isolation 1: a box enrolled and connected in one fleet is not listed in another', async () => {
  const key = await enrolled(A, fleet.aToken, 'a-only-box');
  const res = await connect(A, key);
  assert.equal(res.status, 101, `a's own box was refused at a: ${res.status}`);
  const ws = res.webSocket;
  ws.accept();
  ws.send(JSON.stringify({ kind: 'health', hostId: key.hostId, health: { hostId: key.hostId, labels: [], protocol: PROTOCOL_VERSION, maxSessions: 1, running: 0, free: 1, resumable: [], sessions: [] } }));
  await new Promise((r) => setTimeout(r, 300));

  const listed = async (host, token) => {
    const snap = await (await call(host, '/api/hosts', { token })).json();
    assert.equal(snap.ok, true, JSON.stringify(snap).slice(0, 200));
    const enrolledThere = await (await call(host, '/api/hosts/enrolled', { token })).json();
    return [...snap.hosts, ...enrolledThere.hosts].map((/** @type {any} */ h) => h.hostId);
  };
  assert.ok((await listed(A, fleet.aToken)).includes('a-only-box'), 'a\'s admin cannot see a\'s box, so the next line proves nothing');
  const atB = await listed(B, fleet.bToken);
  assert.ok(!atB.includes('a-only-box') && !atB.includes('before-the-switch'), `b's admin sees a's boxes: ${atB}`);
  ws.close();
});

test('isolations 2 and 10: one fleet\'s credential is nobody at another, on the API and on MCP', async () => {
  assert.equal((await call(A, '/api/me', { token: fleet.aToken })).status, 200);
  assert.equal((await call(B, '/api/me', { token: fleet.aToken })).status, 401, 'a\'s device credential was accepted at b');
  assert.equal((await call(A, '/api/me', { token: fleet.bToken })).status, 401, 'b\'s device credential was accepted at a');

  // MCP: the credential an MCP client holds is the same kind as a device's,
  // checked by the object that issued it.
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };
  const accept = { accept: 'application/json, text/event-stream' };
  assert.equal((await call(A, '/mcp', { method: 'POST', token: fleet.aToken, body: initialize, headers: accept })).status, 200);
  const refused = await call(B, '/mcp', { method: 'POST', token: fleet.aToken, body: initialize, headers: accept });
  assert.equal(refused.status, 401, 'a\'s credential opened b\'s MCP endpoint');
  // The refusal that starts b's own sign-in, naming b and never a.
  const challenge = String(refused.headers.get('www-authenticate'));
  assert.ok(challenge.includes(B) && !challenge.includes(LEGACY), challenge);
});

test('isolation 3: a box\'s key, enrolled in one fleet, opens nothing in another', async () => {
  const key = await enrolled(A, fleet.aToken, 'a-key-at-b');
  const { nonce, proof } = await proveIdentity({ origin: `https://${B}`, hostId: key.hostId, privateJwk: key.privateJwk, fetchImpl: through });
  const verified = await call(B, '/api/host/verify', { method: 'POST', body: { hostId: key.hostId, nonce, proof } });
  assert.equal(verified.status, 401, 'b verified a box only a enrolled');
  const atB = await connect(B, key);
  assert.notEqual(atB.status, 101, 'b took a\'s box onto its socket');
  const atA = await connect(A, key);
  assert.equal(atA.status, 101, 'the same key at its own fleet was refused, so the refusal at b proves nothing');
  atA.webSocket.accept();
  atA.webSocket.close();
});

test('isolation 4: an address names a fleet only by its row, and anything else is the same plain 404', async () => {
  // Each from its own address, so this table is never answered by the
  // no-fleet bucket instead (its own test is test/limit-keys.test.js).
  let n = 0;
  const get = (/** @type {string} */ url) => server.fetch(url, { headers: { 'cf-connecting-ip': `198.51.100.${++n}` } });
  // `www`, not `auth`: the auth host is no fleet either, but it is answered
  // in words of its own (the test below).
  const reserved = await get(`https://www.${DOMAIN}/healthz`);
  assert.equal(reserved.status, 404);
  const bytes = await reserved.text();
  for (const url of [
    `https://${DOMAIN}/healthz`, // the apex
    `https://ops.${DOMAIN}/api/me`, // reserved, and a route the object has
    `https://nobody-here.${DOMAIN}/healthz`, // a valid name with no row
    `https://x.b-fleet.${DOMAIN}/healthz`, // two labels
    `https://XN--80AK6AA92E.${DOMAIN}/healthz`, // punycode, upper case
    `https://b-fleet.${DOMAIN}:8443/healthz`, // a port
    `https://ab.${DOMAIN}/healthz`, // too short
    `https://b-fleet.${DOMAIN}.evil.test/healthz`, // the domain, inside somebody else's
    'https://agent-fleet-coordinator.someone.workers.dev/healthz',
    `https://${LEGACY}:8443/install`,
  ]) {
    const res = await get(url);
    assert.equal(res.status, 404, url);
    assert.equal(await res.text(), bytes, `${url} is told something a reserved name is not`);
    assert.equal(res.headers.get('cache-control'), 'no-store', url);
  }
  // The same fleet by its forms of one name.
  for (const url of [`https://B-FLEET.${DOMAIN}./healthz`, `https://b-fleet.${DOMAIN}/healthz`]) {
    assert.equal((await get(url)).status, 200, url);
  }
});

test('isolation 5: an object told it is a fleet it is not refuses with a 500, and goes on being its own', async () => {
  // Straight at b's object, as a routing bug in the Worker would arrive: the
  // Worker's header, naming a.
  const env = await server.getWorker().getEnv();
  const stub = env.FLEET.get(env.FLEET.idFromName(fleet.bObject));
  const wrong = await stub.fetch(`https://${B}/api/me`, {
    headers: { authorization: `Bearer ${fleet.bToken}`, [HEADER]: JSON.stringify({ id: fleet.aId, slug: 'bbb', origin: `https://${LEGACY}` }) },
  });
  assert.equal(wrong.status, 500, 'b\'s object served a request for a');
  assert.equal((await wrong.json()).error.code, 'wrong_fleet');
  assert.equal((await call(B, '/api/me', { token: fleet.bToken })).status, 200, 'b stopped answering as b');
});

test('isolation 11: nothing under /api, /mcp, /oauth, /host, /install or /prereq may be cached, refusals included', async () => {
  const cases = [
    [A, '/api/me', fleet.aToken],
    [B, '/api/me', fleet.bToken],
    [B, '/api/me', ''],
    [B, '/api/no-such-route', fleet.bToken],
    [B, '/api/tenant/export', fleet.bToken],
    [B, '/mcp', ''],
    [B, '/oauth/authorize?response_type=code&client_id=nobody', ''],
    [B, '/oauth/github/callback?code=x&state=y', ''],
    [B, '/host/connect?hostId=nobody', ''],
    [B, '/install', ''],
    [A, '/install.sh', ''],
    [B, '/prereq', ''],
    [A, '/prereq.sh', ''],
  ];
  for (const [host, path, token] of cases) {
    const res = await call(host, path, { token: token || undefined });
    assert.equal(res.headers.get('cache-control'), 'no-store', `${host}${path} answered ${res.status} with cache-control ${res.headers.get('cache-control')}`);
  }
});

test('every address a fleet hands out is its own, and a header from outside naming another fleet changes nothing', async () => {
  const forged = { [HEADER]: JSON.stringify({ id: fleet.bId, slug: 'b-fleet', origin: `https://${B}` }) };
  // a's admin, at a, with a header claiming b: still a's admin, at a.
  const me = await (await call(A, '/api/me', { token: fleet.aToken, headers: forged })).json();
  assert.deepEqual([me.email, me.admin], [A_ADMIN, true]);
  const install = await (await call(A, '/install', { headers: forged })).text();
  assert.ok(install.includes(`FLEETWRIGHT_COORDINATOR_URL='https://${LEGACY}'`), install);
  // The prerequisite step too: it tells the person what to type next, and a
  // box at b sent to the legacy fleet's installer would enrol in a.
  for (const path of ['/prereq', '/prereq.sh', '/install']) {
    const atB = await (await call(B, path)).text();
    assert.ok(atB.includes(`FLEETWRIGHT_COORDINATOR_URL='https://${B}'`), `${path} at b:\n${atB}`);
    assert.ok(!atB.includes(LEGACY), `${path} at b names the legacy fleet:\n${atB}`);
  }
  // A pin's install line names the fleet it was minted in, whichever of its
  // names the admin's phone used.
  const pin = await (await call(`bbb.${DOMAIN}`, '/api/enroll', { method: 'POST', token: fleet.aToken, headers: forged })).json();
  assert.ok(String(pin.install).includes(`https://${LEGACY}`) && !String(pin.install).includes(B), String(pin.install));
  const bPin = await (await call(B, '/api/enroll', { method: 'POST', token: fleet.bToken })).json();
  assert.ok(String(bPin.install).includes(`https://${B}`) && !String(bPin.install).includes(LEGACY), String(bPin.install));
  // The contract names the fleet serving it.
  const spec = await (await call(B, '/openapi.json')).json();
  assert.equal(spec.servers[0].url, `https://${B}`);
});

test('a suspended fleet answers its API, a box\'s connect and MCP 503 with one sentence, while the other fleet answers as before', async () => {
  // As the operator's route does it (ops.js): the object first, which is what
  // enforces it, then the directory, which is what the list shows and what
  // lets the Worker pass a suspended fleet on to its object at all.
  const env = await server.getWorker().getEnv();
  const stub = env.FLEET.get(env.FLEET.idFromName(fleet.bObject));
  const header = { [HEADER]: JSON.stringify({ id: fleet.bId, slug: 'b-fleet', origin: `https://${B}` }), 'x-fleetwright-operator': JSON.stringify({ email: 'op@example.test' }) };
  /** @param {'active'|'suspended'} status */
  const setTo = async (status) => {
    const r = await stub.fetch(`https://${B}/ops/status`, { method: 'POST', headers: { ...header, 'content-type': 'application/json' }, body: JSON.stringify({ status }) });
    assert.equal(r.status, 200, await r.text());
    await env.TENANTS.get(env.TENANTS.idFromName('directory')).fetch('https://directory.internal/status', { method: 'POST', body: JSON.stringify({ slug: 'b-fleet', status }) });
  };
  await setTo('suspended');
  try {
    for (const [path, method] of [['/api/me', 'GET'], ['/host/connect?hostId=nobody', 'GET'], ['/mcp', 'POST']]) {
      const res = await call(B, path, { method, token: fleet.bToken, ...(method === 'POST' ? { body: {} } : {}) });
      assert.equal(res.status, 503, `${path} answered ${res.status}`);
      assert.deepEqual(await res.json(), { ok: false, error: { code: 'suspended' }, text: 'This fleet is suspended.' });
      assert.equal(res.headers.get('retry-after'), '3600');
    }
    assert.equal((await call(A, '/api/me', { token: fleet.aToken })).status, 200, 'the legacy fleet stopped answering while b was suspended');
  } finally {
    await setTo('active');
  }
  assert.equal((await call(B, '/api/me', { token: fleet.bToken })).status, 200, 'b did not answer once its suspension was lifted');
});

test('the auth host is answered by the coordinator: a sign-in goes on to the fleet its state names, and only to one the directory holds', async () => {
  let n = 100;
  const get = (/** @type {string} */ url) => server.fetch(url, { headers: { 'cf-connecting-ip': `198.51.100.${++n}` }, redirect: 'manual' });
  const state = 'd.b-fleet.0123456789abcdefghijklmnopqrstuv';
  const back = await get(`https://auth.${DOMAIN}/oauth/github/callback?code=c0de1234&state=${state}`);
  assert.equal(back.status, 302);
  const to = new URL(String(back.headers.get('location')));
  assert.equal(to.origin, `https://b-fleet.${DOMAIN}`);
  assert.equal(to.pathname, '/oauth/github/callback');
  assert.deepEqual([...to.searchParams], [['code', 'c0de1234'], ['state', state]]);
  for (const refused of ['d.nobody-here.0123456789abcdefghijklmnopqrstuv', 'evil.test.0123456789abcdefghijklmnop']) {
    const res = await get(`https://auth.${DOMAIN}/oauth/github/callback?code=c0de1234&state=${refused}`);
    assert.equal(res.status, 400, refused);
    assert.equal(res.headers.get('location'), null, refused);
  }
  const relay = await get(`https://auth.${DOMAIN}/relay/v1/github/callback`);
  assert.equal(relay.status, 404);
  assert.match(await relay.text(), /sign-in relay is not deployed/);
});
