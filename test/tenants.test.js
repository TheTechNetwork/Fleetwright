// Which fleet a request is for, and the object that holds it (CONTRACT-T §3).
//
// The cross-fleet tests run in workerd (worker/test/tenants.test.js), where a
// fleet really is a different object. These are the decisions in front of
// that, at the boundary that makes each one: the table of addresses, the
// Worker choosing an object and what it tells it, the directory making and
// keeping rows, and a fleet's object knowing which fleet it is. And the one
// promise every later step rests on: with FLEETWRIGHT_TENANT_DOMAIN unset,
// nothing about which object is reached, or what it is told, has changed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

import worker from '../worker/src/worker.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { Tenants, objectOf } from '../worker/src/tenants-do.js';
import { fleetAt, tenantMode, RESERVED, FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';

const LEGACY = 'fleet.thetech.network';
const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};
const SIGNIN = { FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com', FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright' };
const DEVICE = 'fwk_0123456789abcdef_0123456789abcdef';

/** The parts of DurableObjectState these objects use, over one map. */
function state() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  return {
    rows,
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
      list: async () => new Map(rows),
      delete: async (/** @type {string} */ k) => rows.delete(k),
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
    waitUntil: () => {},
  };
}

const settle = () => new Promise((r) => setImmediate(r));

/** A directory object, and a namespace binding that reaches it and counts what it is asked. */
async function directoryOf(env) {
  const s = state();
  const tenants = new Tenants(/** @type {any} */ (s), env);
  await settle();
  const asked = { n: 0 };
  const TENANTS = {
    idFromName: (/** @type {string} */ name) => name,
    get: () => ({
      fetch: (/** @type {string} */ url, /** @type {RequestInit} */ init) => (asked.n++, tenants.fetch(new Request(url, init))),
    }),
  };
  return { tenants, TENANTS, asked, rows: s.rows };
}

/** A fleet namespace whose objects answer 200 and remember which object, and what header, each request reached. */
function fleets() {
  /** @type {{ object: string, header: string|null }[]} */
  const reached = [];
  return {
    reached,
    FLEET: {
      idFromName: (/** @type {string} */ name) => name,
      get: (/** @type {string} */ object) => ({
        fetch: async (/** @type {Request} */ req) => {
          reached.push({ object, header: req.headers.get(FLEET_HEADER) });
          return new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' } });
        },
      }),
    },
  };
}

const forged = { [FLEET_HEADER]: JSON.stringify({ id: 'zzzzzzzzzzzzzzzzzzzz', slug: 'mallory', origin: 'https://mallory.fltwrt.com' }) };

/** @param {string} host @param {string} path @param {any} env @param {Record<string, string>} [headers] */
const send = (host, path, env, headers = {}) =>
  worker.fetch(new Request(`https://${host}${path}`, { headers: { authorization: `Bearer ${DEVICE}`, ...headers } }), env);

test('an address names a fleet exactly as CONTRACT-T §3.1 says, and nothing else names one', () => {
  const mode = /** @type {NonNullable<ReturnType<typeof tenantMode>>} */ (tenantMode(TENANT_MODE));
  const names = {
    'yumi.fltwrt.com': { slug: 'yumi', legacy: false },
    'YUMI.FLTWRT.COM.': { slug: 'yumi', legacy: false },
    'bbb.fltwrt.com': { slug: 'bbb', legacy: false },
    'a-b-c.fltwrt.com': { slug: 'a-b-c', legacy: false },
    [`${'a'.repeat(30)}.fltwrt.com`]: { slug: 'a'.repeat(30), legacy: false },
    [LEGACY]: { slug: 'bbb', legacy: true },
    'Fleet.TheTech.Network.': { slug: 'bbb', legacy: true },
  };
  for (const [host, expected] of Object.entries(names)) assert.deepEqual(fleetAt(host, mode), expected, host);

  const nobody = [
    'fltwrt.com', 'www.fltwrt.com', 'a.b.fltwrt.com', 'yu.fltwrt.com', `${'a'.repeat(31)}.fltwrt.com`,
    'xn--80ak6aa92e.fltwrt.com', 'XN--80AK6AA92E.fltwrt.com', 'a--b.fltwrt.com', '-ab.fltwrt.com', 'ab-.fltwrt.com',
    '1ab.fltwrt.com', 'under_score.fltwrt.com', 'yumi.fltwrt.com:8443', `${LEGACY}:8443`, 'yumi.fltwrt.com.evil.test',
    'evilfltwrt.com', 'agent-fleet-coordinator.someone.workers.dev', 'thetech.network', '',
    ...[...RESERVED].map((label) => `${label}.fltwrt.com`),
  ];
  for (const host of nobody) assert.equal(fleetAt(host, mode), null, `${host} named a fleet`);
  // The decided list, all of it, so a label dropped from it is a failing test
  // and not a fleet called `auth`.
  assert.equal(RESERVED.size, 32);
  for (const label of ['auth', 'sign', 'ops', 'demo', 'www', 'api', 'admin', 'fleet']) assert.ok(RESERVED.has(label), label);
});

