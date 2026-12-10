// What each fleet keeps for itself on a coordinator that holds several, and
// what the operator may and may not do to one (CONTRACT-T §3.3, §3.4 L5,
// §4.1, §4.4, §8.4).
//
// Driven through the Worker's own front door, with a directory and a real
// object per fleet behind it, and people signed in with ID tokens from a
// stub issuer on loopback: the rules here are where routing, sign-in and the
// object's own storage meet, and each has a unit test of its own elsewhere.
// Fleet `bbb` is the legacy one, as Eli's is: it existed before there were
// several, and is reached by the address it always had. Fleet `yumi` is made
// by the directory, as the operator will make one.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/worker.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { Tenants } from '../worker/src/tenants-do.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';
import { OPERATOR_HEADER } from '../src/fleet/coordinator/operator.js';
import { maskPane } from '../src/core/mask-pane.js';
import { estimateNeurons } from '../src/fleet/coordinator/decide.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { readFileSync } from 'node:fs';

const AUDIENCE = 'tenant-settings-test';
const LEGACY = 'fleet.legacy.test';
const DOMAIN = 'fltwrt.test';
const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: DOMAIN,
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

/** The parts of DurableObjectState these objects use, over one map that lists in key order as a real one does. */
function state() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  return {
    rows,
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
 * One coordinator in tenant mode: the directory, an object per fleet made on
 * first use by its directory name, the email binding and the push relay's
 * binding keeping what they are handed.
 *
 * @param {Record<string, unknown>} [more]
 */
async function deployment(more = {}) {
  /** @type {any[]} */
  const mail = [];
  /** @type {any[]} */
  const pushed = [];
  /** @type {Map<string, { f: Fleet, s: ReturnType<typeof state> }>} */
  const objects = new Map();
  /** @type {any} */
  const env = {
    FLEETWRIGHT_AUTH_ISSUERS: issuer.url,
    FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE,
    FLEETWRIGHT_AUTH_ALLOW: '@env.test',
    FLEETWRIGHT_FIRST_ADMIN: 'eli@a.test',
    FLEETWRIGHT_NAME: 'the deployment’s fleet',
    FLEETWRIGHT_OPERATORS: 'op@ops.test, @everyone.test',
    FLEETWRIGHT_INVITE_FROM: 'invites@example.test',
    FLEETWRIGHT_PUSH: '1',
    EMAIL: { send: async (/** @type {any} */ m) => void mail.push(m) },
    PUSH: { push: async (/** @type {any} */ body) => (pushed.push(body), { ok: true, sent: body.items.length, dead: [] }) },
    ...TENANT_MODE,
    ...more,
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
          const s = state();
          const f = new Fleet(/** @type {any} */ (s), env);
          await settle();
          objects.set(name, { f, s });
        }
        return /** @type {any} */ (objects.get(name)).f.fetch(req);
      },
    }),
  };
  const yumi = /** @type {any} */ (await directory.create('yumi', 'yumi@b.test')).row;

  /** @param {string} host @param {string} path @param {{ method?: string, body?: unknown, token?: string, headers?: Record<string, string> }} [o] */
  const call = async (host, path, { method = 'GET', body, token, headers = {} } = {}) => {
    const res = await worker.fetch(new Request(`https://${host}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: res.status, body: /** @type {any} */ (await res.json().catch(() => null)) };
  };
  /** Sign `email` in at `host` as a phone does, and the credential it gets. @param {string} host @param {string} email */
  const signIn = async (host, email) => {
    const r = await call(host, '/api/session', { method: 'POST', body: { idToken: await issuer.token(email, AUDIENCE) } });
    return { ...r, token: r.body?.token ?? '' };
  };
  return { env, directory, objects, yumi, mail, pushed, call, signIn, YUMI: `yumi.${DOMAIN}` };
}

test('each fleet has its own allowlist: the legacy one starts with the deployment\'s, and nobody else\'s admits anybody', async () => {
  const d = await deployment();
  // A new fleet admits nobody on the deployment's list: only the admin it
  // was made with.
  const before = await d.signIn(d.YUMI, 'colleague@env.test');
  assert.equal(before.status, 403, 'the deployment\'s allowlist let somebody in to a fleet that is not the deployment\'s');
  assert.equal(before.body.error.code, 'not_allowed');

  const eli = await d.signIn(LEGACY, 'eli@a.test');
  assert.equal(eli.status, 200, JSON.stringify(eli.body));
  assert.equal(eli.body.client.admin, true);
  // The legacy fleet copied the deployment's list the first time it was one
  // of several, so switching modes let in everybody it let in before.
  assert.equal((await d.signIn(LEGACY, 'colleague@env.test')).status, 200);
  const seen = await d.call(LEGACY, '/api/settings', { token: eli.token });
  assert.deepEqual(seen.body.settings, { allow: ['@env.test'], name: 'the deployment’s fleet', from: 'fleet' });

  // Its admin changes it, and the environment is not read for it again.
  const set = await d.call(LEGACY, '/api/settings/allow', { method: 'PUT', token: eli.token, body: { allow: ['@a.test', 'Guest@Elsewhere.test'] } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.settings.allow, ['@a.test', 'guest@elsewhere.test']);
  assert.equal((await d.signIn(LEGACY, 'colleague@env.test')).status, 403, 'the deployment\'s list still admits people to a fleet that keeps its own');
  assert.equal((await d.signIn(LEGACY, 'friend@a.test')).status, 200);

  // Nor on the legacy fleet's own.
  for (const stranger of ['friend@a.test', 'guest@elsewhere.test', 'colleague@env.test']) {
    const r = await d.signIn(d.YUMI, stranger);
    assert.equal(r.status, 403, `${stranger} signed in to yumi`);
    assert.equal(r.body.error.code, 'not_allowed');
  }
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  assert.equal(yumi.status, 200, JSON.stringify(yumi.body));
  assert.equal(yumi.body.client.admin, true);
  assert.deepEqual((await d.call(d.YUMI, '/api/settings', { token: yumi.token })).body.settings, { allow: [], name: 'the yumi fleet', from: 'fleet' });

  // A member reads neither, and a list that is not one is refused whole.
  const friend = await d.signIn(LEGACY, 'friend@a.test');
  assert.equal((await d.call(LEGACY, '/api/settings', { token: friend.token })).status, 403);
  assert.equal((await d.call(LEGACY, '/api/settings/allow', { method: 'PUT', token: friend.token, body: { allow: ['@x.test'] } })).status, 403);
  assert.equal((await d.call(LEGACY, '/api/settings/allow', { method: 'PUT', token: eli.token, body: { allow: ['@a.test', 'not an address'] } })).status, 400);
  assert.equal((await d.call(LEGACY, '/api/settings/name', { method: 'PUT', token: eli.token, body: { name: 'x'.repeat(61) } })).status, 400);
});

test('with one fleet the deployment\'s settings are read as they always were, and changed only where they are set', async () => {
  const s = state();
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ FLEETWRIGHT_AUTH_ALLOW: '@env.test', FLEETWRIGHT_NAME: 'Ours' }));
  await settle();
  const { token } = await f.core.clients.issue('admin phone (admin@env.test)', { admin: true, email: 'admin@env.test' });
  /** @param {string} path @param {string} [method] @param {unknown} [body] */
  const ask = async (path, method = 'GET', body) => {
    const res = await f.fetch(new Request(`https://fleet.example${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, body: /** @type {any} */ (await res.json()) };
  };
  assert.deepEqual((await ask('/api/settings')).body.settings, { allow: ['@env.test'], name: 'Ours', from: 'environment' });
  const refused = await ask('/api/settings/allow', 'PUT', { allow: ['@other.test'] });
  assert.equal(refused.status, 409);
  assert.match(refused.body.text, /FLEETWRIGHT_AUTH_ALLOW/);
  assert.equal(s.rows.has('settings'), false, 'a fleet with one deployment wrote settings of its own');
});

