// The caps: per sender, and per (sender, scope) so one tenant of a shared
// sender cannot spend the others' allowance. A call over either is refused
// whole and told the cap and when it resets; a window that turns starts the
// count again by overwriting it.
//
//   npm test -- test/caps.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { APPS } from '../src/apps.js';
import { APP_CEILING, LIMITS, MAX_ITEMS, WINDOW } from '../src/limits.js';
import { admit, register } from '../src/state.js';
import { activityItem, credentials, iosItem, keyPair, memoryStorage, mint, proof, relay, withApp, withProviders } from './support/relay.mjs';

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const DOMAIN = 'fleet.example.org';
const page = (/** @type {number} */ n, /** @type {(t: string) => any} */ make = iosItem) => Array.from({ length: n }, (_, i) => make(`t${i}`));

test('a sender over its cap is refused and told the cap and when it resets, and another sender is not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON + 15 * 60_000 });
  const r = relay();
  const a = await r.register();
  const b = await r.register();
  await withProviders(async () => {
    for (let i = 0; i < LIMITS.push.max / MAX_ITEMS; i++) {
      assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(MAX_ITEMS) }, { bearer: a.bearer })).status, 200);
    }
    const over = await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(1) }, { bearer: a.bearer });
    assert.equal(over.status, 429);
    assert.deepEqual({ ...over.body, error: { ...over.body.error, text: '' } }, { ok: false, limited: true, limit: 600, resetAt: NOON + WINDOW, error: { code: 'limited', text: '' } });
    assert.equal(over.body.error.text, 'This sender is over the relay\'s cap of 600 notifications an hour. It resets at 2026-12-10T13:00:00.000Z.');
    assert.equal(over.headers.get('retry-after'), String(45 * 60));
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(1) }, { bearer: b.bearer })).status, 200, 'another sender paid for it');
    // The window turns, and the counter is overwritten rather than added to.
    t.mock.timers.setTime(NOON + WINDOW);
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(1) }, { bearer: a.bearer })).status, 200);
    assert.deepEqual(r.storage.rows.get(`n:push:${a.sender}`), { window: NOON + WINDOW, used: 1 });
  });
});

test('a fleet behind the binding sender may spend apps.json\'s per-scope cap, past LIMITS, and is refused whole after it; another fleet\'s count is its own', async (t) => {
  // In tenant mode every fleet behind the central coordinator is a scope of
  // its one sender, so LIMITS' 600 would be the owner's own fleet's ceiling
  // there. The owner set it in apps.json on 2026-12-10 (apps.js, `BindingCaps`).
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const caps = APPS.get('fleetwright')?.bindingSenders['fltwrt-central'];
  assert.deepEqual(caps?.scope, { push: 6000, activity: 12000 }, 'the owner\'s per-fleet cap for fltwrt-central');
  const r = relay();
  const central = r.binding();
  // Filled at the binding sender's own object, where the counting is, to one
  // short of the cap: 6,000 deliveries is a slow way to say a number.
  const own = /** @type {any} */ (r.env.RELAY.get('binding:fltwrt-central'));
  const rows = () => r.objects.get('binding:fltwrt-central')?.storage.rows;
  assert.deepEqual(await own.admit({ auth: { kind: 'binding', sender: 'fltwrt-central', caps }, app: 'fleetwright', scope: 'bbb', push: 5999, activity: 11999 }), { ok: true });
  await withProviders(async () => {
    assert.deepEqual(await central.push({ app: 'fleetwright', scope: 'bbb', items: [iosItem('t'), activityItem('u')] }), { ok: true, sent: 2, dead: [] }, 'the 6,000th notification of the hour');
    const over = /** @type {any} */ (await central.push({ app: 'fleetwright', scope: 'bbb', items: page(1) }));
    assert.equal(over.limited, true);
    assert.equal(over.limit, 6000);
    assert.match(over.error.text, /^Scope bbb of this sender is over the relay's cap of 6000 notifications an hour/);
    const updates = /** @type {any} */ (await central.push({ app: 'fleetwright', scope: 'bbb', items: page(1, activityItem) }));
    assert.equal(updates.limit, 12000);
    assert.match(updates.error.text, /^Scope bbb of this sender is over the relay's cap of 12000 Live Activity updates an hour/);
    // Refused whole: the sender's own counter did not move for the refused calls.
    assert.deepEqual(rows()?.get('n:push:fltwrt-central'), { window: NOON, used: 6000 });
    assert.deepEqual(await central.push({ app: 'fleetwright', scope: 'yumi', items: page(1) }), { ok: true, sent: 1, dead: [] }, 'one tenant spent another\'s');
    // With no scope, only the sender's own cap applies, and it is apps.json's.
    assert.deepEqual(await central.push({ app: 'fleetwright', items: page(1) }), { ok: true, sent: 1, dead: [] });
  });
});

test('the binding sender\'s own cap still holds across all of its fleets together', async () => {
  // Four fleets at 6,000 each would be 24,000; the sender has 20,000.
  const store = memoryStorage();
  const caps = /** @type {import('../src/apps.js').BindingCaps} */ (APPS.get('fleetwright')?.bindingSenders['fltwrt-central']);
  const auth = /** @type {const} */ ({ kind: 'binding', sender: 'fltwrt-central', caps });
  for (const scope of ['a', 'b', 'c']) assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope, push: 6000, activity: 0 }, NOON), { ok: true }, scope);
  assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope: 'd', push: 2000, activity: 0 }, NOON), { ok: true });
  const over = await admit(store, { auth, app: 'fleetwright', scope: 'd', push: 1, activity: 0 }, NOON);
  assert.deepEqual(over, { ok: false, code: 'limited', kind: 'push', cap: 'sender', limit: 20000, resetAt: NOON + WINDOW });
});

