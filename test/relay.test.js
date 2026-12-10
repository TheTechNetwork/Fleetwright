// The relays here, at the request: a fleet registers, a GitHub sign-in comes
// back to its coordinator sealed, and a coordinator from before Round A
// notifies through this address, delivered here until forwarding is switched
// on and handed on to push-apn-relay after. And the promise the whole thing
// rests on: after any of it, nothing is kept but a hash per fleet and a
// counter.
//
//   node --test test/relay.test.js
//
// docs/relay-terms.md is the specification; issue #348. What the hand-on
// sends is held to push-apn-relay's contract in push-relay-contract.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { EXPORT_OPEN_FOR, IDLE, LIMITS, MAX_BODY, MAX_ITEMS, answerRelay, quiet } from '../src/fleet/relay/relay.js';
import { fcmPusher } from '../src/fleet/push.js';
import { openWith, toBase64Url } from '../src/fleet/push-crypto.js';

const ORIGIN = 'https://fleet.test';

/** Durable Object storage as the relay uses it, `list` included, keys in order. */
function memory() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  return {
    rows,
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    delete: async (/** @type {string} */ k) => void rows.delete(k),
    list: async (/** @type {{ prefix: string, startAfter?: string, limit: number }} */ { prefix, startAfter, limit }) => new Map(
      [...rows.keys()].filter((k) => k.startsWith(prefix) && (startAfter === undefined || k > startAfter)).sort().slice(0, limit)
        .map((k) => [k, structuredClone(rows.get(k))]),
    ),
  };
}

/** A pusher that records what it was handed. */
function recorder() {
  /** @type {any[]} */
  const sends = [];
  return {
    sends,
    async send(/** @type {any[]} */ devices, /** @type {any} */ message) {
      sends.push({ devices, message });
      return { sent: devices.length, dead: [] };
    },
  };
}

async function keypair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: toBase64Url(raw) };
}