test('single mode is today\'s: one object by the name it always had, told nothing, whatever arrives', async () => {
  const { FLEET, reached } = fleets();
  const env = { ...SIGNIN, FLEET, TENANTS: { idFromName() { throw new Error('single mode asked the directory'); }, get() { throw new Error('single mode asked the directory'); } } };
  for (const host of [LEGACY, 'yumi.fltwrt.com', 'auth.fltwrt.com', 'localhost:8787']) {
    assert.equal((await send(host, '/api/hosts', env)).status, 200, host);
    // A header from outside is a guess at another fleet's id, and is gone
    // before the object sees the request: otherwise it would be stored as
    // the object's own the first time, and the real one refused for ever.
    assert.equal((await send(host, '/api/hosts', env, forged)).status, 200, host);
  }
  assert.deepEqual(new Set(reached.map((r) => r.object)), new Set(['fleet']));
  assert.ok(reached.every((r) => r.header === null), 'an object in single mode was handed a fleet header');
});

test('tenant mode: the legacy address and the fleet\'s own name reach the object single mode used, told which fleet it is', async () => {
  const { FLEET, reached } = fleets();
  const { TENANTS, rows } = await directoryOf(TENANT_MODE);
  const env = { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS };
  for (const host of [LEGACY, 'bbb.fltwrt.com']) assert.equal((await send(host, '/api/hosts', env, forged)).status, 200, host);
  const legacy = rows.get('row:bbb');
  assert.deepEqual(reached.map((r) => r.object), ['fleet', 'fleet']);
  for (const { header } of reached) {
    assert.deepEqual(JSON.parse(String(header)), { id: legacy.id, slug: 'bbb', origin: `https://${LEGACY}` }, 'the header from outside reached the object');
  }
});

test('tenant mode: a new fleet reaches its own object, never the legacy one, and is told who its first admin is', async () => {
  const { FLEET, reached } = fleets();
  const { tenants, TENANTS } = await directoryOf(TENANT_MODE);
  const made = await tenants.create('yumi', 'Yumi@Example.com');
  assert.equal(made.ok, true);
  const row = /** @type {any} */ (made).row;
  assert.match(row.id, /^[a-z0-9]{20}$/);
  assert.equal(row.doName, `tenant:${row.id}`, 'a new fleet\'s object is named after its id, so a rename never moves it');
  assert.equal((await send('yumi.fltwrt.com', '/api/hosts', { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS })).status, 200);
  assert.deepEqual(reached.map((r) => r.object), [row.doName]);
  assert.deepEqual(JSON.parse(String(reached[0].header)), { id: row.id, slug: 'yumi', origin: 'https://yumi.fltwrt.com', firstAdmin: 'yumi@example.com' });
});

