// A coordinator becoming a push-apn-relay sender by itself: its key, the page
// the relay's owner reads it from, registration with an invite, the challenge
// the relay checks, signed notifications, and a v1 sender kept in use until
// then (CONTRACT-T §16.6).
//
//   node --test test/push-relay-register.test.js
//
// THE RELAY IS A FAKE BUILT FROM ITS CONTRACT (helpers/fake-push-relay.js),
// which verifies the invite with the owner's key, the proof and every signed
// request with the key the coordinator registered, and the domain by fetching
// the coordinator's own challenge page. Nothing here touches the network:
// the registrar is handed its storage and its fetch, and the Durable Object's
// tests hand it the fake through the global it fetches with.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Fleet } from '../worker/src/fleet-do.js';
import { pusherFromEnv } from '../src/fleet/push.js';
import { PUSH_RELAY_V1_UNTIL } from '../src/fleet/relay/client.js';
import { relayRegistrar, REGISTER_EVERY_MS } from '../src/fleet/relay/registrar.js';
import { fakeRelay, mintInvite } from './helpers/fake-push-relay.js';

const NOW = Date.UTC(2026, 11, 10, 12);
const HOST = 'fleet.example.org';
const V1 = { FLEETWRIGHT_PUSH_RELAY_URL: 'https://push.consultinc.group', FLEETWRIGHT_PUSH_RELAY_SENDER: 'V'.repeat(22), FLEETWRIGHT_PUSH_RELAY_SECRET: 'S'.repeat(43) };
const PHONE = [{ token: 'a1'.repeat(32), platform: 'ios' }];
const MESSAGE = { title: 'build-server', body: 'Allow it?' };

/** The one row the registrar keeps, as a Durable Object would keep it. */
function rowStore() {
  /** @type {any} */
  let row;
  return {
    get row() { return row; },
    store: { read: async () => structuredClone(row), write: async (/** @type {any} */ r) => { row = structuredClone(r); } },
  };
}

function said() {
  /** @type {string[]} */
  const lines = [];
  return { lines, logger: { info: (/** @type {string} */ m) => void lines.push(m), warn: (/** @type {string} */ m) => void lines.push(m) } };
}

/**
 * A coordinator with no credentials of its own and push on, built the way the
 * Durable Object builds it, against a fake relay on `clock`.
 *
 * @param {{ env?: Record<string, string>, clock?: { t: number }, held?: ReturnType<typeof rowStore>, relay?: ReturnType<typeof fakeRelay> }} [opts]
 */
function coordinator({ env = {}, clock = { t: NOW }, held = rowStore(), relay } = {}) {
  /** @type {import('../src/fleet/relay/registrar.js').RelayRegistrar} */
  let registrar = /** @type {any} */ (null);
  const now = () => clock.t;
  const r = relay ?? fakeRelay({ now, coordinator: async (url) => page(await registrar.answerChallenge(url.split('/').at(-1) ?? '')) });
  const { lines, logger } = said();
  const pusher = pusherFromEnv({ FLEETWRIGHT_PUSH: '1', ...env }, logger, {
    relayRegistrar: (relayEnv) => (registrar = relayRegistrar({ ...relayEnv, host: () => HOST, reset: env.FLEETWRIGHT_PUSH_RELAY_RESET ?? '', store: held.store, fetchImpl: r.fetch, now, logger })),
  });
  return { pusher, registrar, relay: r, held, lines, clock };
}

/** The challenge page's answer as the Durable Object gives it. @param {string|null} body */
function page(body) {
  return new Response(body ?? '{}', { status: body === null ? 404 : 200 });
}

/** A coordinator's key, made by its first start. */
async function keyOf(/** @type {ReturnType<typeof rowStore>} */ held, clock = { t: NOW }) {
  const first = coordinator({ held, clock });
  await first.registrar.ensureKey();
  return /** @type {string} */ (held.row.key);
}

const paths = (/** @type {any[]} */ requests) => requests.map((r) => `${r.method} ${r.path}`);