/** @param {any} deps @param {string} path @param {any} [body] @param {{ method?: string, auth?: string, cookie?: string }} [opts] */
async function call(deps, path, body, { method = 'POST', auth, cookie } = {}) {
  const res = await answerRelay(new Request(`${ORIGIN}/relay/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), deps);
  return { status: res.status, headers: res.headers, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
}

/**
 * A sign-in started the way a browser starts one: the relay's page, then its
 * button, posted from that page. The response, and the cookie it set.
 *
 * @param {any} deps @param {string} state @param {string} [origin]
 */
async function startSignIn(deps, state, origin = ORIGIN) {
  const res = await answerRelay(new Request(`${ORIGIN}/relay/v1/github/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
    body: new URLSearchParams({ state }).toString(),
  }), deps);
  return { res, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const wire = (/** @type {string} */ e) => ({ encrypted: true, title: 'Fleetwright', body: 'Something needs you. Open to see.', data: { e } });

/** The switch the owner sets once the fleets are copied to push-apn-relay. */
const FORWARD = { FLEETWRIGHT_RELAY_FORWARD_PUSH: '1' };

/** A fleet that uses the sign-in relay, registered. @param {any} deps */
async function registered(deps) {
  const { publicKey } = await keypair();
  return (await call(deps, '/fleets', { callback: 'https://their.coordinator/oauth/github/relayed', key: publicKey })).body;
}

test('a fleet registers, its secret is kept only as a hash, and it is the only key that opens it', async () => {
  const store = memory();
  const deps = { store, env: {} };
  const { publicKey } = await keypair();
  const made = await call(deps, '/fleets', { callback: 'https://their.coordinator/oauth/github/relayed', key: publicKey });
  assert.equal(made.status, 201);
  const { fleet, secret } = made.body;
  assert.ok(![...store.rows.values()].some((r) => JSON.stringify(r).includes(secret)), 'the secret is kept as it was given');
  const change = { callback: 'https://moved.coordinator/oauth/github/relayed', key: publicKey };
  assert.equal((await call(deps, '/fleets/self', change)).status, 401);
  assert.equal((await call(deps, '/fleets/self', change, { auth: `${fleet}.${'A'.repeat(43)}` })).status, 401);
  assert.equal((await call(deps, '/fleets/self', change, { auth: `${fleet}.${secret}` })).status, 200);
  // Forgotten is gone.
  assert.equal((await call(deps, '/fleets/self', undefined, { method: 'DELETE', auth: `${fleet}.${secret}` })).status, 200);
  assert.equal((await call(deps, '/fleets/self', change, { auth: `${fleet}.${secret}` })).status, 401);
  assert.equal(store.rows.has(`f:${fleet}`), false);
});

test('a fleet for notifications alone registers here until forwarding is on, and is then sent to push-apn-relay', async () => {
  // UNTIL THE SWITCH, AS BEFORE: the import is run again just before it, so a
  // fleet that registers here in between is copied with the rest.
  assert.equal((await call({ store: memory(), env: {} }, '/fleets', {})).status, 201);
  // After it, push is registered there. A row here with no callback is a
  // secret that opens nothing on either side, so it is refused with where to go.
  const store = memory();
  const deps = { store, env: FORWARD };
  const alone = await call(deps, '/fleets', {});
  assert.equal(alone.status, 400);
  assert.match(alone.body.text, /register a sender at https:\/\/push\.consultinc\.group/);
  assert.ok(![...store.rows.keys()].some((k) => k.startsWith('f:')));
  // Nor can a fleet here become one: that is DELETE, not a callback taken away.
  const { fleet, secret } = await registered(deps);
  assert.equal((await call(deps, '/fleets/self', {}, { auth: `${fleet}.${secret}` })).status, 400);
});

test('with forwarding on, a coordinator from before Round A notifies through this address, handed on with its own secret, and nothing is kept', async () => {
  // PROXIED, NOT REDIRECTED: a redirect drops Authorization, and every
  // self-hoster's notifications would have stopped with nothing said.
  const store = memory();
  /** @type {any[]} */
  const forwarded = [];
  /** @type {Response} */
  let answer = new Response(JSON.stringify({ ok: true, sent: 2, dead: ['droid-token'] }), { status: 200 });
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    forwarded.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return answer;
  });
  const deps = { store, env: FORWARD, fetchImpl, now: () => Date.UTC(2026, 11, 10, 12) };
  const auth = `${'F'.repeat(22)}.${'S'.repeat(43)}`;
  const items = [
    { token: 'ios-token', platform: 'ios', wire: wire('ciphertext-one') },
    { token: 'droid-token', platform: 'android', wire: { encrypted: false, title: 'build-server', body: 'Allow it?', data: { name: 'build-server', sentAt: '1' } } },
  ];
  const got = await call(deps, '/push', { items, category: 'answer.yesno' }, { auth });
  // push-apn-relay's answer, handed back in the words a coordinator from
  // before Round A reads.
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, { ok: true, sent: 2, dead: ['droid-token'] });
  assert.equal(forwarded[0].url, 'https://push.consultinc.group/v1/push');
  assert.equal(forwarded[0].headers.authorization, `Bearer ${auth}`, 'the fleet’s own secret did not go with it');
  const [ios, droid] = forwarded[0].body.items;
  // The ciphertext goes on as it arrived: not opened, not sealed again.
  assert.equal(ios.apns.payload.e, 'ciphertext-one');
  assert.equal(ios.apns.payload.aps.category, 'answer.yesno');
  assert.equal(droid.fcm.message.data.body, 'Allow it?', 'a phone with no key lost the words it would have had');

  // A cap there is a cap here, with when to try again.
  answer = new Response(JSON.stringify({ ok: false, limited: true, limit: 600, resetAt: Date.UTC(2026, 11, 10, 13) }), { status: 429, headers: { 'retry-after': '1800' } });
  const over = await call(deps, '/activity', { tokens: ['ios-token'], update: { event: 'update', state: { step: 1, of: 3 } } }, { auth });
  assert.equal(over.status, 429);
  assert.equal(over.headers.get('retry-after'), '1800');
  assert.equal(over.body.limit, 600);
  assert.equal(forwarded[1].body.items[0].apns.headers['apns-push-type'], 'liveactivity');

  // A refusal there is said in the words a coordinator from before Round A
  // logs, `text`, as well as the relay's own.
  answer = new Response(JSON.stringify({ ok: false, error: { code: 'unauthorised', text: 'That is not a sender this relay knows.' } }), { status: 401 });
  const refused = await call(deps, '/push', { items: items.slice(0, 1) }, { auth });
  assert.equal(refused.status, 401);
  assert.equal(refused.body.text, 'That is not a sender this relay knows.');
  assert.equal(refused.body.error.code, 'unauthorised');

  // What is not a notification, or not from something shaped like a fleet,
  // is not sent anywhere.
  assert.equal((await call(deps, '/push', { items: [{ token: 'x', platform: 'ios' }] }, { auth })).status, 400);
  assert.equal((await call(deps, '/push', { items }, {})).status, 401);
  assert.equal((await call(deps, '/push', { items }, { auth: 'not-a-fleet.at-all' })).status, 401);
  assert.equal(forwarded.length, 3);
  assert.deepEqual([...store.rows.keys()], [], 'the hand-on kept something');
});