test('GET /api/me names the fleet a device signs for, where the fleet has an id, and none where it has none', async () => {
  // Protocol 27: a device signs the fleet's id beside a box's name, so two
  // fleets' boxes called the same take each other's signatures for nothing.
  // The id is the directory's, never the request's, and in single mode there
  // is none to give (C-5).
  const d = await deployment();
  const eli = await d.signIn(LEGACY, 'eli@a.test');
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const legacyMe = (await d.call(LEGACY, '/api/me', { token: eli.token })).body;
  const yumiMe = (await d.call(d.YUMI, '/api/me', { token: yumi.token })).body;
  assert.deepEqual(yumiMe.fleet, { id: d.yumi.id, slug: 'yumi', origin: `https://${d.YUMI}` });
  assert.equal(legacyMe.fleet.slug, 'bbb');
  assert.match(legacyMe.fleet.id, /^[a-z0-9]{20}$/);
  assert.notEqual(legacyMe.fleet.id, yumiMe.fleet.id);

  const s = state();
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ FLEETWRIGHT_AUTH_ALLOW: '@env.test' }));
  await settle();
  const { token } = await f.core.clients.issue('phone (nina@env.test)', { email: 'nina@env.test' });
  const single = /** @type {any} */ (await (await f.fetch(new Request('https://fleet.example/api/me', { headers: { authorization: `Bearer ${token}` } }))).json());
  assert.equal(single.ok, true);
  assert.equal('fleet' in single, false, 'a fleet with no id was given one');
});

