// Every request this repository sends push-apn-relay, held to the relay's
// published contract, and written down where the relay's own checks read it.
//
//   node --test test/push-relay-contract.test.js
//
// ONE CONTRACT, CHECKED FROM BOTH ENDS (CONTRACT-T §8.5). push-apn-relay lives
// in push-relay/ of this repository for now and moves to its own later, so
// neither side imports the other: they share its published contract,
// push-relay/contract/v1.json, read here directly. Then:
//
//   here, every request relay/client.js and push.js can make (each delivery
//   mapping, over HTTPS and through the binding) and every request the old
//   relay hands on (relay.js, `proxyPush`) is built and validated against the
//   contract, and the client is run against a fake relay that answers only as
//   the contract says it may;
//
//   there, the relay's `npm run fixtures` (scripts/check-fixtures.mjs), which
//   verify.sh and the push-relay CI job run, requires each request written
//   below to validate against the contract AND against the relay's own
//   validator, so a change on that side that would refuse what this side
//   sends fails in the same run, before anything merges. When the relay moves
//   out, that check moves with it and reads these files from this public
//   repository, and a copy of the contract with its checksum comes back here.
//
// THE FIXTURES ARE WRITTEN BY THIS FILE, from the requests it just built, and
// it fails when they differ from what is committed. So they are always the
// shape this code sends, never a hand-kept copy of it that drifted. It writes
// them only when asked, and otherwise touches nothing:
//
//   UPDATE_FIXTURES=1 node --test test/push-relay-contract.test.js
//
// and a deliberate change runs that, reads the diff, and commits it.
//
// Each fixture is one request, in the shape push-apn-relay's
// scripts/check-fixtures.mjs reads (its CONTRACT.md, "Fixtures"):
//
//   { "name": what it is, "transport": "https",
//     "request": { "method": "POST", "path": "/v1/push", "headers": { ... }, "body": { ... } } }
//   { "name": what it is, "transport": "binding", "props": { "sender": ... },
//     "request": { "body": { ... } } }
//
// with `request.body` the thing validated against PushRequest. Two things in
// them are not what went on the wire, and both on purpose: a sealed envelope
// is replaced by as many `A`s as it had characters, because the real one is
// new random bytes every run, and the sender and secret are made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

import { relayPusher } from '../src/fleet/push.js';
import { PUSH_RELAY_ORIGIN } from '../src/fleet/relay/client.js';
import { answerRelay } from '../src/fleet/relay/relay.js';
import { toBase64Url } from '../src/fleet/push-crypto.js';
import { violations } from './helpers/json-schema.js';

const FIXTURES = new URL('./fixtures/push-apn-relay/v1/', import.meta.url);
const CONTRACT = JSON.parse(readFileSync(new URL('../push-relay/contract/v1.json', import.meta.url), 'utf8'));
const schema = (/** @type {string} */ name) => ({ $ref: `#/components/schemas/${name}` });

/** A fixed moment, so expirations and `sentAt` are the same every run. */
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const SENDER = 'F'.repeat(22);
const SECRET = 'S'.repeat(43);
/** A fleet's id, as a coordinator that holds several names the fleet it sends for (CONTRACT-T §8.4). */
const FLEET = 'f1eet0id0of0twenty0x';

async function phoneKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
}

/** Every request a pusher made, through HTTPS or a binding, as fixtures record them. */
function capture() {
  /** @type {any[]} */
  const requests = [];
  const answer = { ok: true, sent: 1, dead: [] };
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    requests.push({ transport: 'https', url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(answer), { status: 200 });
  });
  const binding = { push: async (/** @type {any} */ body) => (requests.push({ transport: 'binding', body: structuredClone(body) }), answer) };
  return { requests, fetchImpl, binding };
}

/** A sealed envelope's characters, replaced by as many `A`s. @param {any} body */
function unsealed(body) {
  const copy = structuredClone(body);
  for (const item of copy.items) {
    const data = item.apns?.payload ?? item.fcm?.message?.data;
    if (typeof data?.e === 'string') data.e = 'A'.repeat(data.e.length);
  }
  return copy;
}

/**
 * Every request this repository sends push-apn-relay, by name, as a fixture.
 *
 * @returns {Promise<Map<string, any>>}
 */