test('with forwarding on, a notification push-apn-relay would refuse is left out of what is handed on, and the rest go', async () => {
  // push-apn-relay refuses a request with one item over its limits whole, so
  // handing such an item on cost every other phone in the request its
  // notification. The coordinator's own sender leaves it out; so does this.
  /** @type {any[]} */
  const forwarded = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ _url, /** @type {any} */ init) => {
    forwarded.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true, sent: 1, dead: [] }), { status: 200 });
  });
  const deps = { store: memory(), env: FORWARD, fetchImpl, now: () => Date.UTC(2026, 11, 10, 12) };
  const auth = `${'F'.repeat(22)}.${'S'.repeat(43)}`;
  const items = [
    // Over Apple's 4,096 bytes once it is an APNs payload.
    { token: 'too-big-ios', platform: 'ios', wire: wire('x'.repeat(5000)) },
    { token: 'fine-ios', platform: 'ios', wire: { encrypted: false, title: 'build-server', body: 'Done.', data: { name: 'bygg-ö-server' } } },
  ];
  const got = await call(deps, '/push', { items }, { auth });
  assert.equal(got.status, 200);
  assert.deepEqual(forwarded[0].items.map((/** @type {any} */ i) => i.token), ['fine-ios']);
  // A collapse id it would refuse is taken off rather than the notification.
  assert.equal(forwarded[0].items[0].apns.headers['apns-collapse-id'], undefined);
  // With nothing left, nothing is sent and nothing is refused.
  const none = await call(deps, '/push', { items: items.slice(0, 1) }, { auth });
  assert.deepEqual(none.body, { ok: true, sent: 0, dead: [] });
  assert.equal(forwarded.length, 1);
});

test('with forwarding off, the same notification is delivered here as before Round A, and nothing is forwarded', async () => {
  // THE DEFAULT, from the deploy that brings the hand-on until the owner
  // switches it on after the import: a fleet whose registration is not yet
  // at push-apn-relay would be refused there, so it is not sent there.
  const store = memory();
  const pusher = recorder();
  /** @type {string[]} */
  const forwarded = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url) => (forwarded.push(String(url)), new Response('{}', { status: 500 })));
  const deps = { store, env: {}, pusher, fetchImpl };
  const { fleet, secret } = (await call(deps, '/fleets', {})).body;
  const items = [{ token: 'ios-token', platform: 'ios', wire: wire('ciphertext-one') }];
  const got = await call(deps, '/push', { items, category: 'answer.yesno' }, { auth: `${fleet}.${secret}` });
  assert.deepEqual(got.body, { ok: true, sent: 1, dead: [] });
  assert.deepEqual(pusher.sends[0].devices, items);
  assert.equal(pusher.sends[0].message.category, 'answer.yesno');
  assert.deepEqual(forwarded, []);
  // And a stranger is refused here, by this relay's own hashes.
  assert.equal((await call(deps, '/push', { items }, { auth: `${fleet}.${'A'.repeat(43)}` })).status, 401);
});

