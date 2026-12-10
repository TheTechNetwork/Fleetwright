// Who may send, both ways in. Over HTTPS a sender is its secret, proved
// against a hash; through the binding it is the name in the calling Worker's
// props and nothing the caller can put in a body; and either way a sender
// sends for one app.
//
//   npm test -- test/auth.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { admit, register } from '../src/state.js';
import { iosItem, memoryStorage, relay, withProviders } from './support/relay.mjs';

const push = (/** @type {string} */ token) => ({ app: 'fleetwright', items: [iosItem(token)] });

test('a sender is its secret: a wrong one, a missing one or a forgotten one is refused', async () => {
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

test('an app nobody registered is refused as unknown, to senders and registrations alike', async () => {
  const r = relay();
  const { bearer } = await r.register();
  assert.equal((await r.call('POST', '/v1/push', { ...push('t'), app: 'nobody' }, { bearer })).body.error.code, 'unknown_app');
  assert.equal((await r.call('POST', '/v1/senders', { app: 'nobody' })).body.error.code, 'unknown_app');
});

test('Fleetwright takes no new senders over HTTPS, and a refused registration keeps and counts nothing', async () => {
  // apps.json says `invite` from 10 December 2026 until invites ship (v2).
  // The senders it already has, and the binding, are untouched: the rest of
  // these tests send with them.
  const r = relay();
  const refused = await r.call('POST', '/v1/senders', { app: 'fleetwright' });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, 'registration_closed');
  assert.deepEqual([...r.storage.rows.keys()], [], 'a refused registration left a row');
});

test('the binding\'s sender is the one its props name, and only one apps.json lists for the app', async () => {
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

test('a binding sender has no secret, so it cannot be used over HTTPS', async () => {
  const r = relay();
  const got = await r.call('POST', '/v1/push', push('t'), { bearer: 'fltwrt-central.' });
  assert.equal(got.status, 401);
});
