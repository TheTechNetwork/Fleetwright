// The promise everything else rests on (TERMS.md): after any of it, the
// relay holds a public key (v2) or a hash (v1) per sender, a counter per
// window, and the few rows registration and signing need, and nothing about
// any notification; no log line carries a token, a payload or who sent it;
// and what is kept does not outlive its use.
//
//   npm test -- test/retention.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { IDLE, PENDING_FOR, SIGNED_SKEW, SWEEP_PAGE, WINDOW } from '../src/limits.js';
import { activityItem, androidItem, anywhere, capturingConsole, credentials, iosItem, keyPair, mint, relay, withProviders } from './support/relay.mjs';

/** Every row the relay may keep, by its key (TERMS.md). */
const KEPT = /^(s:[A-Za-z0-9_-]{22}|n:(push|activity|register):[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)?|i:[A-Za-z0-9_-]{22}|p:[A-Za-z0-9_-]{43}|r:[A-Za-z0-9_-]{22}|stats|v1used|sweep)$/;

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);

test('after a run, storage holds only senders, counters and the rows registration and signing need, and no log line names a token, a payload or a domain', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  const words = ['ios-token-31f2', 'droid-token-77aa', 'activity-token-0c0c', 'gone-token-dd01', 'sealed-envelope', 'Something needs you', 'tenant-bbb'];
  const { lines } = await capturingConsole(() => withProviders(async (seen) => {
    seen.answers.set('gone-token-dd01', { status: 410, body: { reason: 'Unregistered' } });
    seen.answers.set('droid-token-77aa', { status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'sealed-envelope droid-token-77aa' } } });
    const a = await r.register();
    const items = [iosItem('ios-token-31f2'), androidItem('droid-token-77aa'), activityItem('activity-token-0c0c'), iosItem('gone-token-dd01')];
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', scope: 'tenant-bbb', items }, { bearer: a.bearer })).status, 200);
    assert.equal(/** @type {any} */ (await r.binding().push({ app: 'fleetwright', scope: 'tenant-bbb', items })).ok, true);
    // A throw inside the relay is logged as what was being done, never as what it was done to.
    seen.answers.set('ios-token-31f2', { drop: true });
    await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('ios-token-31f2')] }, { bearer: a.bearer });
    words.push(a.sender, a.secret);
    // A v2 sender, registered with its domain checked, and sending signed.
    seen.answers.delete('ios-token-31f2');
    const b = await r.registerV2(owner, seen, { domain: 'fleet-31f2.example.org' });
    assert.equal((await r.signed(b, 'POST', '/v2/push', { app: 'fleetwright', scope: 'tenant-bbb', items })).status, 200);
    words.push(b.sender, 'fleet-31f2.example.org');
    // And one pending, so its row is in the run too.
    const c = await keyPair();
    const { invite } = await mint(owner, { key: c.public, domain: 'fleet-31f2.example.org' });
    assert.equal((await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: c.public, domain: 'fleet-31f2.example.org' })).status, 202);
  }));
  assert.ok(lines.length > 0, 'nothing was logged, so this proved nothing about what is logged');
  for (const line of lines) {
    assert.match(line, /^relay: [a-z-]+ (refused one \((\d{3}|no status)\)|delivery failed)$/, line);
    for (const w of words) assert.doesNotMatch(line, anywhere(w), `${w} in the log: ${line}`);
  }
  for (const key of r.storage.rows.keys()) assert.match(key, KEPT, key);
  for (const prefix of ['i:', 'p:', 'r:']) assert.ok([...r.storage.rows.keys()].some((k) => k.startsWith(prefix)), `the run made no ${prefix} row, so it proved nothing about one`);
  // The domain is held while a registration is pending, and nowhere else.
  const kept = JSON.stringify([...r.storage.rows].filter(([k]) => !k.startsWith('p:')));
  for (const w of [...words.slice(0, 6), 'fleet-31f2.example.org']) assert.doesNotMatch(kept, anywhere(w), `${w} is kept`);
  const senders = [...r.storage.rows].filter(([k]) => k.startsWith('s:')).map(([, row]) => Object.keys(row).sort());
  assert.deepEqual(senders.sort(), [['app', 'key', 'made', 'used', 'v'], ['app', 'made', 'secret', 'used']], 'a v2 sender is its public key and nothing secret; a v1 sender its hash');
});

test('a used invite is kept until it would have expired, a registration for ten minutes, and a nonce for five, and then the alarm sweeps them', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  const shared = /** @type {any} */ (r.objects.get('relay')?.object);
  const rows = (/** @type {string} */ prefix) => [...r.storage.rows.keys()].filter((k) => k.startsWith(prefix));
  await withProviders(async (seen) => {
    const a = await r.registerV2(owner, seen);
    assert.equal((await r.signed(a, 'POST', '/v2/push', { app: 'fleetwright', items: [iosItem('t')] })).status, 200);
    const key = await keyPair();
    const { invite } = await mint(owner, { key: key.public, domain: 'fleet.example.org' });
    assert.equal((await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: key.public, domain: 'fleet.example.org' })).status, 202);
    // The finished registration's row is kept too, marked with its sender,
    // for a sender whose answer was lost to ask again: as long, and no longer.
    assert.equal(rows('p:').length, 2);
    assert.equal(rows('r:').length, 1);
    assert.equal(rows('i:').length, 1);

    t.mock.timers.setTime(NOON + SIGNED_SKEW + 1);
    await shared.alarm();
    assert.deepEqual(rows('r:'), [], 'a nonce outlived the five minutes a request is good for');
    assert.equal(rows('p:').length, 2, 'a registration was swept inside its ten minutes');

    t.mock.timers.setTime(NOON + PENDING_FOR);
    await shared.alarm();
    assert.deepEqual(rows('p:'), [], 'a registration outlived its ten minutes');
    assert.equal(rows('i:').length, 1, 'a used invite was forgotten before it expired, so it could be used again');

    // The first sender's invite was minted at NOON for the default 7 days.
    t.mock.timers.setTime(NOON + 7 * 24 * 3600_000);
    await shared.alarm();
    assert.deepEqual(rows('i:'), [], 'a used invite outlived its expiry');
  });
});