test('a binding sender with no per-scope cap in apps.json holds each scope to LIMITS', async () => {
  // The default stays the default: only an entry that names `scope` changes it.
  const store = memoryStorage();
  const auth = /** @type {const} */ ({ kind: 'binding', sender: 'other-central', caps: { push: 20000, activity: 40000 } });
  assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope: 'bbb', push: LIMITS.push.max, activity: LIMITS.activity.max }, NOON), { ok: true });
  assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope: 'bbb', push: 1, activity: 0 }, NOON),
    { ok: false, code: 'limited', kind: 'push', cap: 'scope', limit: LIMITS.push.max, resetAt: NOON + WINDOW });
  assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope: 'bbb', push: 0, activity: 1 }, NOON),
    { ok: false, code: 'limited', kind: 'activity', cap: 'scope', limit: LIMITS.activity.max, resetAt: NOON + WINDOW });
});

test('Live Activity updates are counted against their own cap, not the notifications\'', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const { bearer, sender } = await r.register();
  await withProviders(async () => {
    for (let i = 0; i < LIMITS.push.max / MAX_ITEMS; i++) await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(MAX_ITEMS) }, { bearer });
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(1) }, { bearer })).status, 429);
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(MAX_ITEMS, activityItem) }, { bearer })).status, 200, 'an update was refused for the notifications\' cap');
    // A call mixing both is refused whole when either kind is over.
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: [...page(1), ...page(1, activityItem)] }, { bearer })).status, 429);
    assert.deepEqual(r.storage.rows.get(`n:activity:${sender}`), { window: NOON, used: MAX_ITEMS });
  });
});

test('a binding sender\'s caps are the ones apps.json gives it', async () => {
  // At the object, because 20,000 deliveries is a slow way to say a number.
  const store = memoryStorage();
  const auth = /** @type {const} */ ({ kind: 'binding', sender: 'fltwrt-central', caps: { push: 20000, activity: 40000 } });
  assert.deepEqual(await admit(store, { auth, app: 'fleetwright', scope: null, push: 20000, activity: 40000 }, NOON), { ok: true });
  const over = await admit(store, { auth, app: 'fleetwright', scope: null, push: 1, activity: 0 }, NOON);
  assert.deepEqual(over, { ok: false, code: 'limited', kind: 'push', cap: 'sender', limit: 20000, resetAt: NOON + WINDOW });
});

test('a binding sender is counted in an object of its own, which the shared object\'s traffic never reaches', async () => {
  // So a flood at the HTTPS entrypoint, or one looping sender, cannot stop
  // the central coordinator: its calls never wait on the shared object.
  const r = relay();
  await withProviders(async () => {
    assert.deepEqual(await r.binding().push({ app: 'fleetwright', scope: 'bbb', items: page(1) }), { ok: true, sent: 1, dead: [] });
  });
  assert.deepEqual(r.calls.filter(([name]) => name === 'relay'), [], 'the binding call reached the shared object');
  assert.ok(![...r.storage.rows.keys()].some((k) => k.includes('fltwrt-central')), 'the binding sender is counted in the shared object');
  const own = r.objects.get('binding:fltwrt-central');
  assert.deepEqual([...(own?.storage.rows.keys() ?? [])].filter((k) => k.startsWith('n:')).sort(), ['n:push:fltwrt-central', 'n:push:fltwrt-central:bbb']);
});

test('a refused call writes nothing, not even the sweep\'s', async () => {
  // A sender looping over its cap would otherwise pay for its refusals in
  // writes to the object every sender shares.
  const store = memoryStorage();
  const auth = /** @type {const} */ ({ kind: 'binding', sender: 'looping', caps: { push: 600, activity: 1200 } });
  await admit(store, { auth, app: 'fleetwright', scope: 'last-hour', push: 1, activity: 0 }, NOON - WINDOW);
  const before = structuredClone(store.rows);
  const over = await admit(store, { auth, app: 'fleetwright', scope: null, push: 601, activity: 0 }, NOON);
  assert.equal(over.ok, false);
  assert.deepEqual(store.rows, before);
});