test('a coordinator with v1 values keeps sending on v1 until registered, then forgets the v1 sender once and signs on v2', async () => {
  const held = rowStore();
  const key = await keyOf(held);
  const invite = await mintInvite({ key, domain: HOST, issuedAt: NOW });
  const c = coordinator({ held, env: { ...V1, FLEETWRIGHT_PUSH_RELAY_INVITE: invite } });
  c.relay.v1.set(V1.FLEETWRIGHT_PUSH_RELAY_SENDER, V1.FLEETWRIGHT_PUSH_RELAY_SECRET);
  // The relay's owner has not configured invites yet: registration is refused.
  c.relay.invitesOff = true;

  assert.deepEqual(await c.pusher.send(PHONE, MESSAGE), { sent: 1, dead: [] });
  await c.registrar.attempt('alarm'); // the attempt that notification started, settled
  const pushed = c.relay.requests.filter((r) => r.path.endsWith('/push'));
  assert.deepEqual(paths(pushed), ['POST /v1/push']);
  assert.equal(pushed[0].headers.authorization, `Bearer ${V1.FLEETWRIGHT_PUSH_RELAY_SENDER}.${V1.FLEETWRIGHT_PUSH_RELAY_SECRET}`);
  assert.equal((await c.registrar.status()).lastError?.code, 'invites_not_configured');
  assert.ok(c.lines.some((l) => /^push: not registered with push-apn-relay \(invites_not_configured\)/.test(l)), c.lines.join('\n'));

  // Invites on: the test notification registers it.
  c.relay.invitesOff = false;
  c.relay.requests.length = 0;
  await c.registrar.attempt('test');
  assert.deepEqual(paths(c.relay.requests), ['POST /v2/senders', 'POST /v2/senders/verify', 'DELETE /v1/senders/self']);
  assert.equal(c.relay.requests[2].headers.authorization, `Bearer ${V1.FLEETWRIGHT_PUSH_RELAY_SENDER}.${V1.FLEETWRIGHT_PUSH_RELAY_SECRET}`);
  assert.equal(c.relay.v1.size, 0, 'the v1 sender was not forgotten');
  assert.deepEqual(await c.registrar.status(), { registered: true, lastError: null });
  assert.ok(c.lines.includes(`push: registered with push-apn-relay as sender ${c.held.row.sender}, for ${HOST}`));

  // From the next notification on, signed and on v2, and v1 is never asked again.
  c.relay.requests.length = 0;
  assert.deepEqual(await c.pusher.send(PHONE, MESSAGE), { sent: 1, dead: [] });
  await c.registrar.attempt('test');
  assert.deepEqual(paths(c.relay.requests), ['POST /v2/push']);
  assert.match(c.relay.requests[0].headers.authorization, /^Signed /);
});

test('an invite for another host or another key is not sent to the relay, and says which', async () => {
  for (const [wrong, code] of /** @type {const} */ ([['domain', 'invite_wrong_domain'], ['key', 'invite_wrong_key']])) {
    const held = rowStore();
    const key = await keyOf(held);
    const other = (await keyOf(rowStore()));
    const invite = await mintInvite({ key: wrong === 'key' ? other : key, domain: wrong === 'domain' ? 'other.example.org' : HOST, issuedAt: NOW });
    const c = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: invite } });
    await c.registrar.attempt('test');
    assert.deepEqual(c.relay.requests, [], `${wrong}: the relay was asked`);
    const { lastError } = await c.registrar.status();
    assert.equal(lastError?.code, code);
    assert.match(String(lastError?.text), wrong === 'domain' ? /other\.example\.org.*fleet\.example\.org/ : new RegExp(key));
  }
});