test('a sender unused for 180 days is forgotten by the object\'s own alarm, with no traffic needed, and one in use is not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const owner = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  await withProviders(async (seen) => {
    const idle = await r.registerV2(owner, seen);
    const busy = await r.registerV2(owner, seen);
    const shared = /** @type {any} */ (r.objects.get('relay')?.object);
    // Any call to the object leaves its sweep scheduled.
    assert.ok(Number(await r.storage.getAlarm()) > NOON, 'no alarm is scheduled');
    for (const s of [idle, busy]) assert.equal((await r.signed(s, 'POST', '/v2/push', { app: 'fleetwright', scope: 'x', items: [iosItem('t')] })).status, 200);
    // One keeps sending and one goes quiet, until the quiet one is past IDLE.
    t.mock.timers.setTime(NOON + IDLE - 24 * 3600_000);
    assert.equal((await r.signed(busy, 'POST', '/v2/push', { app: 'fleetwright', items: [iosItem('t')] })).status, 200);
    t.mock.timers.setTime(NOON + IDLE + 24 * 3600_000);
    // Nobody registers and nobody sends: only the alarm runs.
    await shared.alarm();
    assert.equal(r.storage.rows.has(`s:${idle.sender}`), false, 'a sender idle past IDLE is still kept');
    assert.equal(r.storage.rows.has(`s:${busy.sender}`), true, 'a sender in use was forgotten');
    assert.ok(Number(await r.storage.getAlarm()) > NOON + IDLE + 24 * 3600_000, 'the alarm did not schedule the next sweep');
  });
});

test('counters whose hour has passed are deleted by the alarm, with no traffic after them', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const s = await r.register();
  await withProviders(async () => {
    for (const scope of ['a', 'b', 'c']) await r.call('POST', '/v1/push', { app: 'fleetwright', scope, items: [iosItem('t')] }, { bearer: s.bearer });
    await r.binding().push({ app: 'fleetwright', scope: 'bbb', items: [iosItem('t')] });
  });
  t.mock.timers.setTime(NOON + WINDOW);
  for (const { object } of r.objects.values()) await /** @type {any} */ (object).alarm();
  for (const [name, { storage }] of r.objects) {
    assert.deepEqual([...storage.rows.keys()].filter((k) => k.startsWith('n:')), [], `${name} kept a counter past its window`);
  }
});

test('a sender is touched at most once a day, not once a request', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const s = await r.register();
  await withProviders(async () => {
    t.mock.timers.setTime(NOON + 3600_000);
    await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: s.bearer });
    assert.equal(r.storage.rows.get(`s:${s.sender}`).used, NOON);
    t.mock.timers.setTime(NOON + 25 * 3600_000);
    await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: s.bearer });
    assert.equal(r.storage.rows.get(`s:${s.sender}`).used, NOON + 25 * 3600_000);
  });
});

test('counters do not outlive their window, so invented scopes cannot fill storage', async (t) => {
  // A scope is the sender's word and each new one is a new row: this is
  // what bounds them.
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const s = await r.register();
  const scopes = 3 * SWEEP_PAGE;
  await withProviders(async () => {
    for (let i = 0; i < scopes; i++) await r.call('POST', '/v1/push', { app: 'fleetwright', scope: `made-up-${i}`, items: [iosItem('t')] }, { bearer: s.bearer });
    assert.ok([...r.storage.rows.keys()].filter((k) => k.includes(':made-up-')).length === scopes, 'a live window\'s counter was swept');
    t.mock.timers.setTime(NOON + WINDOW);
    for (let i = 0; i < scopes / SWEEP_PAGE + 1; i++) await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: s.bearer });
  });
  assert.deepEqual([...r.storage.rows.keys()].filter((k) => k.startsWith('n:')).sort(), [`n:push:${s.sender}`, 'n:push:app:fleetwright'].sort());
});

test('a sender that forgets itself takes every counter with it, its scopes\' included', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const s = await r.register();
  await withProviders(async () => {
    for (const scope of ['a', 'b', 'c']) await r.call('POST', '/v1/push', { app: 'fleetwright', scope, items: [iosItem('t'), activityItem('u')] }, { bearer: s.bearer });
  });
  assert.equal((await r.call('DELETE', '/v1/senders/self', undefined, { bearer: s.bearer })).status, 200);
  assert.ok(![...r.storage.rows.keys()].some((k) => k.includes(s.sender)), [...r.storage.rows.keys()].join(', '));
});