test('an address that names no fleet reaches no object, and is told the same 404 whatever the reason', async () => {
  const { FLEET, reached } = fleets();
  const { tenants, TENANTS, asked } = await directoryOf(TENANT_MODE);
  // A DELETED fleet is not on this list either: it is told so, 410, for good
  // and not only in the minute its object still answers, and reaches no
  // object. A SUSPENDED one reaches its object, which says so
  // (test/lifecycle.test.js).
  await tenants.create('gone', 'owner@example.com');
  await tenants.setStatus('gone', 'deleted');
  const env = { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS };
  const gone = await send('gone.fltwrt.com', '/api/hosts', env, { 'cf-connecting-ip': '192.0.2.200' });
  assert.equal(gone.status, 410);
  assert.deepEqual(await gone.json(), { ok: false, error: { code: 'deleted' }, text: 'This fleet was deleted.' });
  assert.equal(gone.headers.get('cache-control'), 'no-store');
  let n = 0;
  /** @type {Set<string>} */
  const bodies = new Set();
  // Not `auth.`: that is the auth host, answered without a fleet in words of
  // its own (worker/src/auth-host.js, test/auth-host.test.js). Nor `gone.`,
  // a deleted fleet, which says so above.
  for (const host of ['nobody.fltwrt.com', 'a.b.fltwrt.com', 'fltwrt.com', 'x.workers.dev', 'yumi.fltwrt.com:8443']) {
    const res = await send(host, '/healthz', env, { 'cf-connecting-ip': `192.0.2.${++n}` });
    assert.equal(res.status, 404, host);
    assert.equal(res.headers.get('cache-control'), 'no-store', host);
    bodies.add(await res.text());
  }
  assert.equal(bodies.size, 1, 'a 404 said why');
  assert.deepEqual(reached, [], 'an address that names no fleet reached an object');
  // Only the names that could be a fleet were looked up: the deleted one, and nobody.
  assert.equal(asked.n, 2);
});

test('in tenant mode the push relay\'s pages are nobody\'s: a 404 before the directory or any object, and single mode still serves them', async () => {
  // push-apn-relay proves a sender's address by reading this page there
  // (CONTRACT-T §16.5). With many fleets behind one address, whichever fleet
  // answered it would be proving an address that is not its own.
  const { FLEET, reached } = fleets();
  const { tenants, TENANTS, asked } = await directoryOf(TENANT_MODE);
  await tenants.create('yumi', 'owner@example.com');
  const env = { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS };
  const nobody = await (await send('nobody.fltwrt.com', '/healthz', env, { 'cf-connecting-ip': '192.0.2.9' })).text();
  asked.n = 0;
  for (const host of [LEGACY, 'bbb.fltwrt.com', 'yumi.fltwrt.com']) {
    for (const path of ['/.well-known/push-apn-relay', `/.well-known/push-apn-relay/${'A'.repeat(43)}`, '/.well-known/push-apn-relay/short']) {
      for (const method of ['GET', 'POST']) {
        const res = await worker.fetch(new Request(`https://${host}${path}`, { method }), env);
        assert.equal(res.status, 404, `${method} ${host}${path}`);
        assert.equal(res.headers.get('cache-control'), 'no-store', `${method} ${host}${path}`);
        assert.equal(await res.text(), nobody, 'the 404 said more than an address that names no fleet');
      }
    }
  }
  assert.deepEqual(reached, [], 'a fleet\'s object answered the relay\'s page in tenant mode');
  assert.equal(asked.n, 0, 'the directory was asked about an address for the relay\'s page');

  // Single mode, every fork: the page is the deployment's one fleet's.
  const single = fleets();
  const res = await worker.fetch(new Request(`https://${LEGACY}/.well-known/push-apn-relay/${'A'.repeat(43)}`), { ...SIGNIN, FLEET: single.FLEET });
  assert.equal(res.status, 200);
  assert.deepEqual(single.reached.map((r) => r.object), ['fleet']);
});

test('half a legacy setting is refused out loud rather than answering the legacy fleet\'s people with a 404', async () => {
  const { FLEET, reached } = fleets();
  for (const missing of ['FLEETWRIGHT_LEGACY_TENANT', 'FLEETWRIGHT_LEGACY_OBJECT']) {
    const env = { ...SIGNIN, ...TENANT_MODE, [missing]: '', FLEET, TENANTS: (await directoryOf({})).TENANTS };
    const res = await send(LEGACY, '/api/hosts', env);
    assert.equal(res.status, 503, missing);
    assert.match((await res.json()).text, /set together or not at all/);
  }
  const bad = await send(LEGACY, '/api/hosts', { ...SIGNIN, ...TENANT_MODE, FLEETWRIGHT_LEGACY_TENANT: 'ops', FLEET, TENANTS: (await directoryOf({})).TENANTS });
  assert.equal(bad.status, 503);
  assert.deepEqual(reached, []);
});