test('the one-time export is off without its key, and with it gives each fleet’s hash and dates and nothing else', async () => {
  const store = memory();
  const deps = { store, env: {}, now: () => Date.UTC(2026, 11, 10) };
  const { fleet } = await registered(deps);
  const exported = (/** @type {any} */ d, /** @type {string} */ key, q = '') => call(d, `/export${q}`, undefined, { method: 'GET', auth: key });
  // OFF: answered as a path that does not exist, key or no key.
  assert.equal((await exported(deps, 'anything')).status, 404);
  // A key with no opening time opens nothing, and one opened over an hour ago
  // has closed itself.
  assert.equal((await exported({ ...deps, env: { RELAY_EXPORT_KEY: 'the-export-key' } }, 'the-export-key')).status, 404);
  const stale = { ...deps, env: { RELAY_EXPORT_KEY: 'the-export-key', RELAY_EXPORT_OPENED_AT: String(Date.UTC(2026, 11, 10) - EXPORT_OPEN_FOR - 1) } };
  assert.equal((await exported(stale, 'the-export-key')).status, 404);
  const on = { ...deps, env: { RELAY_EXPORT_KEY: 'the-export-key', RELAY_EXPORT_OPENED_AT: String(Date.UTC(2026, 11, 10) - 60_000) } };
  assert.equal((await exported(on, 'not-the-key')).status, 401);
  const page = await exported(on, 'the-export-key');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.fleets, [{ fleet, secret: store.rows.get(`f:${fleet}`).secret, made: Date.UTC(2026, 11, 10), used: Date.UTC(2026, 11, 10) }]);
  assert.equal(page.body.next, null);
  assert.ok(!JSON.stringify(page.body).includes('their.coordinator'), 'the sign-in relay’s callback left with the export');
  // Paged by fleet id, from after the last one.
  assert.deepEqual((await exported(on, 'the-export-key', `?after=${fleet}`)).body.fleets, []);
});

test('registering is open and capped across everybody', async () => {
  const deps = { store: memory(), env: {}, now: () => Date.UTC(2026, 9, 7, 12, 30) };
  const { publicKey: key } = await keypair();
  const body = { callback: 'https://c.example/back', key };
  for (let i = 0; i < LIMITS.register.max; i++) assert.equal((await call(deps, '/fleets', body)).status, 201);
  const over = await call(deps, '/fleets', body);
  assert.equal(over.status, 429);
  assert.equal(over.body.resetAt, Date.UTC(2026, 9, 7, 13));
  assert.ok(Number(over.headers.get('retry-after')) > 0);
});

test('a body over the cap is refused having read no more than the cap, counted in bytes', async () => {
  // Every POST is read before anybody is authorised, inside the one object
  // every fleet shares, so a body read whole and measured afterwards is
  // memory any stranger can spend there.
  const store = memory();
  const deps = { store, env: {} };
  const chunk = new Uint8Array(16 * 1024).fill(0x20);
  /** 8 MiB that counts what was taken from it. @param {{ pulled: number }} seen */
  const big = (seen) => new ReadableStream({
    pull(c) {
      if (seen.pulled >= 8 * 1024 * 1024) return c.close();
      seen.pulled += chunk.byteLength;
      c.enqueue(chunk);
    },
  });
  const post = (/** @type {any} */ body, /** @type {Record<string, string>} */ headers = {}) =>
    answerRelay(new Request(`${ORIGIN}/relay/v1/fleets`, { method: 'POST', headers, body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) }), deps);
  // No length declared: the reader stops at the cap, not at the end.
  const chunked = { pulled: 0 };
  assert.equal((await post(big(chunked))).status, 413);
  assert.ok(chunked.pulled <= MAX_BODY + 2 * chunk.byteLength, `read ${chunked.pulled} bytes of a body over the cap`);
  // A length over the cap is refused before anything is read.
  const declared = { pulled: 0 };
  assert.equal((await post(big(declared), { 'content-length': String(8 * 1024 * 1024) })).status, 413);
  assert.ok(declared.pulled <= chunk.byteLength, `read ${declared.pulled} bytes of a body declared over the cap`);
  // Bytes, not UTF-16 units: 30,000 three-byte characters is 90,000 bytes.
  assert.equal((await post(JSON.stringify({ pad: '中'.repeat(30_000) }))).status, 413);
  assert.equal(store.rows.size, 0, 'something was kept from a refused body');
});