test('a 401 on a signed notification clears the sender and keeps the key, and the log asks for an invite for the same key', async () => {
  const held = rowStore();
  const key = await keyOf(held);
  const c = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW }) } });
  await c.registrar.attempt('test');
  const sender = c.held.row.sender;
  assert.ok(sender);

  c.relay.senders.clear(); // 180 days unused, as far as the relay is concerned
  assert.deepEqual(await c.pusher.send(PHONE, MESSAGE), { sent: 0, dead: [], refused: 'unauthorised' });
  assert.equal(c.held.row.key, key);
  assert.equal(c.held.row.sender, undefined);
  assert.ok(c.lines.some((l) => l.includes(`The relay no longer knows sender ${sender}`) && l.includes(key)), c.lines.join('\n'));

  // The invite it registered with is spent, so it is not offered again, and
  // with no v1 sender a notification is logged rather than sent.
  c.relay.requests.length = 0;
  await c.registrar.attempt('test');
  assert.deepEqual(await c.pusher.send(PHONE, MESSAGE), { sent: 0, dead: [] });
  assert.deepEqual(c.relay.requests, []);
});

test('the challenge page answers only the current challenge, and a domain check it fails is said', async () => {
  const held = rowStore();
  const clock = { t: NOW };
  const key = await keyOf(held, clock);
  /** @type {any} */
  let c;
  /** @type {string[]} */
  const asked = [];
  // The relay's check arrives after the challenge has expired here.
  const relay = fakeRelay({
    now: () => clock.t,
    coordinator: async (url) => {
      const challenge = url.split('/').at(-1) ?? '';
      asked.push(challenge);
      assert.ok(await c.registrar.answerChallenge(challenge), 'the current challenge is not answered');
      assert.equal(await c.registrar.answerChallenge('A'.repeat(43)), null);
      clock.t = c.held.row.challenge.expiresAt;
      return page(await c.registrar.answerChallenge(challenge));
    },
  });
  c = coordinator({ held, clock, relay, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW }) } });
  await c.registrar.attempt('test');
  assert.equal(asked.length, 1);
  const { registered, lastError } = await c.registrar.status();
  assert.equal(registered, false);
  assert.equal(lastError?.code, 'domain_check_failed');
  assert.equal(lastError?.reason, 'status');
});

test('the alarm tries at most every ten minutes; v1 is not used from v1Until', async () => {
  const held = rowStore();
  const clock = { t: NOW };
  const key = await keyOf(held, clock);
  const c = coordinator({ held, clock, env: { ...V1, FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW }) } });
  c.relay.invitesOff = true;
  await c.registrar.attempt('alarm');
  clock.t += REGISTER_EVERY_MS - 1;
  await c.registrar.attempt('alarm');
  assert.equal(c.relay.requests.length, 1);
  clock.t += 1;
  await c.registrar.attempt('alarm');
  assert.equal(c.relay.requests.length, 2);

  c.relay.v1.set(V1.FLEETWRIGHT_PUSH_RELAY_SENDER, V1.FLEETWRIGHT_PUSH_RELAY_SECRET);
  clock.t = PUSH_RELAY_V1_UNTIL;
  assert.deepEqual(await c.pusher.send(PHONE, MESSAGE), { sent: 0, dead: [] });
  await c.registrar.attempt('alarm'); // the attempt that notification started, settled
  assert.deepEqual(c.relay.requests.filter((r) => r.path.endsWith('/push')), []);
  assert.ok(c.lines.some((l) => /not registered with push-apn-relay, and has no v1 sender it may still send with/.test(l)));
});

test('FLEETWRIGHT_PUSH_RELAY_RESET makes a new key once per value, after the relay forgets the old sender', async () => {
  const held = rowStore();
  const key = await keyOf(held);
  const c = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW }) } });
  await c.registrar.attempt('test');
  const sender = c.held.row.sender;

  const reset = coordinator({ held, relay: c.relay, env: { FLEETWRIGHT_PUSH_RELAY_RESET: '1' } });
  c.relay.requests.length = 0;
  await reset.registrar.ensureKey();
  assert.deepEqual(paths(c.relay.requests), ['DELETE /v2/senders/self']);
  assert.match(c.relay.requests[0].headers.authorization, new RegExp(`^Signed ${sender}\\.`));
  assert.equal(c.relay.senders.has(sender), false);
  const rotated = held.row.key;
  assert.notEqual(rotated, key);
  assert.equal(held.row.sender, undefined);

  // The same value at the next start is the same key.
  const again = coordinator({ held, relay: c.relay, env: { FLEETWRIGHT_PUSH_RELAY_RESET: '1' } });
  await again.registrar.ensureKey();
  assert.equal(held.row.key, rotated);
});

