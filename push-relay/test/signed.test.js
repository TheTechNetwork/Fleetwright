// A v2 sender signs every request, and nothing else proves it: not a secret,
// not a copy of a request it made before, not its signature over another
// body, path, method, host or time. Through the real Worker and the real
// shared object.
//
//   npm test -- test/signed.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { APPS } from '../src/apps.js';
import { LIMITS, MAX_ITEMS } from '../src/limits.js';
import { credentials, iosItem, keyPair, relay, signRequest, withApp, withProviders } from './support/relay.mjs';

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const push = (/** @type {string} */ token, /** @type {Record<string, unknown>} */ more = {}) => ({ app: 'fleetwright', items: [iosItem(token)], ...more });

async function setUp() {
  const owner = await keyPair();
  return { owner, r: relay(credentials({ RELAY_INVITE_KEY: owner.public })) };
}

test('a signed push is delivered once: the same request again, or one five minutes old, is refused', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const nonce = 'N'.repeat(22);
    assert.deepEqual((await r.signed(a, 'POST', '/v2/push', push('t1'), { nonce })).body, { ok: true, sent: 1, dead: [] });
    const again = await r.signed(a, 'POST', '/v2/push', push('t1'), { nonce });
    assert.equal(again.status, 401);
    assert.equal(again.body.error.code, 'replayed');
    const old = await r.signed(a, 'POST', '/v2/push', push('t2'), { ts: NOON - 301_000 });
    assert.equal(old.status, 401);
    assert.equal(old.body.error.code, 'stale');
    const ahead = await r.signed(a, 'POST', '/v2/push', push('t2'), { ts: NOON + 301_000 });
    assert.equal(ahead.body.error.code, 'stale');
    assert.deepEqual(seen.apns.map((/** @type {any} */ x) => x.token), ['t1']);
  });
});

test('a signature covers the exact body, the scope in it, the path, the method and this relay\'s host', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const sent = JSON.stringify(push('t', { scope: 'bbb' }));
    /** Signed for `sent` on /v2/push at push.test, then sent as `opts` say. */
    const altered = async (/** @type {{ bytes?: string, method?: string, path?: string, origin?: string }} */ opts) => {
      const header = await signRequest(a, 'POST', '/v2/push', sent);
      return r.call(opts.method ?? 'POST', opts.path ?? '/v2/push', undefined, {
        headers: { authorization: header, 'content-type': 'application/json' },
        ...(opts.method === 'DELETE' ? {} : { raw: opts.bytes ?? sent }),
        origin: opts.origin,
      });
    };
    const cases = {
      'one byte of the body changed': { bytes: sent.replace('"t"', '"u"') },
      'the same JSON written again': { bytes: JSON.stringify(JSON.parse(sent), null, 1) },
      'the scope changed after signing': { bytes: sent.replace('"bbb"', '"ccc"') },
      'sent to another relay': { origin: 'https://push.elsewhere.example.net' },
      'a push signature presented to forget the sender': { method: 'DELETE', path: '/v2/senders/self' },
    };
    for (const [name, opts] of Object.entries(cases)) {
      const got = await altered(opts);
      assert.equal(got.status, 401, name);
      assert.equal(got.body.error.code, 'unauthorised', name);
    }
    assert.ok(r.storage.rows.has(`s:${a.sender}`), 'a refused request forgot the sender');
    assert.equal(seen.apns.length, 0, 'a refused request reached Apple');
    assert.equal((await altered({})).status, 200, 'the request as signed was refused, so the cases above proved nothing');
  });
});

test('a v2 path takes no query string, and no bearer secret: a v1 sender\'s works only on v1', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const query = await r.signed(a, 'POST', '/v2/push?x=1', push('t'));
    assert.equal(query.status, 400);
    assert.equal(query.body.error.code, 'invalid_request');
    const v1 = await r.register();
    const bearer = await r.call('POST', '/v2/push', push('t'), { bearer: v1.bearer });
    assert.equal(bearer.status, 401);
    assert.match(bearer.body.error.text, /v2 senders sign/);
    assert.equal((await r.call('POST', '/v2/push', push('t'))).status, 401, 'no authorization at all');
    assert.equal(seen.apns.length, 0);
    assert.equal((await r.call('POST', '/v1/push', push('t'), { bearer: v1.bearer })).status, 200, 'the v1 sender does not work on v1 either, so this proved nothing');
  });
});