test('a fleet row is small, and is not kept after its fleet stops using it or forgets itself', async () => {
  const store = memory();
  let now = Date.UTC(2026, 9, 7, 12, 0, 0);
  const deps = { store, env: {}, now: () => now };
  const { publicKey } = await keypair();
  // THE CALLBACK IS MEASURED AS KEPT: a path of non-ASCII characters is
  // stored percent-encoded, nine bytes for every one that arrived.
  const long = await call(deps, '/fleets', { callback: `https://c.example/${'中'.repeat(300)}`, key: publicKey });
  assert.equal(long.status, 400, 'a callback of 2.7 KB was kept');
  assert.ok(![...store.rows.keys()].some((k) => k.startsWith('f:')));

  const same = { callback: 'https://c.example/back', key: publicKey };
  const idle = await registered(deps);
  const busy = await registered(deps);
  // A counter from before Round A, when this relay counted notifications.
  store.rows.set(`n:push:${idle.fleet}`, { window: now, used: 3 });
  // One keeps using it and one goes quiet, until the quiet one is past IDLE.
  now += IDLE - 24 * 3600_000;
  assert.equal((await call(deps, '/fleets/self', same, { auth: `${busy.fleet}.${busy.secret}` })).status, 200);
  now += 2 * 24 * 3600_000;
  const late = await registered(deps);
  assert.equal(store.rows.has(`f:${idle.fleet}`), false, 'a fleet idle past IDLE is still kept');
  assert.equal(store.rows.has(`n:push:${idle.fleet}`), false, 'its counter outlived it');
  assert.equal((await call(deps, '/fleets/self', same, { auth: `${busy.fleet}.${busy.secret}` })).status, 200, 'a fleet in use was forgotten');
  // Forgetting itself takes its counters with it.
  assert.equal((await call(deps, '/fleets/self', undefined, { method: 'DELETE', auth: `${busy.fleet}.${busy.secret}` })).status, 200);
  assert.deepEqual([...store.rows.keys()].sort(), [`f:${late.fleet}`, 'n:register:all']);
});

test('a GitHub sign-in is exchanged here with the secret and goes back to its coordinator sealed, and nothing about it is kept', async () => {
  const store = memory();
  const { privateKey, publicKey } = await keypair();
  /** @type {any} */
  let asked = null;
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    asked = { url: String(url), body: new URLSearchParams(init.body) };
    return new Response(JSON.stringify({ access_token: 'ghu_the-token', expires_in: 28800, refresh_token: 'ghr_never-forwarded', scope: '' }), { status: 200 });
  });
  const deps = { store, env: { FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv-client', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'the-secret' }, fetchImpl };
  const { fleet } = (await call(deps, '/fleets', { callback: 'https://their.coordinator/oauth/github/relayed', key: publicKey })).body;
  const registered = structuredClone(Object.fromEntries(store.rows));
  const { cookie } = await startSignIn(deps, `${fleet}.inner-state-1`);
  const res = await call(deps, `/github/callback?code=c0de&state=${fleet}.inner-state-1`, undefined, { method: 'GET', cookie });
  assert.equal(res.status, 303);
  const back = new URL(/** @type {string} */ (res.headers.get('location')));
  assert.equal(`${back.origin}${back.pathname}`, 'https://their.coordinator/oauth/github/relayed');
  assert.equal(back.searchParams.get('state'), 'inner-state-1', 'the coordinator is handed its own state, not the fleet');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(asked.body.get('client_secret'), 'the-secret');
  assert.equal(asked.body.get('redirect_uri'), `${ORIGIN}/relay/v1/github/callback`);
  // Only ciphertext in the URL, and it opens with the coordinator's key.
  const sealed = /** @type {string} */ (back.searchParams.get('sealed'));
  assert.ok(!back.toString().includes('ghu_'), 'the token travelled in the clear');
  const opened = await openWith(privateKey, publicKey, sealed);
  assert.deepEqual(opened, { state: 'inner-state-1', accessToken: 'ghu_the-token', expiresIn: 28800, scope: '' });
  // Nothing kept: no code, no token, no state. The store after the sign-in is
  // the store before it plus the fleet's sign-in counter, compared row for
  // row. Searching the rows for the words instead failed about one run in a
  // thousand: the fleet's record holds its secret's SHA-256 in hex, and `c0de`
  // turns up in 61 of every 65,536 of those (38 in 40,000 runs, measured).
  const kept = Object.fromEntries(store.rows);
  assert.deepEqual(Object.keys(kept).sort(), [...Object.keys(registered), `n:oauth:${fleet}`].sort());
  for (const [key, row] of Object.entries(registered)) assert.deepEqual(kept[key], row, key);
  assert.deepEqual(Object.keys(kept[`n:oauth:${fleet}`]).sort(), ['used', 'window']);
  assert.ok(Object.values(kept[`n:oauth:${fleet}`]).every(Number.isFinite), 'the counter holds numbers and nothing else');
});

