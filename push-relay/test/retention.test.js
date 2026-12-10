// The promise everything else rests on (TERMS.md): after any of it, the
// relay holds a hash per sender and a counter per window, and nothing about
// any notification; no log line carries a token, a payload or who sent it;
// and what is kept does not outlive its use.
//
//   npm test -- test/retention.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { IDLE, SWEEP_PAGE, WINDOW } from '../src/limits.js';
import { activityItem, androidItem, capturingConsole, iosItem, relay, withProviders } from './support/relay.mjs';

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);

test('after a run, storage holds senders, counters and the sweep row, and no log line names a token or a payload', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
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
  }));
  assert.ok(lines.length > 0, 'nothing was logged, so this proved nothing about what is logged');
  for (const line of lines) {
    assert.match(line, /^relay: [a-z-]+ (refused one \((\d{3}|no status)\)|delivery failed)$/, line);
    for (const w of words) assert.ok(!line.includes(w), `${w} in the log: ${line}`);
  }
  for (const key of r.storage.rows.keys()) assert.match(key, /^(s:[A-Za-z0-9_-]{22}|n:(push|activity|register):[A-Za-z0-9_-]+(:[A-Za-z0-9_-]+)?|sweep)$/, key);
  const kept = JSON.stringify([...r.storage.rows]);
  for (const w of words.slice(0, 6)) assert.ok(!kept.includes(w), `${w} is kept`);
  const [, senderRow] = [...r.storage.rows].find(([k]) => k.startsWith('s:')) ?? [];
  assert.deepEqual(Object.keys(senderRow).sort(), ['app', 'made', 'secret', 'used']);
});

test('a sender unused for 180 days is forgotten by the object\'s own alarm, with no traffic needed, and one in use is not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const r = relay();
  const idle = await r.register();
  const busy = await r.register();
  const shared = /** @type {any} */ (r.objects.get('relay')?.object);
  // Any call to the object leaves its sweep scheduled.
  assert.ok(Number(await r.storage.getAlarm()) > NOON, 'no alarm is scheduled');
  await withProviders(async () => {
    for (const s of [idle, busy]) await r.call('POST', '/v1/push', { app: 'fleetwright', scope: 'x', items: [iosItem('t')] }, { bearer: s.bearer });
    // One keeps sending and one goes quiet, until the quiet one is past IDLE.
    t.mock.timers.setTime(NOON + IDLE - 24 * 3600_000);
    assert.equal((await r.call('POST', '/v1/push', { app: 'fleetwright', items: [iosItem('t')] }, { bearer: busy.bearer })).status, 200);
  });
  t.mock.timers.setTime(NOON + IDLE + 24 * 3600_000);
  // Nobody registers and nobody sends: only the alarm runs.
  await shared.alarm();
  assert.equal(r.storage.rows.has(`s:${idle.sender}`), false, 'a sender idle past IDLE is still kept');
  assert.equal(r.storage.rows.has(`s:${busy.sender}`), true, 'a sender in use was forgotten');
  assert.ok(Number(await r.storage.getAlarm()) > NOON + IDLE + 24 * 3600_000, 'the alarm did not schedule the next sweep');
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