test('every secret sender of an app together has an hourly ceiling, so registering many does not multiply the cap', async (t) => {
  // Where registering is open, one actor with many senders would otherwise
  // have many senders' caps. The ceiling is the app's, shared by all of them.
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const ceiling = APP_CEILING.push;
  // Filled at the object, where the counting is: 12,000 deliveries is a slow way to say a number.
  for (let i = 0; i < ceiling / LIMITS.push.max; i++) {
    const s = /** @type {any} */ (await register(r.storage, 'fleetwright', NOON));
    assert.deepEqual(await admit(r.storage, { auth: { kind: 'secret', sender: s.sender, secret: s.secret }, app: 'fleetwright', scope: null, push: LIMITS.push.max, activity: 0 }, NOON), { ok: true });
  }
  const late = await r.register();
  const over = await r.call('POST', '/v1/push', { app: 'fleetwright', items: page(1) }, { bearer: late.bearer });
  assert.equal(over.status, 429);
  assert.equal(over.body.limit, ceiling);
  assert.equal(over.body.error.text, `Every sender of this app together is over the relay's cap of ${ceiling} notifications an hour. It resets at 2026-12-10T13:00:00.000Z.`);
  assert.equal(r.storage.rows.has(`n:push:${late.sender}`), false, 'the refused call was counted against its sender');
  // The central coordinator's binding is not one of them.
  await withProviders(async () => {
    assert.deepEqual(await r.binding().push({ app: 'fleetwright', items: page(1) }), { ok: true, sent: 1, dead: [] });
  });
});

test('a public invite replayed spends only its own registrations begun: registering stays open for every other invite', async (t) => {
  // The invite is printed in a public Actions run and the key it names is on
  // a public page, so beginning a registration needs nothing secret. A replay
  // may cost that one invite its few an hour, and nobody else anything.
  t.mock.timers.enable({ apis: ['Date'], now: NOON + 30 * 60_000 });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  const begin = (/** @type {string} */ invite, /** @type {string} */ key) => r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key, domain: DOMAIN });
  const victim = await keyPair();
  const { invite } = await mint(owner, { key: victim.public, domain: DOMAIN });
  for (let i = 0; i < LIMITS.registerInvite.max; i++) assert.equal((await begin(invite, victim.public)).status, 202);
  for (let i = 0; i < LIMITS.register.max; i++) {
    const over = await begin(invite, victim.public);
    assert.equal(over.status, 429, `replay ${i}`);
    assert.match(over.body.error.text, /^This invite is over the relay's cap of 3 registrations begun an hour/);
  }
  assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('p:')).length, LIMITS.registerInvite.max, 'a replay kept a row');

  const other = await keyPair();
  const { invite: theirs } = await mint(owner, { key: other.public, domain: DOMAIN });
  assert.equal((await begin(theirs, other.public)).status, 202, 'one public invite closed registering for everybody');
  t.mock.timers.setTime(NOON + WINDOW);
  assert.equal((await begin(invite, victim.public)).status, 202, 'the invite was refused after its hour turned');
});

test('senders made are capped across everybody, counted when a registration finishes, and a refused one stays pending', async (t) => {
  // Counted where only the invited key's holder gets: after its proof. An
  // owner who minted many invites, or a leaked owner key, still makes at
  // most this many senders an hour.
  t.mock.timers.enable({ apis: ['Date'], now: NOON + 55 * 60_000 });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  withApp(t, { id: 'other-app', ios: { bundle: 'com.example.other', apnsEnvironment: 'production' }, senders: 'invite' });
  await withProviders(async (seen) => {
    for (let i = 0; i < LIMITS.register.max; i++) await r.registerV2(owner, seen, { app: 'other-app' });
    const key = await keyPair();
    const { invite } = await mint(owner, { app: 'other-app', key: key.public });
    const begun = await r.call('POST', '/v2/senders', { app: 'other-app', invite, key: key.public });
    assert.equal(begun.status, 202, 'beginning was capped across everybody');
    const verify = async () => r.call('POST', '/v2/senders/verify', await proof(key, { app: 'other-app', challenge: begun.body.challenge, invite }));
    const over = await verify();
    assert.equal(over.status, 429, JSON.stringify(over.body));
    assert.match(over.body.error.text, /^Registering is over the relay's cap of 100 new senders an hour/);
    assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('s:')).length, LIMITS.register.max, 'a refused registration made a sender');
    assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('i:')).length, LIMITS.register.max, 'a refused registration used its invite');
    // The hour turns inside the challenge's ten minutes: the same one finishes.
    t.mock.timers.setTime(NOON + WINDOW);
    assert.equal((await verify()).status, 201);
  });
});
