// Who may send, both ways in. Over HTTPS a v1 sender is its secret, proved
// against a hash, until its app's v1Until (a v2 sender's signature is
// signed.test.js); through the binding it is the name in the calling
// Worker's props and nothing the caller can put in a body; and every way a
// sender sends for one app.
//
//   npm test -- test/auth.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { admit, register } from '../src/state.js';
import { APPS } from '../src/apps.js';
import { anywhere, credentials, iosItem, keyPair, memoryStorage, relay, withProviders, V1_OPEN } from './support/relay.mjs';

const push = (/** @type {string} */ token) => ({ app: 'fleetwright', items: [iosItem(token)] });

test('a sender is its secret: a wrong one, a missing one or a forgotten one is refused', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const { sender, secret, bearer } = await r.register();
  assert.ok(![...r.storage.rows.values()].some((row) => JSON.stringify(row).includes(secret)), 'the secret is kept as it was given');
  await withProviders(async (seen) => {
    for (const wrong of [undefined, `${sender}.${'A'.repeat(43)}`, `${'B'.repeat(22)}.${secret}`, sender, `${sender}.${secret}x`]) {
      const got = await r.call('POST', '/v1/push', push('t'), wrong === undefined ? {} : { bearer: wrong });
      assert.equal(got.status, 401, String(wrong));
      assert.equal(got.body.error.code, 'unauthorised');
    }
    assert.equal((await r.call('POST', '/v1/push', push('t'), { bearer })).status, 200);
    assert.equal(seen.apns.length, 1, 'a refused sender reached Apple');
  });
  assert.equal((await r.call('DELETE', '/v1/senders/self', undefined, { bearer })).status, 200);
  assert.equal((await r.call('POST', '/v1/push', push('t'), { bearer })).status, 401, 'a forgotten sender still sends');
  assert.equal((await r.call('DELETE', '/v1/senders/self', undefined, { bearer })).status, 401);
});

test('a sender for one app naming another is refused, and nothing is counted', async () => {
  // Through the object itself: apps.json has one app, and this is the check
  // that holds a sender to it whichever apps there are.
  const store = memoryStorage();
  const now = Date.UTC(2026, 11, 10, 12);
  const made = /** @type {any} */ (await register(store, 'another-app', now));
  const before = new Map(store.rows);
  const verdict = await admit(store, { auth: { kind: 'secret', sender: made.sender, secret: made.secret }, app: 'fleetwright', scope: null, push: 1, activity: 0 }, now);
  assert.deepEqual(verdict, { ok: false, code: 'app_mismatch' });
  assert.deepEqual(store.rows, before);
  assert.deepEqual(await admit(store, { auth: { kind: 'secret', sender: made.sender, secret: made.secret }, app: 'another-app', scope: null, push: 1, activity: 0 }, now), { ok: true });
});

test('an app nobody registered is refused as unknown, to senders and registrations alike', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const { bearer } = await r.register();
  assert.equal((await r.call('POST', '/v1/push', { ...push('t'), app: 'nobody' }, { bearer })).body.error.code, 'unknown_app');
  assert.equal((await r.call('POST', '/v1/senders', { app: 'nobody' })).body.error.code, 'unknown_app');
});

test('the binding\'s sender is the one its props name, and only one apps.json lists for the app', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  await withProviders(async (seen) => {
    assert.deepEqual(await r.binding().push({ ...push('t'), scope: 'bbb' }), { ok: true, sent: 1, dead: [] });
    // A body cannot name a sender: props are the only place one comes from.
    const claimed = /** @type {any} */ (await r.binding({}).push({ ...push('t'), sender: 'fltwrt-central' }));
    assert.equal(claimed.error.code, 'unauthorised', 'a sender was taken from the body');
    for (const props of [null, {}, { sender: '' }, { sender: 42 }]) {
      assert.equal(/** @type {any} */ (await r.binding(props).push(push('t'))).error.code, 'unauthorised', JSON.stringify(props));
    }
    // Named in props, and not listed under the app's bindingSenders.
    assert.equal(/** @type {any} */ (await r.binding({ sender: 'some-other-worker' }).push(push('t'))).error.code, 'unauthorised');
    // A registered sender's id is not a binding sender either.
    const { sender } = await r.register();
    assert.equal(/** @type {any} */ (await r.binding({ sender }).push(push('t'))).error.code, 'unauthorised');
    assert.equal(seen.apns.length, 1, 'a refused binding call reached Apple');
  });
});

test('a binding sender has no secret, so it cannot be used over HTTPS', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const got = await r.call('POST', '/v1/push', push('t'), { bearer: 'fltwrt-central.' });
  assert.equal(got.status, 401);
});