test('the push relay is told which fleet a notification is for, on a coordinator that holds several, and not otherwise', async () => {
  const d = await deployment();
  await d.signIn(d.YUMI, 'yumi@b.test');
  const yumi = /** @type {any} */ (d.objects.get(d.yumi.doName)).f;
  await yumi.core.registerDevice({ platform: 'ios', token: 'a1'.repeat(32) });
  const sent = await yumi.core.testPush();
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(d.pushed.length, 1);
  assert.equal(d.pushed[0].scope, d.yumi.id, 'the relay was not told which fleet');

  // One fleet: the sender is the fleet, and no scope is named.
  /** @type {any[]} */
  const single = [];
  const f = new Fleet(/** @type {any} */ (state()), /** @type {any} */ ({ FLEETWRIGHT_PUSH: '1', PUSH: { push: async (/** @type {any} */ b) => (single.push(b), { ok: true, sent: 1, dead: [] }) } }));
  await settle();
  await f.core.registerDevice({ platform: 'ios', token: 'b2'.repeat(32) });
  await f.core.testPush();
  assert.equal(single.length, 1);
  assert.equal('scope' in single[0], false);
});

test('the decision model: one fleet spending the deployment\'s ceiling leaves the next fleet refused for the ceiling, not its own budget', async () => {
  const state0 = maskPane(readFileSync(new URL('./fixtures/claude-2.1.234-trust.txt', import.meta.url), 'utf8'));
  const each = estimateNeurons(new TextEncoder().encode(state0).length);
  // Room for three decisions a day, across every fleet, and for each fleet.
  const ceiling = String(Math.floor(each * 3.5));
  // No usage in the answer, so every call stays charged at its estimate.
  const answer = { answers: { asked: { type: 'noul', noul: 0.94 }, kind: { type: 'choice', choice: 'trust', confidence: 0.81 } } };
  const d = await deployment({
    FLEETWRIGHT_DECIDE: '1',
    DECIDE_NEURONS_PER_DAY: ceiling,
    AI: { run: async () => answer },
    DECIDE_RATE_LIMIT: { limit: async () => ({ success: true }) },
  });
  await d.signIn(LEGACY, 'eli@a.test');
  await d.signIn(d.YUMI, 'yumi@b.test');
  const object = (/** @type {string} */ name) => /** @type {any} */ (d.objects.get(name)).f;
  /** A host on a fleet asking about a new session each time. @param {Fleet} f */
  const asker = (f) => {
    /** @type {any[]} */
    const replies = [];
    f.core.registry.connect('box', (/** @type {any} */ r) => replies.push(r), {});
    let n = 0;
    return async () => {
      const id = `decide-${++n}`;
      await f.core.onHostMessage('box', { v: 1, kind: 'decide', hostId: 'box', id, name: `s${n}`, hash: 'h', state: state0 });
      return replies.find((r) => r.id === id);
    };
  };
  const a = asker(object('fleet'));
  const b = asker(object(d.yumi.doName));
  for (let i = 1; i <= 3; i++) assert.equal((await a()).ok, true, `fleet bbb's decision ${i} was refused`);
  assert.equal((await a()).why, 'budget', 'fleet bbb was not stopped at its own day');
  const first = await b();
  assert.equal(first.ok, false, 'fleet yumi spent past what the deployment pays for in a day');
  assert.equal(first.why, 'ceiling');
  assert.equal(object(d.yumi.doName).core.decideLimits.snapshot().calls, 0, 'yumi\'s own day was charged for a call it was refused');
});