test('a relay that will not forget the old sender holds up neither the registration nor the reset', async () => {
  const held = rowStore();
  const key = await keyOf(held);
  // A v1 sender the relay does not know (never imported, or already swept).
  const c = coordinator({ held, env: { ...V1, FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW }) } });
  await c.registrar.attempt('test');
  assert.equal((await c.registrar.status()).registered, true);
  assert.ok(c.lines.some((l) => l.includes(`did not forget the v1 sender ${V1.FLEETWRIGHT_PUSH_RELAY_SENDER} (unauthorised)`)), c.lines.join('\n'));

  // And a sender the relay has already forgotten is replaced all the same.
  c.relay.senders.clear();
  const reset = coordinator({ held, relay: c.relay, env: { FLEETWRIGHT_PUSH_RELAY_RESET: '1' } });
  await reset.registrar.ensureKey();
  assert.notEqual(held.row.key, key);
  assert.ok(reset.lines.some((l) => /did not forget sender .* \(unauthorised\); this coordinator makes a new key all the same/.test(l)), reset.lines.join('\n'));
});

test('what a self-hoster is told when registration cannot happen, and an invite refused for good is not offered again', async () => {
  const held = rowStore();
  const key = await keyOf(held);

  const unreadable = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: 'invite1 from the email' } });
  await unreadable.registrar.attempt('test');
  assert.deepEqual(unreadable.relay.requests, []);
  assert.equal((await unreadable.registrar.status()).lastError?.code, 'invite_unreadable');

  const invite = await mintInvite({ key, domain: HOST, issuedAt: NOW });
  const down = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: invite }, relay: { ...fakeRelay(), fetch: async () => { throw new TypeError('fetch failed'); } } });
  await down.registrar.attempt('test');
  assert.deepEqual((({ code, text }) => ({ code, text }))(/** @type {any} */ ((await down.registrar.status()).lastError)), { code: 'unreachable', text: 'fetch failed' });

  // Expired: refused for good, so the same invite is not sent again; a new one is.
  const stale = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: await mintInvite({ key, domain: HOST, issuedAt: NOW - 8 * 86_400_000 }) } });
  await stale.registrar.attempt('test');
  assert.equal((await stale.registrar.status()).lastError?.code, 'invite_expired');
  await stale.registrar.attempt('test');
  assert.equal(stale.relay.requests.length, 1);
  const fresh = coordinator({ held, env: { FLEETWRIGHT_PUSH_RELAY_INVITE: invite } });
  await fresh.registrar.attempt('test');
  assert.deepEqual(await fresh.registrar.status(), { registered: true, lastError: null });
});

// --- the Durable Object -----------------------------------------------------

/** The parts of DurableObjectState the object uses here. */
function fakeState() {
  /** @type {Map<string, any>} */
  const storage = new Map();
  return {
    raw: storage,
    storage: {
      get: async (/** @type {string} */ k) => structuredClone(storage.get(k)),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void storage.set(k, structuredClone(v)),
    },
    /** @type {Promise<unknown>} */
    ready: Promise.resolve(),
    blockConcurrencyWhile(/** @type {() => Promise<any>} */ fn) { this.ready = fn(); },
    getWebSockets: () => [],
    setAlarm: () => {},
  };
}

/** A Durable Object on `state`, started. @param {ReturnType<typeof fakeState>} state @param {Record<string, string>} env */
async function started(state, env) {
  const fleet = new Fleet(/** @type {any} */ (state), { FLEETWRIGHT_PUSH: '1', ...env });
  await state.ready;
  return fleet;
}

const get = (/** @type {Fleet} */ f, /** @type {string} */ path, method = 'GET') => f.fetch(new Request(`https://${HOST}${path}`, { method }));