test('v1 takes no new senders for Fleetwright, and a refused registration keeps and counts nothing: a sender now needs an owner\'s invite', async (t) => {
  // Closed since 10 December 2026, before v2 shipped. The senders it already
  // has, and the binding, are untouched: the rest of these tests send with them.
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const got = await r.call('POST', '/v1/senders', { app: 'fleetwright' });
  assert.equal(got.status, 403);
  assert.equal(got.body.error.code, 'registration_closed');
  assert.deepEqual([...r.storage.rows.keys()], []);
});

test('from the app\'s v1Until, v1 is answered 410 and the next sweep deletes v1 senders, secret hashes and all, and no v2 sender', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  const until = Date.parse(`${APPS.get('fleetwright')?.v1Until}T00:00:00Z`);
  const shared = /** @type {any} */ (r.objects.get('relay')?.object);
  await withProviders(async (seen) => {
    const v1 = await r.register();
    const v2 = await r.registerV2(owner, seen);
    t.mock.timers.setTime(until - 1);
    assert.equal((await r.call('POST', '/v1/push', push('t'), { bearer: v1.bearer })).status, 200, 'v1 closed before its day');
    t.mock.timers.setTime(until);
    for (const [method, path, body] of /** @type {const} */ ([['POST', '/v1/push', push('t')], ['DELETE', '/v1/senders/self', undefined]])) {
      const got = await r.call(method, path, body, { bearer: v1.bearer });
      assert.equal(got.status, 410, `${method} ${path}`);
      assert.equal(got.body.error.code, 'version_retired');
      assert.match(got.body.error.text, /docs\/push\.md/);
    }
    assert.equal(seen.apns.length, 1);
    await shared.alarm();
    assert.equal(r.storage.rows.has(`s:${v1.sender}`), false, 'a v1 sender outlived v1');
    assert.ok(![...r.storage.rows.values()].some((row) => row?.secret), 'a secret hash outlived v1');
    assert.equal((await r.signed(v2, 'POST', '/v2/push', push('t'))).status, 200, 'the sweep took a v2 sender with it');
  });
});

test('GET /v2/status counts senders of each version after the sweep, names the owner key and the last day v1 was used, and nothing about any sender', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  const before = await r.call('GET', '/v2/status');
  assert.deepEqual(before.body, { ok: true, invites: owner.kid, senders: null, v1: { until: APPS.get('fleetwright')?.v1Until, lastUsedDay: null }, countedAt: null }, 'counts were reported before anything counted them');
  await withProviders(async (seen) => {
    const v1 = await r.register();
    await r.register();
    const v2 = await r.registerV2(owner, seen);
    assert.equal((await r.call('POST', '/v1/push', push('t'), { bearer: v1.bearer })).status, 200);
    await /** @type {any} */ (r.objects.get('relay')?.object).alarm();
    const got = await r.call('GET', '/v2/status');
    assert.deepEqual(got.body, { ok: true, invites: owner.kid, senders: { v1: 2, v2: 1 }, v1: { until: APPS.get('fleetwright')?.v1Until, lastUsedDay: '2026-12-10' }, countedAt: V1_OPEN });
    for (const secret of [v1.sender, v2.sender, v2.key.public, 'fleet.example.org']) assert.doesNotMatch(JSON.stringify(got.body), anywhere(secret), secret);
  });
  assert.equal((await relay().call('GET', '/v2/status')).body.invites, null, 'invites off was not said');
});

test('GET /v2/status is answered from the cache for its minute, so a stranger asking over and over asks the shared object once', async (t) => {
  // The Cache API stood in where workerd has it: a response kept by URL. How
  // long it is kept is the platform's, from the reply's max-age.
  /** @type {Map<string, Response>} */
  const kept = new Map();
  const had = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        match: async (/** @type {Request} */ req) => kept.get(req.url)?.clone(),
        put: async (/** @type {Request} */ req, /** @type {Response} */ res) => void kept.set(req.url, res),
      },
    },
  });
  t.after(() => (had ? Object.defineProperty(globalThis, 'caches', had) : delete (/** @type {any} */ (globalThis)).caches));
  const r = relay();
  const answers = [];
  for (let i = 0; i < 20; i++) answers.push(await r.call('GET', '/v2/status', undefined, { headers: { 'x-attempt': String(i) } }));
  assert.ok(answers.every((a) => a.status === 200 && a.body.ok === true));
  assert.equal(r.calls.filter(([, method]) => method === 'status').length, 1, 'every request asked the shared object');
  assert.equal(kept.get('https://push.test/v2/status')?.headers.get('cache-control'), 'public, max-age=60');
});
