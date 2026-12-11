// What a push has to look like, at the HTTPS entrypoint: each rule in
// CONTRACT.md, "What the relay checks", refuses the whole call before it is
// counted or delivered; and the payload, which the relay never reads, goes to
// the provider byte for byte however strange it is.
//
//   npm test -- test/validation.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { REFUSED } from './support/cases.mjs';
import { relay, withProviders, V1_OPEN } from './support/relay.mjs';

test('a push that breaks any rule is refused whole, before anything is counted or delivered', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const { bearer } = await r.register();
  const before = new Map(r.storage.rows);
  await withProviders(async (seen) => {
    for (const { name, body: b } of REFUSED) {
      const got = await r.call('POST', '/v1/push', b, { bearer });
      assert.equal(got.status, 400, name);
      assert.equal(got.body.error.code, 'invalid_request', name);
    }
    assert.equal(seen.apns.length + seen.fcm.length, 0, 'a refused call reached a provider');
  });
  assert.deepEqual(r.storage.rows, before, 'a refused call was counted');
});

test('a body that is not JSON is refused as that, and so is one over 64 KiB', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const { bearer } = await r.register();
  assert.equal((await r.call('POST', '/v1/push', undefined, { bearer, raw: '{"app":' })).body.error.code, 'invalid_json');
  assert.equal((await r.call('POST', '/v1/push', undefined, { bearer, raw: JSON.stringify({ pad: '中'.repeat(30_000) }) })).status, 413);
});

test('the payload is never read: whatever is in it arrives at the provider as it was sent', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  // Keys an object spread, a prototype walk or a "helpful" normaliser would
  // choke on or change. The relay measures the payload and forwards it.
  const odd = '{"__proto__":{"polluted":true},"constructor":"x","toJSON":"not a function","aps":{"alert":{"title":"\\u2028"},"content-available":1},"e":"sealed"}';
  const r = relay();
  const { bearer } = await r.register();
  const raw = `{"app":"fleetwright","items":[{"platform":"ios","token":"abc123","apns":{"headers":{"apns-push-type":"alert","apns-priority":"10"},"payload":${odd}}},`
    + `{"platform":"android","token":"fcm-1","fcm":{"message":${odd}}}]}`;
  await withProviders(async (seen) => {
    const got = await r.call('POST', '/v1/push', undefined, { bearer, raw });
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, { ok: true, sent: 2, dead: [] });
    assert.equal(seen.apns[0].body, JSON.stringify(JSON.parse(odd)));
    assert.equal(Object.getPrototypeOf(JSON.parse(seen.apns[0].body)), Object.prototype);
    const { token, ...message } = JSON.parse(seen.fcm[0].body).message;
    assert.equal(token, 'fcm-1');
    assert.equal(JSON.stringify(message), JSON.stringify(JSON.parse(odd)));
  });
  assert.equal(/** @type {any} */ ({}).polluted, undefined, 'a payload reached Object.prototype');
});
