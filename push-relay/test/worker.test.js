// The HTTPS entrypoint's own rules: what it answers, the size cap read no
// further than the cap, and the temporary import route that exists only
// while its key does.
//
//   npm test -- test/worker.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { MAX_BODY } from '../src/limits.js';
import { sha256 } from '../src/state.js';
import { credentials, iosItem, relay, withProviders, V1_OPEN } from './support/relay.mjs';

test('a path it does not answer is 404, and a method a path does not take is 405 with what it does', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  assert.equal((await r.call('GET', '/relay/v1/push')).status, 404, 'the old prefix');
  assert.equal((await r.call('GET', '/')).status, 404);
  const wrong = await r.call('GET', '/v1/push');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
  assert.equal(wrong.body.error.code, 'method_not_allowed');
});

test('a bearer not shaped like a sender is refused without asking the object every sender shares', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  const r = relay();
  const body = { app: 'fleetwright', items: [iosItem('t')] };
  for (const bearer of ['x.y', `${'A'.repeat(22)}.short`, `${'A'.repeat(21)}.${'B'.repeat(43)}`, `${'A'.repeat(22)}.${'B'.repeat(43)}.extra`, 'no-dot']) {
    assert.equal((await r.call('POST', '/v1/push', body, { bearer })).status, 401, bearer);
    assert.equal((await r.call('DELETE', '/v1/senders/self', undefined, { bearer })).status, 401, bearer);
  }
  assert.deepEqual(r.calls, []);
});

test('the contract is served as it is committed', async () => {
  const r = relay();
  const got = await r.call('GET', '/v1/contract.json');
  assert.deepEqual(got.body, JSON.parse(readFileSync(new URL('../contract/v1.json', import.meta.url), 'utf8')));
});

test('a body over the cap is refused having read no more than the cap', async () => {
  // Read before anybody is authorised, so a body read whole and measured
  // afterwards is memory any stranger can spend.
  const r = relay();
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  /** @param {{ pulled: number }} seen */
  const big = (seen) => new ReadableStream({
    pull(c) {
      if (seen.pulled >= 8 * 1024 * 1024) return c.close();
      seen.pulled += chunk.byteLength;
      c.enqueue(chunk);
    },
  });
  const chunked = { pulled: 0 };
  assert.equal((await r.call('POST', '/v1/senders', undefined, { raw: big(chunked) })).status, 413);
  assert.ok(chunked.pulled <= MAX_BODY + 2 * chunk.byteLength, `read ${chunked.pulled} bytes of a body over the cap`);
  const declared = { pulled: 0 };
  assert.equal((await r.call('POST', '/v1/senders', undefined, { raw: big(declared), headers: { 'content-length': String(8 * 1024 * 1024) } })).status, 413);
  assert.ok(declared.pulled <= chunk.byteLength, `read ${declared.pulled} bytes of a body declared over the cap`);
  assert.equal(r.storage.rows.size, 0, 'something was kept from a refused body');
});

test('the import route does not exist without its key', async () => {
  const r = relay();
  const got = await r.call('POST', '/v1/import', { app: 'fleetwright', senders: [] }, { bearer: 'anything' });
  assert.equal(got.status, 404);
});

test('the import route closes an hour after it was opened, whether or not anybody closes it', async (t) => {
  // The import run deletes the key when it ends; if that never happens, the code does
  // not leave the route open. A key with no opening time is no route either.
  const NOW = Date.UTC(2026, 11, 10, 12);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const body = { app: 'fleetwright', senders: [] };
  const status = async (/** @type {Record<string, string>} */ secrets) =>
    (await relay(credentials({ RELAY_IMPORT_KEY: 'k', ...secrets })).call('POST', '/v1/import', body, { bearer: 'k' })).status;
  assert.equal(await status({}), 404, 'a key with no opening time opened the route');
  assert.equal(await status({ RELAY_IMPORT_OPENED_AT: String(NOW - 5 * 60_000) }), 200);
  assert.equal(await status({ RELAY_IMPORT_OPENED_AT: String(NOW - 61 * 60_000) }), 404, 'the route outlived its hour');
  assert.equal(await status({ RELAY_IMPORT_OPENED_AT: String(NOW + 60 * 60_000) }), 404, 'an opening time in the future opened the route');
  assert.equal(await status({ RELAY_IMPORT_OPENED_AT: 'soon' }), 404);
});

test('an imported Fleetwright registration sends with the secret it already had, and only hashes arrive', async (t) => {
  // v1 behaviour, at a moment v1 is open (support/relay.mjs, V1_OPEN).
  t.mock.timers.enable({ apis: ['Date'], now: V1_OPEN });
  // What self-hosters are promised: keep FLEETWRIGHT_RELAY_FLEET and
  // _SECRET, change the URL. The fleet id and secret are what Fleetwright's
  // relay issued, the same shape a sender here has.
  const fleet = 'AbCdEfGhIjKlMnOpQrStUv';
  const secret = 'S'.repeat(43);
  const r = relay(credentials({ RELAY_IMPORT_KEY: 'the-one-time-key', RELAY_IMPORT_OPENED_AT: String(Date.now()) }));
  const existing = await r.register();
  const rows = [
    { id: fleet, secret: await sha256(secret), made: 1_760_000_000_000, used: 1_765_000_000_000 },
    { id: existing.sender, secret: await sha256('not its secret') },
  ];
  assert.equal((await r.call('POST', '/v1/import', { app: 'fleetwright', senders: rows }, { bearer: 'not-the-key' })).status, 401);
  assert.equal((await r.call('POST', '/v1/import', { app: 'fleetwright', senders: [{ id: fleet, secret }] }, { bearer: 'the-one-time-key' })).status, 400, 'a secret arrived instead of its hash');
  const got = await r.call('POST', '/v1/import', { app: 'fleetwright', senders: rows }, { bearer: 'the-one-time-key' });
  assert.deepEqual(got.body, { ok: true, imported: 1, kept: 1 });
  assert.deepEqual(r.storage.rows.get(`s:${fleet}`), { app: 'fleetwright', secret: rows[0].secret, made: rows[0].made, used: rows[0].used });
  await withProviders(async () => {
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: `${fleet}.${secret}` })).status, 200);
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: existing.bearer })).status, 200, 'an import replaced a sender already here');
  });
});