test('a key the owner lists in revokedKeys is refused from then on', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('t'))).status, 200);
    const fleetwright = /** @type {any} */ (APPS.get('fleetwright'));
    withApp(t, { ...fleetwright, ios: { ...fleetwright.ios }, android: { ...fleetwright.android }, bindingSenders: { ...fleetwright.bindingSenders }, revokedKeys: [a.key.public] });
    const got = await r.signed(a, 'POST', '/v2/push', push('t'));
    assert.equal(got.status, 401);
    assert.equal(got.body.error.code, 'revoked');
    assert.equal(seen.apns.length, 1);
  });
});

test('a forged signature uses up nothing: the genuine request with the same nonce is still delivered', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const nonce = 'F'.repeat(22);
    const forged = await r.signed(a, 'POST', '/v2/push', push('t'), { nonce, signature: 'A'.repeat(86) });
    assert.equal(forged.body.error.code, 'unauthorised');
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('t'), { nonce })).status, 200);
  });
});

test('a sender the relay has no row for is told unknown_sender, and nothing else is: a bad header, a bad signature or a v1 id signed are unauthorised', async (t) => {
  // A coordinator forgets its sender id on unknown_sender and registers
  // again; on unauthorised it must not, since anybody can send a request
  // with its id and a wrong signature. So the two are never the same code.
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const v1 = await r.register();
    const unauthorised = {
      'a signature that does not verify': await r.signed(a, 'POST', '/v2/push', push('t'), { signature: 'A'.repeat(86) }),
      'a header that does not parse': await r.call('POST', '/v2/push', push('t'), { headers: { authorization: `Signed ${a.sender}.nonsense` } }),
      'a v1 sender\'s id, signed': await r.signed({ sender: v1.sender, key: a.key }, 'POST', '/v2/push', push('t')),
    };
    for (const [name, got] of Object.entries(unauthorised)) {
      assert.equal(got.status, 401, name);
      assert.equal(got.body.error.code, 'unauthorised', name);
    }
    const never = { sender: 'Z'.repeat(22), key: a.key };
    for (const [method, path, body] of /** @type {const} */ ([['POST', '/v2/push', push('t')], ['DELETE', '/v2/senders/self', undefined]])) {
      const got = await r.signed(never, method, path, body);
      assert.equal(got.status, 401, `${method} ${path}`);
      assert.equal(got.body.error.code, 'unknown_sender', `${method} ${path}`);
    }
    // Forgotten, as after 180 days unused: the same answer.
    assert.equal((await r.signed(a, 'DELETE', '/v2/senders/self')).status, 200);
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('t'))).body.error.code, 'unknown_sender');
    assert.equal(seen.apns.length, 0);
  });
});

test('a request a cap refused is remembered, so it cannot be sent again once the hour turns', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON + 58 * 60_000 });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    const page = { app: 'fleetwright', items: Array.from({ length: MAX_ITEMS }, (_, i) => iosItem(`t${i}`)) };
    for (let i = 0; i < LIMITS.push.max / MAX_ITEMS; i++) assert.equal((await r.signed(a, 'POST', '/v2/push', page)).status, 200);
    const nonce = 'R'.repeat(22);
    const ts = Date.now();
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('late'), { nonce, ts })).status, 429);
    // Three minutes later the hour has turned, and the request is still inside its five.
    t.mock.timers.setTime(NOON + 61 * 60_000);
    const replayed = await r.signed(a, 'POST', '/v2/push', push('late'), { nonce, ts });
    assert.equal(replayed.body.error.code, 'replayed');
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('late'))).status, 200, 'the sender itself was still refused');
  });
});

test('a sender forgets itself with a signed DELETE, and a copy of that request cannot be used again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('t'))).status, 200);
    const header = await signRequest(a, 'DELETE', '/v2/senders/self', '');
    const gone = await r.call('DELETE', '/v2/senders/self', undefined, { headers: { authorization: header } });
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.ok(![...r.storage.rows.keys()].some((k) => k.includes(a.sender)), [...r.storage.rows.keys()].join(', '));
    assert.equal((await r.signed(a, 'POST', '/v2/push', push('t'))).status, 401);
    assert.equal((await r.call('DELETE', '/v2/senders/self', undefined, { headers: { authorization: header } })).status, 401);
  });
});

test('the binding sender needs no invite, no domain and no signature, with invites on', async (t) => {
  // It has no network path, and its name comes from props only whoever
  // deploys the calling Worker can set (sender.js). This pins that.
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { r } = await setUp();
  await withProviders(async () => {
    assert.deepEqual(await r.binding().push(push('t', { scope: 'bbb' })), { ok: true, sent: 1, dead: [] });
  });
  assert.deepEqual([...r.storage.rows.keys()], [], 'the binding touched the shared object');
});