test('a sign-in that went wrong goes back in one word, and one that is not a fleet’s goes nowhere', async () => {
  const { publicKey } = await keypair();
  const failing = /** @type {any} */ (async () => new Response('{"error":"bad_verification_code"}', { status: 200 }));
  const deps = { store: memory(), env: { FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 's' }, fetchImpl: failing };
  const { fleet } = (await call(deps, '/fleets', { callback: 'https://c.example/back', key: publicKey })).body;
  const errorOf = async (/** @type {string} */ state, /** @type {string} */ q) => {
    const { cookie } = await startSignIn(deps, state);
    const res = await call(deps, `/github/callback?state=${state}&${q}`, undefined, { method: 'GET', cookie });
    return new URL(/** @type {string} */ (res.headers.get('location'))).searchParams.get('error');
  };
  assert.equal(await errorOf(`${fleet}.state-one-1`, 'error=access_denied&error_description=%3Cscript%3E'), 'denied');
  assert.equal(await errorOf(`${fleet}.state-two-2`, 'code=c'), 'exchange');
  for (const state of ['nofleet', `${'A'.repeat(22)}.s3`, `${fleet}.`, `${fleet}.d.device-state`]) {
    assert.equal((await startSignIn(deps, state)).res.status, 400, `a sign-in was started for ${state}`);
    const page = await call(deps, `/github/callback?code=c&state=${encodeURIComponent(state)}`, undefined, { method: 'GET' });
    assert.equal(page.status, 400, state);
    assert.match(page.body, /cannot tell that this sign-in started here/);
  }
  // Both or neither: a callback with nowhere sealed to go is refused.
  assert.equal((await call(deps, '/fleets', { callback: 'https://c.example/back' })).status, 400);
  assert.equal((await call(deps, '/fleets', { callback: 'http://c.example/back', key: publicKey })).status, 400);
});

test('a sign-in reaches a fleet only when it was started on the relay’s page for that fleet, in the same browser', async () => {
  // Registering is open, so a stranger can register a callback and key of
  // their own and hand somebody a real github.com link naming that fleet.
  // The App's consent screen says Fleetwright either way; what tells the
  // person where the token goes is the relay's page, so a code reaches a
  // fleet only through it.
  const { publicKey } = await keypair();
  /** @type {string[]} */
  const exchanged = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    exchanged.push(new URLSearchParams(init.body).get('code') ?? '');
    return new Response(JSON.stringify({ access_token: 'ghu_t', expires_in: 28800 }), { status: 200 });
  });
  const deps = { store: memory(), env: { FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv-client', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 's' }, fetchImpl };
  const { fleet } = (await call(deps, '/fleets', { callback: 'https://their.coordinator/oauth/github/relayed', key: publicKey })).body;
  const state = `${fleet}.inner-state-1`;

  // A link straight to GitHub, never started here: no exchange, nowhere sent.
  const direct = await call(deps, `/github/callback?code=victim-code&state=${state}`, undefined, { method: 'GET' });
  assert.equal(direct.status, 400);
  assert.equal(direct.headers.get('location'), null, 'sent on to the fleet’s callback');
  assert.deepEqual(exchanged, [], 'a code was exchanged for a sign-in nobody started here');

  // The page names where the token goes, before anything leaves for GitHub.
  const shown = await call(deps, `/github/start?state=${state}`, undefined, { method: 'GET' });
  assert.equal(shown.status, 200);
  assert.match(shown.body, /their\.coordinator/);
  assert.equal(shown.headers.get('set-cookie'), null, 'the page alone started a sign-in');
  // Its button, posted from another site, starts nothing.
  const forged = await startSignIn(deps, state, 'https://elsewhere.example');
  assert.equal(forged.res.status, 403);
  assert.equal(forged.cookie, '');
  // Posted from the page: on to GitHub, with the relay's own client and callback.
  const { res, cookie } = await startSignIn(deps, state);
  assert.equal(res.status, 303);
  const authorize = new URL(/** @type {string} */ (res.headers.get('location')));
  assert.equal(`${authorize.origin}${authorize.pathname}`, 'https://github.com/login/oauth/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'Iv-client');
  assert.equal(authorize.searchParams.get('redirect_uri'), `${ORIGIN}/relay/v1/github/callback`);
  assert.equal(authorize.searchParams.get('state'), state);
  // That browser's cookie is for that sign-in and no other.
  const other = await call(deps, `/github/callback?code=other-code&state=${fleet}.inner-state-2`, undefined, { method: 'GET', cookie });
  assert.equal(other.status, 400);
  assert.deepEqual(exchanged, []);
  const back = await call(deps, `/github/callback?code=c0de&state=${state}`, undefined, { method: 'GET', cookie });
  assert.equal(back.status, 303);
  assert.ok(new URL(/** @type {string} */ (back.headers.get('location'))).searchParams.get('sealed'));
  assert.deepEqual(exchanged, ['c0de']);
  assert.match(/** @type {string} */ (back.headers.get('set-cookie')), /Max-Age=0/, 'the cookie outlived its sign-in');
});

test('the senders send an envelope that arrives made, and do not make another', async () => {
  // The relay's whole claim about a sealed notification: it forwards the
  // coordinator's ciphertext. A sender that sealed again, or sent the
  // plaintext beside it, would make that untrue.
  /** @type {any[]} */
  const posted = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 'g', expires_in: 3600 }), { status: 200 });
    posted.push(JSON.parse(init.body));
    return new Response('{}', { status: 200 });
  });
  const { privateKey: pem } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign'])
    .then(async (k) => ({ privateKey: `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey('pkcs8', k.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----` }));
  const fcm = fcmPusher({ client_email: 'a@b', private_key: pem, project_id: 'p' }, { fetchImpl });
  await fcm.send([{ token: 't', platform: 'android', pushKey: 'never-used', wire: wire('made-upstream') }], { title: 'secret title', body: 'secret body' });
  assert.equal(posted[0].message.data.e, 'made-upstream');
  assert.ok(!JSON.stringify(posted).includes('secret'), 'the plaintext travelled beside the envelope');
});