async function everyRequest() {
  const key = await phoneKey();
  const ios = (/** @type {string} */ token, sealed = false) => ({ token, platform: 'ios', ...(sealed ? { pushKey: key } : {}) });
  const android = (/** @type {string} */ token, sealed = false) => ({ token, platform: 'android', ...(sealed ? { pushKey: key } : {}) });
  const IOS = 'a1'.repeat(32);
  const ANDROID = 'fcm-registration-token:APA91b-example';
  const asked = { title: 'build-server', body: 'Allow it?', data: { name: 'build-server', kind: 'session.awaiting-input' } };

  /** @type {Map<string, any>} */
  const out = new Map();
  /**
   * @param {string} name @param {string} about
   * @param {(p: import('../src/fleet/push.js').Pusher) => Promise<unknown>} act
   * @param {'https'|'binding'} [via]
   * @param {string|null} [scope] the fleet sent for, on a coordinator that holds several
   */
  const record = async (name, about, act, via = 'https', scope = null) => {
    const { requests, fetchImpl, binding } = capture();
    const door = via === 'binding' ? { binding } : { url: PUSH_RELAY_ORIGIN, sender: SENDER, secret: SECRET };
    await act(relayPusher(door, { fetchImpl, now: () => NOW, scope: () => scope }));
    assert.equal(requests.length, 1, `${name} made ${requests.length} requests`);
    const [r] = requests;
    out.set(name, r.transport === 'https'
      ? { name: about, transport: 'https', request: { method: 'POST', path: new URL(r.url).pathname, headers: r.headers, body: unsealed(r.body) }, url: r.url }
      : { name: about, transport: 'binding', props: { sender: 'fltwrt-central' }, request: { body: unsealed(r.body) } });
  };

  await record('ios-alert', 'An iPhone with no sealing key: the alert in the clear, as Apple would be sent it anyway.',
    (p) => p.send([ios(IOS)], { title: 'build-server', body: 'Finished.', data: { name: 'build-server' } }));
  await record('ios-sealed-category', 'An iPhone with a key, asked a question: sealed, mutable-content, and the category in the clear for the buttons.',
    (p) => p.send([ios(IOS, true)], { ...asked, category: 'answer.yesno' }));
  await record('ios-wake', 'A notification the app has work behind: the alert, with content-available beside it.',
    (p) => p.send([ios(IOS)], { title: 'A machine is asking to join', body: 'pve-2 wants to join the pool.', data: { name: 'pve-2' }, wake: true }));
  await record('ios-live-activity-update', 'A Live Activity moving its bar: priority 5, not sealed.',
    (p) => /** @type {any} */ (p).activity([IOS], { event: 'update', state: { step: 2, of: 5, key: 'pull' }, priority: 5 }));
  await record('ios-live-activity-end', 'A Live Activity ending, with when it leaves the Lock Screen.',
    (p) => /** @type {any} */ (p).activity([IOS], { event: 'end', state: { step: 5, of: 5, key: 'done' }, dismissAt: NOW + 15 * 60_000 }));
  await record('android-notification', 'An Android phone with no key and nothing to answer: the tray draws it.',
    (p) => p.send([android(ANDROID)], { title: 'build-server', body: 'Finished.', data: { name: 'build-server' } }));
  await record('android-sealed-data-only', 'An Android phone with a key: data-only, so the app opens the envelope.',
    (p) => p.send([android(ANDROID, true)], { ...asked, category: 'answer.yesno' }));
  await record('android-drawn-by-app', 'Setup progress the app draws itself: data-only and in the clear.',
    (p) => p.send([android(ANDROID)], { title: 'Setting up pve-2', body: 'Step 2 of 5', data: { name: 'pve-2' }, drawnByApp: true }));
  await record('mixed', 'Both kinds of phone in one request.',
    (p) => p.send([ios(IOS, true), android(ANDROID, true)], { ...asked, category: 'answer.yesno' }));
  await record('binding-mixed', 'The same, through the Sender entrypoint of the central coordinator\'s binding, for one of its fleets.',
    (p) => p.send([ios(IOS, true), android(ANDROID, true)], { ...asked, category: 'answer.yesno' }), 'binding', FLEET);
  await record('binding-live-activity', 'A Live Activity update through the binding, for one of the central coordinator\'s fleets.',
    (p) => /** @type {any} */ (p).activity([IOS], { event: 'update', state: { step: 2, of: 5, key: 'pull' }, priority: 5 }), 'binding', FLEET);
  await record('scoped-https', 'A coordinator holding several fleets, over HTTPS: the request names the fleet it is for.',
    (p) => p.send([ios(IOS)], { title: 'build-server', body: 'Finished.', data: { name: 'build-server' } }), 'https', FLEET);

  // THE OLD ADDRESS, HANDED ON: what a coordinator from before Round A posts
  // to /relay/v1/push and /activity, as the old relay forwards it once its
  // forwarding is switched on.
  /** @param {string} name @param {string} about @param {string} path @param {any} body */
  const handed = async (name, about, path, body) => {
    const { requests, fetchImpl } = capture();
    const res = await answerRelay(new Request(`https://fleet.example/relay/v1${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SENDER}.${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }), { store: /** @type {any} */ ({}), env: { FLEETWRIGHT_RELAY_FORWARD_PUSH: '1' }, fetchImpl, now: () => NOW });
    assert.equal(res.status, 200, name);
    const [r] = requests;
    out.set(name, { name: about, transport: 'https', request: { method: 'POST', path: new URL(r.url).pathname, headers: r.headers, body: unsealed(r.body) }, url: r.url });
  };
  const wire = { encrypted: true, title: 'Fleetwright', body: 'Something needs you. Open to see.', data: { e: 'B'.repeat(300) } };
  await handed('handed-on-push', 'A coordinator from before Round A, notifying through the old relay\'s /relay/v1/push.', '/push', {
    items: [{ token: IOS, platform: 'ios', wire }, { token: ANDROID, platform: 'android', wire }],
    category: 'answer.yesno',
  });
  await handed('handed-on-activity', 'The same coordinator\'s Live Activity update, through /relay/v1/activity.', '/activity', {
    tokens: [IOS],
    update: { event: 'update', state: { step: 3, of: 5, key: 'pull' }, priority: 10 },
  });
  return out;
}

test('every request sent to push-apn-relay is one contract v1 accepts, and is the fixture the relay checks', async () => {
  const requests = await everyRequest();
  const update = process.env.UPDATE_FIXTURES === '1';
  if (update) mkdirSync(FIXTURES, { recursive: true });
  /** @type {Set<string>} */
  let committed;
  try {
    committed = new Set(readdirSync(FIXTURES).filter((f) => f.endsWith('.json')));
  } catch {
    committed = new Set();
  }
  /** @type {string[]} */
  const changed = [];
  for (const [name, fixture] of requests) {
    // THE CONTRACT FIRST: a request it refuses is a notification the relay
    // would drop, whatever this repository's own tests think of it.
    assert.deepEqual(violations(CONTRACT, schema('PushRequest'), fixture.request.body), [], `${name} is not a request contract v1 accepts`);
    if (fixture.transport === 'https') {
      assert.equal(fixture.url, `${PUSH_RELAY_ORIGIN}/v1/push`, name);
      assert.equal(fixture.request.headers.authorization, `Bearer ${SENDER}.${SECRET}`, name);
    }
    const { url: _url, ...kept } = fixture;
    const text = `${JSON.stringify(kept, null, 2)}\n`;
    const file = new URL(`${name}.json`, FIXTURES);
    let was = null;
    try {
      was = readFileSync(file, 'utf8');
    } catch {
      // Not committed yet: written below, and counted as changed.
    }
    if (was !== text) {
      if (update) writeFileSync(file, text);
      changed.push(name);
    }
    committed.delete(`${name}.json`);
  }
  assert.deepEqual([...committed], [], 'fixtures for requests this repository no longer makes; delete them');
  if (!update) assert.deepEqual(changed, [], 'the requests this repository sends changed: run UPDATE_FIXTURES=1 node --test test/push-relay-contract.test.js, read the diff and commit it');
});

test('the client reads every answer the contract allows, through either door', async () => {
  // A FAKE RELAY THAT ANSWERS ONLY AS THE CONTRACT SAYS IT MAY: it refuses a
  // body the contract refuses, it knows one sender, and every answer it gives
  // is checked against the contract's reply schemas before the client sees
  // it. So what is pinned is the client reading the relay's words, not a
  // reply this file made up.
  const key = await phoneKey();
  /** @type {any} */
  let next;
  /** @param {any} body @returns {{ status: number, body: any, headers?: Record<string, string> }} */
  const relay = (body) => {
    const broken = violations(CONTRACT, schema('PushRequest'), body);
    if (broken.length) return { status: 400, body: { ok: false, error: { code: 'invalid_request', text: broken[0] } } };
    return next;
  };
  /** @param {{ status: number, body: any }} a */
  const checked = (a) => {
    const name = a.status === 200 ? 'PushReply' : a.status === 429 ? 'LimitedReply' : 'ErrorReply';
    assert.deepEqual(violations(CONTRACT, schema(name), a.body), [], `the fake relay said what the contract does not allow (${a.status})`);
    return a;
  };
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    const answer = init.headers.authorization === `Bearer ${SENDER}.${SECRET}`
      ? checked(relay(JSON.parse(init.body)))
      : checked({ status: 401, body: { ok: false, error: { code: 'unauthorised', text: 'That is not a sender this relay knows, or not its secret.' } } });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers ?? {} });
  });
  const binding = { push: async (/** @type {any} */ body) => checked(relay(body)).body };
  /** @type {string[]} */
  const warned = [];
  const logger = { info() {}, warn: (/** @type {string} */ m) => void warned.push(m) };
  const https = relayPusher({ url: PUSH_RELAY_ORIGIN, sender: SENDER, secret: SECRET }, { fetchImpl, logger, now: () => NOW });
  const bound = relayPusher({ binding }, { logger, now: () => NOW });
  const phones = [{ token: 'a1'.repeat(32), platform: 'ios', pushKey: key }, { token: 'gone-token-1', platform: 'android' }];
  const message = { title: 'build-server', body: 'Allow it?', category: 'answer.yesno' };

  for (const pusher of [https, bound]) {
    // Delivered, and a token a provider buried comes back to be forgotten.
    next = { status: 200, body: { ok: true, sent: 1, dead: ['gone-token-1'] } };
    assert.deepEqual(await pusher.send(phones, message), { sent: 1, dead: ['gone-token-1'] });
    assert.deepEqual(await /** @type {any} */ (pusher).activity(['a1'.repeat(32)], { event: 'update', state: { step: 1, of: 2, key: 'pull' } }), { sent: 1, dead: ['gone-token-1'] });

    // Over the cap: nothing sent, nothing dead, and the cap said with when it resets.
    warned.length = 0;
    next = { status: 429, headers: { 'retry-after': '1800' }, body: { ok: false, limited: true, limit: 600, resetAt: Date.UTC(2026, 11, 10, 13), error: { code: 'limited', text: 'Over the cap of 600 an hour.' } } };
    assert.deepEqual(await pusher.send(phones, message), { sent: 0, dead: [], refused: 'limited' });
    assert.deepEqual(warned, ['push: the relay is limiting this fleet to 600 an hour, until 2026-12-10T13:00:00.000Z']);

    // Refused: said with the relay's code and its words.
    warned.length = 0;
    next = { status: 422, body: { ok: false, error: { code: 'app_has_no_apns', text: 'This app has no APNs key here.' } } };
    assert.deepEqual(await pusher.send(phones, message), { sent: 0, dead: [], refused: 'app_has_no_apns' });
    assert.match(warned[0], /^push: the relay refused \(app_has_no_apns, (422|binding)\): This app has no APNs key here\.$/);
  }

  // A secret the relay does not know is a 401, said, and nothing is dropped.
  warned.length = 0;
  const stranger = relayPusher({ url: PUSH_RELAY_ORIGIN, sender: SENDER, secret: 'X'.repeat(43) }, { fetchImpl, logger, now: () => NOW });
  assert.deepEqual(await stranger.send(phones, message), { sent: 0, dead: [], refused: 'unauthorised' });
  assert.match(warned[0], /^push: the relay refused \(unauthorised, 401\)/);
});