test('the Worker asks the directory about a name once a minute, not once a request', async () => {
  const { FLEET } = fleets();
  const { TENANTS, asked } = await directoryOf(TENANT_MODE);
  // A deployment of its own, so no other test's minute-old copy is read.
  const env = { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS };
  for (let i = 0; i < 5; i++) await send(LEGACY, '/api/hosts', env);
  for (let i = 0; i < 5; i++) await send('nobody-yet.fltwrt.com', '/healthz', env, { 'cf-connecting-ip': `203.0.113.${i}` });
  assert.equal(asked.n, 2);
});

test('the legacy row is made once: a rebuilt directory keeps the id its fleet\'s object already holds', async () => {
  const s = state();
  new Tenants(/** @type {any} */ (s), TENANT_MODE);
  await settle();
  const first = s.rows.get('row:bbb');
  assert.deepEqual({ ...first, id: '', createdAt: 0 }, {
    slug: 'bbb', id: '', doName: 'fleet', status: 'active', createdAt: 0, canonicalOrigin: `https://${LEGACY}`, legacyHosts: [LEGACY],
  });
  // Every deploy rebuilds the object. A new id here would make the legacy
  // fleet's object refuse every request as somebody else's.
  new Tenants(/** @type {any} */ (s), { ...TENANT_MODE, FLEETWRIGHT_LEGACY_OBJECT: 'something-else' });
  await settle();
  assert.deepEqual(s.rows.get('row:bbb'), first);
  // And a deployment that names no legacy host makes no row.
  const none = state();
  new Tenants(/** @type {any} */ (none), { FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com' });
  await settle();
  assert.equal(none.rows.size, 0);
});

test('a fleet is made only with a name it may have, a name nobody had, and a first admin named', async () => {
  const { tenants } = await directoryOf(TENANT_MODE);
  const refusals = {
    ops: 'bad_slug', ab: 'bad_slug', 'a--b': 'bad_slug', 'Yumi': 'bad_slug', 'xn--80ak6aa92e': 'bad_slug', bbb: 'taken',
  };
  for (const [slug, code] of Object.entries(refusals)) assert.equal(/** @type {any} */ (await tenants.create(slug, 'a@example.com')).code, code, slug);
  assert.equal(/** @type {any} */ (await tenants.create('yumi', 'not an address')).code, 'bad_admin');
  const first = await tenants.create('yumi', 'y@example.com');
  assert.equal(first.ok, true);
  // ASKED AGAIN for the same fleet, as the operator finishing one whose
  // making left a step undone: the same row, no second fleet. Anybody else
  // naming it is told it is taken.
  const again = /** @type {any} */ (await tenants.create('yumi', 'Y@example.com'));
  assert.deepEqual([again.ok, again.again, again.row?.id], [true, true, /** @type {any} */ (first).row.id]);
  assert.equal(/** @type {any} */ (await tenants.create('yumi', 'z@example.com')).code, 'taken');
  // A deleted fleet's name stays taken, and the fleet stays deleted.
  assert.equal((await tenants.setStatus('yumi', 'deleted')).ok, true);
  assert.equal(/** @type {any} */ (await tenants.setStatus('yumi', 'active')).code, 'deleted');
  assert.equal(/** @type {any} */ (await tenants.create('yumi', 'y@example.com')).code, 'taken');
  assert.equal(/** @type {any} */ (await tenants.setStatus('nobody', 'active')).code, 'unknown');
  assert.equal(/** @type {any} */ (await tenants.setStatus('bbb', 'paused')).code, 'bad_status');
  // A deployment holding one fleet makes none.
  const single = new Tenants(/** @type {any} */ (state()), {});
  assert.equal(/** @type {any} */ (await single.create('yumi', 'y@example.com')).code, 'not_tenant_mode');
  // Over the stub, the paths the Worker uses and nothing else.
  assert.equal((await tenants.fetch(new Request('https://directory.internal/status', { method: 'POST', body: '{"slug":"bbb","status":"suspended"}' }))).status, 200);
  assert.equal((await tenants.get('bbb'))?.status, 'suspended');
  assert.equal((await tenants.fetch(new Request('https://directory.internal/delete', { method: 'POST', body: '{"slug":"bbb"}' }))).status, 404);
});

test('an object is asked for only by a directory row, and with none there is no object', () => {
  const env = /** @type {any} */ ({ FLEET: { idFromName: (/** @type {string} */ n) => n, get: (/** @type {string} */ id) => ({ id }) } });
  assert.deepEqual(objectOf(env, /** @type {any} */ ({ doName: 'tenant:abc' })), { id: 'tenant:abc' });
  for (const row of [null, undefined, {}, { doName: '' }]) assert.throws(() => objectOf(env, /** @type {any} */ (row)), /no directory row/);
});

test('no object is named by a literal anywhere in the Worker but the directory and single mode', () => {
  // A literal object name is a fleet chosen by code rather than by the
  // directory: the one way left to serve one fleet's request from another's
  // object. The directory names itself, and singleFleet() names the object a
  // deployment with one fleet has always used; everything else is a row's.
  // The coordinator's two namespaces only: the minter and the relay are
  // other scripts, whose objects hold no fleet.
  const SRC = new URL('../worker/src/', import.meta.url);
  /** @type {string[]} */
  const found = [];
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.js'))) {
    const text = readFileSync(new URL(file, SRC), 'utf8');
    for (const m of text.matchAll(/\b(?:FLEET|TENANTS)\.idFromName\(\s*(['"`])/g)) {
      const before = text.slice(0, m.index);
      const fn = [...before.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)].pop()?.[1];
      found.push(`${file}:${fn}`);
    }
  }
  assert.deepEqual(found.sort(), ['tenants-do.js:directory', 'worker.js:singleFleet']);
});

test('the Worker never lets an answer under /api, /mcp, /oauth, /host or /install be cached, and leaves the rest alone', async () => {
  const { FLEET } = fleets();
  const { TENANTS } = await directoryOf(TENANT_MODE);
  const env = { ...SIGNIN, ...TENANT_MODE, FLEET, TENANTS };
  for (const path of ['/api/hosts', '/oauth/github/callback', '/mcp']) {
    assert.equal((await send('bbb.fltwrt.com', path, env)).headers.get('cache-control'), 'no-store', path);
  }
  assert.match(String((await send('bbb.fltwrt.com', '/privacy', env)).headers.get('cache-control')), /public/);
});

/** A fleet's object, with the storage it would have, an admin, and an email binding that keeps what it is handed. */
async function object(env = {}) {
  const s = state();
  /** @type {any[]} */
  const mail = [];
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ EMAIL: { send: async (/** @type {any} */ m) => void mail.push(m) }, FLEETWRIGHT_INVITE_FROM: 'invites@example.com', FLEETWRIGHT_INSTALL_URL: 'https://example.com/bootstrap.sh', ...env }));
  await settle();
  const { token } = await f.core.clients.issue('admin phone (admin@example.com)', { admin: true, email: 'admin@example.com' });
  /** @param {string} path @param {{ method?: string, body?: unknown, header?: string|null }} [o] */
  const ask = (path, { method = 'GET', body, header = null } = {}) =>
    f.fetch(new Request(`https://whatever.example${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(header === null ? {} : { [FLEET_HEADER]: header }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  return { f, s, mail, ask };
}

const A = { id: 'aaaaaaaaaaaaaaaaaaaa', slug: 'bbb', origin: `https://${LEGACY}` };
const B = { id: 'bbbbbbbbbbbbbbbbbbbb', slug: 'yumi', origin: 'https://yumi.fltwrt.com' };

test('a fleet\'s object becomes the fleet it is first told of, and refuses to be told it is another', async () => {
  const { f, s, ask } = await object();
  // Single mode, and tenant mode switched off again: no header is served.
  assert.equal((await ask('/api/me')).status, 200);
  assert.equal(f.tenant, null);
  assert.equal((await ask('/api/me', { header: JSON.stringify(A) })).status, 200);
  assert.deepEqual({ ...s.rows.get('tenant:self'), since: 0 }, { ...A, since: 0 });
  assert.equal(f.fleet, A.id, 'its rate limits are not keyed by its fleet');
  for (const header of [JSON.stringify(B), 'not json', JSON.stringify({ ...A, id: 'short' }), JSON.stringify({ ...A, slug: 'ops' })]) {
    const res = await ask('/api/me', { header });
    assert.equal(res.status, 500, header);
    assert.equal((await res.json()).error.code, 'wrong_fleet');
  }
  assert.equal(s.rows.get('tenant:self').id, A.id, 'being told it was another fleet changed which fleet it is');
  // A rebuilt object is still that fleet, before anybody tells it again.
  const again = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({}));
  await settle();
  assert.equal(again.fleet, A.id);
  assert.equal((await again.fetch(new Request('https://x.example/api/me', { headers: { [FLEET_HEADER]: JSON.stringify(B) } }))).status, 500);
  // The directory's row decides the name and address, so a fleet moved to
  // its own address hands that one out from then on.
  assert.equal((await ask('/api/me', { header: JSON.stringify({ ...A, origin: 'https://bbb.fltwrt.com' }) })).status, 200);
  assert.equal(s.rows.get('tenant:self').origin, 'https://bbb.fltwrt.com');
});

test('a new fleet\'s first admin is the one it was made with, never the deployment\'s', async () => {
  // FLEETWRIGHT_FIRST_ADMIN names the person for the deployment's own fleet.
  // Read in every tenant's object, it would make that person the founder of
  // every fleet on the coordinator, or its recovered admin.
  const { f, ask } = await object({ FLEETWRIGHT_FIRST_ADMIN: 'deployer@example.com' });
  await ask('/api/me', { header: JSON.stringify({ ...B, firstAdmin: 'yumi@example.com' }) });
  const deployer = await f.core.issueClient({ email: 'deployer@example.com', name: 'd' }, 'phone');
  assert.equal(/** @type {any} */ (deployer).client.admin, false, 'the deployment\'s first admin became an admin of a fleet that is not theirs');
  const yumi = await f.core.issueClient({ email: 'yumi@example.com', name: 'y' }, 'phone');
  assert.equal(/** @type {any} */ (yumi).client.admin, true);
  // The legacy fleet, made with no first admin, keeps reading the setting.
  const legacy = await object({ FLEETWRIGHT_FIRST_ADMIN: 'deployer@example.com' });
  await legacy.ask('/api/me', { header: JSON.stringify(A) });
  const recovered = await legacy.f.core.issueClient({ email: 'deployer@example.com', name: 'd' }, 'phone');
  assert.equal(/** @type {any} */ (recovered).client.admin, true);
});

test('isolation 13: an invitation names the fleet\'s own name and address, never another\'s, and never the one it was asked on', async () => {
  // A is the legacy fleet, which keeps the deployment's name as its own; B is
  // a new one, called by its slug until an admin names it, and then by that.
  const DEPLOYMENT = 'the Fleetwright fleet';
  /** @param {any} fleet @param {any} other @param {string} name @param {{ subject: string, text: string }} mail */
  const holds = (fleet, other, name, mail) => {
    const said = `${mail.subject}\n${mail.text}`;
    assert.ok(said.includes(fleet.origin), `${fleet.slug}'s invitation does not name ${fleet.origin}`);
    assert.ok(mail.subject.includes(name), `${fleet.slug}'s invitation is not in its own name: ${mail.subject}`);
    for (const wrong of [other.origin, 'https://configured.example', 'https://whatever.example', ...(name === DEPLOYMENT ? [] : [DEPLOYMENT])]) {
      assert.ok(!said.includes(wrong), `${fleet.slug}'s invitation names ${wrong}`);
    }
  };
  for (const [fleet, other] of [[A, B], [B, A]]) {
    const { ask, mail } = await object({ ...TENANT_MODE, FLEETWRIGHT_NAME: DEPLOYMENT, FLEETWRIGHT_PUBLIC_ORIGIN: 'https://configured.example' });
    const header = JSON.stringify(fleet);
    assert.equal((await ask('/api/invites', { method: 'POST', body: { email: 'friend@example.com' }, header })).status, 200);
    assert.equal(mail.length, 1);
    holds(fleet, other, fleet === A ? DEPLOYMENT : 'the yumi fleet', mail[0]);
    if (fleet === B) {
      assert.equal((await ask('/api/settings/name', { method: 'PUT', body: { name: 'Yumi’s fleet' }, header })).status, 200);
      assert.equal((await ask('/api/invites', { method: 'POST', body: { email: 'other@example.com' }, header })).status, 200);
      holds(fleet, other, 'Yumi’s fleet', mail[1]);
    }
  }
});