test('with forwarding off, a fleet over its cap is refused and told the cap and when it resets, and nobody else is', async () => {
  const store = memory();
  let now = Date.UTC(2026, 9, 7, 12, 0, 0);
  const deps = { store, env: {}, pusher: recorder(), now: () => now };
  const a = (await call(deps, '/fleets', {})).body;
  const b = (await call(deps, '/fleets', {})).body;
  const items = Array.from({ length: MAX_ITEMS }, (_, i) => ({ token: `t${i}`, platform: 'android', wire: wire('x') }));
  for (let i = 0; i < LIMITS.push.max / MAX_ITEMS; i++) assert.equal((await call(deps, '/push', { items }, { auth: `${a.fleet}.${a.secret}` })).status, 200);
  const over = await call(deps, '/push', { items: items.slice(0, 1) }, { auth: `${a.fleet}.${a.secret}` });
  assert.equal(over.status, 429);
  assert.equal(over.body.limit, LIMITS.push.max);
  assert.equal(over.body.resetAt, Date.UTC(2026, 9, 7, 13, 0, 0));
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.match(over.body.text, /limit of 600 an hour\. It resets at 2026-10-07T13:00:00\.000Z/);
  assert.equal((await call(deps, '/push', { items: items.slice(0, 1) }, { auth: `${b.fleet}.${b.secret}` })).status, 200, 'another fleet paid for it');
  // The window turns, and the counter is overwritten rather than added to.
  now += LIMITS.push.window;
  assert.equal((await call(deps, '/push', { items: items.slice(0, 1) }, { auth: `${a.fleet}.${a.secret}` })).status, 200);
  assert.deepEqual(store.rows.get(`n:push:${a.fleet}`), { window: Date.UTC(2026, 9, 7, 13, 0, 0), used: 1 });
});

test('the only words a provider’s answer leaves in the log are its status', () => {
  /** @type {string[]} */
  const said = [];
  const warn = console.warn;
  console.warn = (/** @type {string} */ m) => void said.push(m);
  try {
    quiet.warn('push: FCM 400 {"error":{"message":"Invalid value at message.data[0].value: Allow it? on build-server"}}');
    quiet.warn('push: a android device was skipped — token tok-123 could not be read');
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(said, ['relay: a provider refused one (400)', 'relay: a provider refused one']);
});

test('the relay Worker has observability off, so no callback URL is logged by the platform', () => {
  const toml = readFileSync(new URL('../worker/wrangler.relay.toml', import.meta.url), 'utf8');
  assert.match(toml, /^\[observability\]\nenabled = false$/m);
  assert.match(toml, /^workers_dev = false$/m);
});