test('the operator: signed in on ops, sees fleets by counts and times only, and nowhere else is anybody', async () => {
  const d = await deployment();
  const OPS = `ops.${DOMAIN}`;
  const eli = await d.signIn(LEGACY, 'eli@a.test');
  await d.call(LEGACY, '/api/hosts', { token: eli.token });
  const op = await issuer.token('op@ops.test', AUDIENCE);

  const listed = await d.call(OPS, '/ops/tenants', { token: op });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.tenants.map((/** @type {any} */ t) => t.slug), ['bbb', 'yumi']);
  for (const t of listed.body.tenants) {
    assert.deepEqual(Object.keys(t).sort(), ['createdAt', 'devices', 'hosts', 'lastActivity', 'slug', 'status'], 'the list says more than §4.1 allows');
  }
  const bbb = listed.body.tenants.find((/** @type {any} */ t) => t.slug === 'bbb');
  assert.equal(bbb.hosts, 0);
  assert.equal(typeof bbb.lastActivity, 'number');
  // Not heard from: cannot tell, never none.
  assert.equal(listed.body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi').hosts, null);
  const text = JSON.stringify(listed.body);
  for (const secret of ['eli@a.test', d.yumi.id, 'yumi@b.test', d.yumi.doName]) assert.ok(!text.includes(secret), `the list names ${secret}`);

  // Nobody else is an operator: not a fleet's admin, not an address under a
  // domain written on the list, and not somebody with no sign-in.
  for (const who of ['eli@a.test', 'someone@everyone.test']) {
    const r = await d.call(OPS, '/ops/tenants', { token: await issuer.token(who, AUDIENCE) });
    assert.equal(r.status, 403, who);
    assert.equal(r.body.error.code, 'not_operator');
  }
  assert.equal((await d.call(OPS, '/ops/tenants')).status, 401);
  assert.equal((await d.call(OPS, '/api/hosts', { token: eli.token })).status, 404, 'the operator\'s host answered a fleet\'s route');

  // On a fleet's address the operator's paths are not found, whoever asks,
  // and the operator's sign-in opens nothing of the fleet's.
  for (const host of [LEGACY, d.YUMI, `bbb.${DOMAIN}`]) {
    assert.equal((await d.call(host, '/ops/tenants', { token: op })).status, 404, host);
    assert.equal((await d.call(host, '/ops/tenants/yumi/recovery-admin', { method: 'POST', token: op, body: { email: 'x@b.test' } })).status, 404, host);
    assert.equal((await d.call(host, '/api/hosts', { token: op })).status, 401, host);
  }
});

test('a recovery admin named by the operator is recorded in the fleet and told to its admins, and is made admin only by signing in', async () => {
  const d = await deployment();
  const OPS = `ops.${DOMAIN}`;
  await d.signIn(d.YUMI, 'yumi@b.test');
  const yumi = /** @type {any} */ (d.objects.get(d.yumi.doName));
  await yumi.f.core.registerDevice({ platform: 'ios', token: 'c3'.repeat(32) });

  // Not an operator: refused, and nothing written into the fleet.
  const refused = await d.call(OPS, '/ops/tenants/yumi/recovery-admin', { method: 'POST', token: await issuer.token('yumi@b.test', AUDIENCE), body: { email: 'rescue@b.test' } });
  assert.equal(refused.status, 403);
  assert.equal([...yumi.s.rows.keys()].some((k) => k.startsWith('opaudit:')), false);

  const op = await issuer.token('op@ops.test', AUDIENCE);
  const named = await d.call(OPS, '/ops/tenants/yumi/recovery-admin', { method: 'POST', token: op, body: { email: 'Rescue@B.test' } });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  const rows = [...yumi.s.rows].filter(([k]) => k.startsWith('opaudit:')).map(([, v]) => v);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], at: 0 }, { seq: 1, at: 0, operator: 'op@ops.test', level: null, route: 'recovery-admin', target: 'rescue@b.test', result: 'named' });
  assert.equal(d.pushed.length, 1, 'the fleet\'s admins were not told');
  assert.match(d.pushed[0].items[0].apns.payload.aps.alert.body, /op@ops\.test.*rescue@b\.test/);
  // The legacy fleet heard nothing of it.
  const legacy = d.objects.get('fleet');
  assert.ok(!legacy || ![...legacy.s.rows.keys()].some((k) => k.startsWith('opaudit:')));

  // The operator is nobody in the fleet; the person named is an admin once
  // they sign in through a real issuer, and not before.
  assert.equal(yumi.f.core.clients.emailHasAdmin('rescue@b.test'), false);
  const rescue = await d.signIn(d.YUMI, 'rescue@b.test');
  assert.equal(rescue.status, 200, JSON.stringify(rescue.body));
  assert.equal(rescue.body.client.admin, true);
  assert.equal((await d.signIn(d.YUMI, 'op@ops.test')).status, 403);

  // A fleet that does not exist is not found.
  assert.equal((await d.call(OPS, '/ops/tenants/nobody/recovery-admin', { method: 'POST', token: op, body: { email: 'x@b.test' } })).status, 404);
});

test('a request from outside cannot claim to be the operator', async () => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const forged = { [OPERATOR_HEADER]: JSON.stringify({ email: 'op@ops.test' }), [FLEET_HEADER]: 'ignored' };
  const r = await d.call(d.YUMI, '/ops/recovery-admin', { method: 'POST', token: yumi.token, headers: forged, body: { email: 'mallory@evil.test' } });
  assert.equal(r.status, 404);
  const object = /** @type {any} */ (d.objects.get(d.yumi.doName));
  assert.equal(object.f.recoveryAdmin, null);
  // And the header is gone before the object sees any request, whatever route it rides.
  assert.equal((await d.call(d.YUMI, '/api/me', { token: yumi.token, headers: forged })).status, 200);
});