test('the first start makes one key and says it, the next start reuses it, and the public page shows it and nothing private', async (t) => {
  /** @type {string[]} */
  const logged = [];
  t.mock.method(console, 'log', (/** @type {any} */ m) => void logged.push(String(m)));
  const state = fakeState();
  const first = await started(state, {});
  const row = state.raw.get('pushRelay');
  assert.ok(row?.key && row?.privateJwk?.d);
  assert.equal(logged.filter((l) => l.includes(`relay key is ${row.key}`)).length, 1);

  const res = await get(first, '/.well-known/push-apn-relay');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { app: 'fleetwright', key: row.key, kid: row.kid, v: 1 });
  assert.ok(!text.includes('"d"') && !text.includes(row.privateJwk.d), 'the private key is on the public page');

  const second = await started(state, {});
  assert.equal(state.raw.get('pushRelay').key, row.key);
  assert.equal(JSON.parse(await (await get(second, '/.well-known/push-apn-relay')).text()).key, row.key);

  assert.equal((await get(second, `/.well-known/push-apn-relay/${'A'.repeat(43)}`)).status, 404);
  assert.equal((await get(second, '/.well-known/push-apn-relay', 'POST')).status, 405);
  // With credentials of its own it sends without the relay and has no page.
  const own = await started(fakeState(), { FLEETWRIGHT_FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'a@b', private_key: 'k', project_id: 'p' }) });
  assert.equal((await get(own, '/.well-known/push-apn-relay')).status, 404);
});

test('set the invite and deploy: the test notification registers it, the relay’s domain check reads this object, and it is sent signed', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const state = fakeState();
  await started(state, {});
  const key = state.raw.get('pushRelay').key;
  const invite = await mintInvite({ key, domain: HOST, issuedAt: Date.now() });

  /** @type {Fleet} */
  let fleet;
  /** @type {number[]} */
  const others = [];
  /** @type {string} */
  let checked = '';
  const relay = fakeRelay({
    coordinator: async (url) => {
      checked = url;
      others.push((await fleet.fetch(new Request(url.replace(/[^/]{43}$/, 'B'.repeat(43))))).status);
      return fleet.fetch(new Request(url));
    },
  });
  t.mock.method(globalThis, 'fetch', relay.fetch);
  fleet = await started(state, { FLEETWRIGHT_PUBLIC_ORIGIN: `https://${HOST}`, FLEETWRIGHT_PUSH_RELAY_INVITE: invite });

  const device = await fleet.fetch(new Request(`https://${HOST}/api/devices`, { method: 'POST', body: JSON.stringify({ platform: 'ios', token: PHONE[0].token }) }));
  assert.equal(device.status, 200);
  const res = await fleet.fetch(new Request(`https://${HOST}/api/devices/test`, { method: 'POST', body: '{}' }));
  const body = /** @type {any} */ (await res.json());
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.sent, 1);
  assert.deepEqual(body.pushRelay, { registered: true, lastError: null });
  assert.deepEqual(paths(relay.requests), ['POST /v2/senders', 'POST /v2/senders/verify', 'POST /v2/push']);
  assert.match(relay.requests[2].headers.authorization, /^Signed /);
  assert.equal(checked.startsWith(`https://${HOST}/.well-known/push-apn-relay/`), true);
  assert.deepEqual(others, [404], 'a challenge other than the current one was answered');
  // Registered, the challenge is answered no more.
  assert.equal((await fleet.fetch(new Request(checked))).status, 404);
  assert.ok(state.raw.get('pushRelay').sender);
});

test('the test notification carries the relay’s refusal when it is not registered', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const state = fakeState();
  await started(state, {});
  const invite = await mintInvite({ key: state.raw.get('pushRelay').key, domain: HOST, issuedAt: Date.now() });
  const relay = fakeRelay();
  relay.invitesOff = true;
  t.mock.method(globalThis, 'fetch', relay.fetch);
  const fleet = await started(state, { FLEETWRIGHT_PUSH_RELAY_INVITE: invite });
  const res = await fleet.fetch(new Request(`https://${HOST}/api/devices/test`, { method: 'POST', body: '{}' }));
  const body = /** @type {any} */ (await res.json());
  assert.equal(body.pushRelay.registered, false);
  assert.equal(body.pushRelay.lastError.code, 'invites_not_configured');
});
