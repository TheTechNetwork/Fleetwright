// The relays, from a coordinator's side: a fleet sends through push-apn-relay
// with every envelope made before it leaves, by its binding or over HTTPS,
// and one with the App's id and not its secret signs people in to GitHub
// through the sign-in relay, the token arriving sealed to its own key. The
// sign-in relay's half is test/relay.test.js, and what is sent to
// push-apn-relay is held to its contract in push-relay-contract.test.js; this
// drives the coordinator's side.
//
//   node --test test/relay-coordinator.test.js
//
// docs/relay-terms.md, docs/push.md; issue #348.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { pusherFromEnv, relayPusher } from '../src/fleet/push.js';
import { pushRelayFromEnv } from '../src/fleet/relay/client.js';
import { answerRelay } from '../src/fleet/relay/relay.js';
import { openWith, toBase64Url } from '../src/fleet/push-crypto.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function keypair() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, jwk, publicKey: toBase64Url(raw) };
}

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

test('a phone with a key is sealed to before anything leaves for the relay', async () => {
  const phone = await keypair();
  /** @type {any[]} */
  const posted = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    posted.push({ url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true, sent: 2, dead: [] }), { status: 200 });
  });
  const pusher = relayPusher({ url: 'https://relay.test', sender: 'F'.repeat(22), secret: 'S'.repeat(43) }, { fetchImpl, now: () => 5 });
  const got = await pusher.send(
    [{ token: 'sealed-phone', platform: 'ios', pushKey: phone.publicKey }, { token: 'old-phone', platform: 'android' }],
    { title: 'build-server', body: 'Allow it?', data: { name: 'build-server' }, category: 'answer.yesno' },
  );
  assert.deepEqual(got, { sent: 2, dead: [] });
  assert.equal(posted[0].url, 'https://relay.test/v1/push');
  assert.equal(posted[0].auth, `Bearer ${'F'.repeat(22)}.${'S'.repeat(43)}`);
  assert.equal(posted[0].body.app, 'fleetwright');
  const [sealed, plain] = posted[0].body.items;
  assert.ok(!JSON.stringify(sealed).includes('Allow it?'), 'the relay was sent what the phone’s key was for');
  assert.deepEqual(await openWith(phone.privateKey, phone.publicKey, sealed.apns.payload.e), { title: 'build-server', body: 'Allow it?', data: { name: 'build-server', sentAt: '5', category: 'answer.yesno' } });
  // A phone that never registered a key gets what it would get from Apple or
  // Google anyway, and the category rides in the clear because iOS reads it
  // before anything could be decrypted. It is sealed as well, above, so a
  // phone that opens the envelope can tell when the clear one was changed.
  assert.equal(sealed.apns.payload.aps.category, 'answer.yesno');
  assert.deepEqual(plain.fcm.message.data, { name: 'build-server', sentAt: '5', category: 'answer.yesno', title: 'build-server', body: 'Allow it?' });
});

test('a phone whose key cannot be sealed to, or a relay that cannot be reached, costs that and nothing more', async () => {
  // The rule every sender keeps (#351): one bad row must not silence the
  // fleet, and a notification that cannot go is said, not thrown into the
  // event that caused it.
  const phone = await keypair();
  /** @type {any[]} */
  const bodies = [];
  /** @type {string[]} */
  const warned = [];
  const logger = { info() {}, warn: (/** @type {string} */ m) => void warned.push(m) };
  let down = false;
  const binding = {
    push: async (/** @type {any} */ body) => {
      if (down) throw new Error('Service binding target is unavailable');
      bodies.push(body);
      return { ok: true, sent: body.items.length, dead: [] };
    },
  };
  const pusher = relayPusher({ binding }, { logger });
  const phones = [
    { token: 'a1'.repeat(32), platform: 'ios', pushKey: phone.publicKey },
    { token: 'b2'.repeat(32), platform: 'ios', pushKey: 'not-a-public-key' },
    { token: 'android-token', platform: 'android' },
  ];
  assert.deepEqual(await pusher.send(phones, { title: 't', body: 'b' }), { sent: 2, dead: [] });
  assert.deepEqual(bodies[0].items.map((/** @type {any} */ i) => i.token), ['a1'.repeat(32), 'android-token']);
  assert.match(warned[0], /^push: a ios device was skipped/);
  down = true;
  assert.deepEqual(await pusher.send(phones.slice(0, 1), { title: 't', body: 'b' }), { sent: 0, dead: [], refused: 'unreachable' });
  assert.equal(warned[1], 'push: the relay could not be reached — Service binding target is unavailable');
});

test('our coordinator sends through the relay’s binding, then its own credentials, then the relay over HTTPS', async () => {
  /** @type {string[]} */
  const said = [];
  const logger = { info: (/** @type {string} */ m) => void said.push(m), warn: (/** @type {string} */ m) => void said.push(m) };
  const own = { FLEETWRIGHT_FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'a@b', private_key: 'k', project_id: 'p' }) };
  const https = { FLEETWRIGHT_PUSH_RELAY_URL: 'https://push.consultinc.group/', FLEETWRIGHT_PUSH_RELAY_SENDER: 'F'.repeat(22), FLEETWRIGHT_PUSH_RELAY_SECRET: 'S'.repeat(43) };

  // THE BINDING FIRST, even beside credentials of its own: that is the week
  // after the move, when both are deployed and the relay is what sends.
  /** @type {any[]} */
  const bound = [];
  const PUSH = { push: async (/** @type {any} */ body) => (bound.push(body), { ok: true, sent: 1, dead: [] }) };
  const pusher = pusherFromEnv({ FLEETWRIGHT_PUSH: '1', PUSH, ...own, ...https }, logger);
  assert.equal(said.at(-1), 'push: through push-apn-relay, by its service binding, with this coordinator\'s own credentials for what it refuses');
  assert.deepEqual(await pusher.send([{ token: 'a1'.repeat(32), platform: 'ios' }], { title: 't', body: 'b' }), { sent: 1, dead: [] });
  assert.equal(bound[0].app, 'fleetwright');
  // With nothing of its own to fall back on, it says so by saying nothing of it.
  said.length = 0;
  pusherFromEnv({ FLEETWRIGHT_PUSH: '1', PUSH }, logger);
  assert.deepEqual(said, ['push: through push-apn-relay, by its service binding']);
  // And still only when push is switched on.
  said.length = 0;
  pusherFromEnv({ PUSH }, logger);
  assert.match(said[0], /disabled/);

  // Without it, credentials of its own, which are how it rolls back.
  said.length = 0;
  pusherFromEnv({ FLEETWRIGHT_PUSH: '1', ...own, ...https }, logger);
  assert.ok(said.some((m) => /FCM configured/.test(m)) && !said.some((m) => /relay/.test(m)), said.join('\n'));

  // Without those, the relay over HTTPS: every coordinator that is not ours.
  said.length = 0;
  pusherFromEnv({ FLEETWRIGHT_PUSH: '1', ...https }, logger);
  assert.deepEqual(said, ['push: through the relay at https://push.consultinc.group']);
});

test('a fleet registered before Round A keeps notifying whether it changes only the address or nothing', () => {
  const old = { FLEETWRIGHT_RELAY_URL: 'https://fleet.thetech.network', FLEETWRIGHT_RELAY_FLEET: 'F'.repeat(22), FLEETWRIGHT_RELAY_SECRET: 'S'.repeat(43) };
  // NOTHING CHANGED: the old address, spoken to in its own words.
  assert.deepEqual(pushRelayFromEnv(old)?.v1, { url: 'https://fleet.thetech.network/relay', sender: 'F'.repeat(22), secret: 'S'.repeat(43), legacy: true });
  // THE ADDRESS CHANGED, the id and secret kept: they are copied to
  // push-apn-relay as a sender, and the sign-in relay keeps the old address.
  assert.deepEqual(pushRelayFromEnv({ ...old, FLEETWRIGHT_PUSH_RELAY_URL: 'https://push.consultinc.group' })?.v1,
    { url: 'https://push.consultinc.group', sender: 'F'.repeat(22), secret: 'S'.repeat(43), legacy: false });
  // Or the old name pointed straight at the new relay, which is meant as said.
  assert.equal(pushRelayFromEnv({ ...old, FLEETWRIGHT_RELAY_URL: 'https://push.consultinc.group' })?.v1?.legacy, false);
  // A sender of its own wins over the old fleet's, as a pair.
  assert.deepEqual(pushRelayFromEnv({ ...old, FLEETWRIGHT_PUSH_RELAY_SENDER: 'new-sender', FLEETWRIGHT_PUSH_RELAY_SECRET: 'new-secret' })?.v1,
    { url: 'https://fleet.thetech.network/relay', sender: 'new-sender', secret: 'new-secret', legacy: true });
  // A relay over plain HTTP is no relay: the secret would cross in the clear.
  assert.equal(pushRelayFromEnv({ ...old, FLEETWRIGHT_RELAY_URL: 'http://fleet.thetech.network' })?.v1, null);
});

test('half a new sender, or a push relay address that is not one, is said and sends nowhere', () => {
  // Mixed with the old fleet's other half, a new sender went out with an old
  // secret and was refused on every notification; a mistyped address fell
  // back to the old one without a word.
  const old = { FLEETWRIGHT_RELAY_URL: 'https://fleet.thetech.network', FLEETWRIGHT_RELAY_FLEET: 'F'.repeat(22), FLEETWRIGHT_RELAY_SECRET: 'S'.repeat(43) };
  /** @type {string[]} */
  const warned = [];
  const logger = { warn: (/** @type {string} */ m) => void warned.push(m) };
  assert.equal(pushRelayFromEnv({ ...old, FLEETWRIGHT_PUSH_RELAY_SENDER: 'new-sender' }, logger)?.v1, null);
  assert.match(warned[0], /FLEETWRIGHT_PUSH_RELAY_SENDER and FLEETWRIGHT_PUSH_RELAY_SECRET go together/);
  assert.equal(pushRelayFromEnv({ ...old, FLEETWRIGHT_PUSH_RELAY_URL: 'push.consultinc.group' }, logger), null);
  assert.match(warned[1], /FLEETWRIGHT_PUSH_RELAY_URL is not an https origin/);
});

test('a coordinator with only the old names notifies as before while the old relay delivers, and the same once it forwards', async () => {
  // The whole path, the coordinator's half and the old relay's, in both of
  // the old relay's states: what this coordinator sends there has to be what
  // that relay delivers, and what it hands on.
  const env = { FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_RELAY_URL: 'https://fleet.example', FLEETWRIGHT_RELAY_FLEET: '', FLEETWRIGHT_RELAY_SECRET: '' };
  const store = memory();
  /** @type {any[]} */
  const delivered = [];
  /** @type {any[]} */
  const forwarded = [];
  const relayEnv = /** @type {Record<string, string>} */ ({});
  const relayDeps = {
    store,
    env: relayEnv,
    pusher: { async send(/** @type {any[]} */ devices, /** @type {any} */ message) { delivered.push({ devices, message }); return { sent: devices.length, dead: [] }; } },
    fetchImpl: /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
      forwarded.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, sent: 1, dead: [] }), { status: 200 });
    }),
  };
  const { fleet, secret } = await (await answerRelay(new Request('https://fleet.example/relay/v1/fleets', { method: 'POST', body: '{}' }), relayDeps)).json();
  const coordinatorFetch = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => answerRelay(new Request(String(url), init), relayDeps));
  const pusher = relayPusher(/** @type {any} */ (pushRelayFromEnv({ ...env, FLEETWRIGHT_RELAY_FLEET: fleet, FLEETWRIGHT_RELAY_SECRET: secret })?.v1), { fetchImpl: coordinatorFetch });
  const phone = [{ token: 'a1'.repeat(32), platform: 'ios' }];
  const message = { title: 'build-server', body: 'Allow it?', category: 'answer.yesno' };

  assert.deepEqual(await pusher.send(phone, message), { sent: 1, dead: [] });
  assert.equal(delivered.length, 1, 'the old relay did not deliver it');
  assert.equal(delivered[0].message.category, 'answer.yesno');
  assert.equal(forwarded.length, 0);

  relayEnv.FLEETWRIGHT_RELAY_FORWARD_PUSH = '1';
  assert.deepEqual(await pusher.send(phone, message), { sent: 1, dead: [] });
  assert.equal(delivered.length, 1);
  assert.equal(forwarded[0].url, 'https://push.consultinc.group/v1/push');
  assert.equal(forwarded[0].body.items[0].apns.payload.aps.category, 'answer.yesno');
});

test('a fleet of more phones than the relay takes in one request is sent in pages, all of them', async () => {
  // The relay refuses more than 100 items, or 64 KiB, whole, and a fleet
  // holds up to 150 phones: in one request, a notification to all of them
  // reached none.
  const phone = await keypair();
  /** @type {any[]} */
  const bodies = [];
  const binding = { push: async (/** @type {any} */ body) => {
    bodies.push(body);
    if (body.items.length > 100 || new TextEncoder().encode(JSON.stringify(body)).byteLength > 64 * 1024) return { ok: false, error: { code: 'invalid_request', text: 'too many' } };
    return { ok: true, sent: body.items.length, dead: [body.items[0].token] };
  } };
  const devices = Array.from({ length: 150 }, (_, i) => ({ token: `${i}`.padStart(64, '0'), platform: i % 2 ? 'ios' : 'android', pushKey: phone.publicKey }));
  const r = await relayPusher({ binding }).send(devices, { title: 'pve-2', body: 'is not answering' });
  assert.equal(r.sent, 150);
  assert.ok(bodies.length >= 2, 'sent in one request');
  assert.equal(r.dead.length, bodies.length, 'the dead tokens of a page were lost');
  assert.deepEqual(bodies.flatMap((b) => b.items.map((/** @type {any} */ i) => i.token)), devices.map((d) => d.token));
});

test('a phone the relay would refuse is left out, said without its token, and the rest are sent', async () => {
  // One item the relay refuses refuses the request it is in, so one phone
  // with a token past the relay's 400 characters silenced every phone sent
  // with it (#351's rule, broken one level up). A collapse id the relay would
  // refuse is taken off instead: the notification goes without it.
  const long = 'x'.repeat(401);
  /** @type {any[]} */
  const bodies = [];
  /** @type {string[]} */
  const warned = [];
  const binding = { push: async (/** @type {any} */ body) => (bodies.push(body), { ok: true, sent: body.items.length, dead: [] }) };
  const pusher = relayPusher({ binding }, { logger: { info() {}, warn: (/** @type {string} */ m) => void warned.push(m) } });
  const r = await pusher.send(
    [{ token: long, platform: 'android' }, { token: 'a1'.repeat(32), platform: 'ios' }],
    { title: 't', body: 'b', data: { name: 'bygg-ö-server' } },
  );
  assert.equal(r.sent, 1);
  assert.deepEqual(bodies[0].items.map((/** @type {any} */ i) => i.token), ['a1'.repeat(32)]);
  assert.equal(bodies[0].items[0].apns.headers['apns-collapse-id'], undefined);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^push: a android device was left out, because its token is 401 characters/);
  assert.ok(!warned[0].includes(long), 'the token went to the log');
});

test('what the relay refuses goes with this coordinator’s own credentials while it has them, and a test push says the relay refused', async () => {
  // A binding to a relay that stopped taking our notifications, unauthorised
  // or with no APNs key or simply failing, was a log line and nothing else,
  // and a test push said nothing was configured. Its cap is the one refusal
  // that is waited out rather than gone round.
  /** @type {string} */
  let answer = 'app_has_no_apns';
  const binding = { push: async () => (answer === 'limited'
    ? { ok: false, limited: true, limit: 600, resetAt: Date.UTC(2026, 11, 10, 13), error: { code: 'limited', text: 'Over.' } }
    : { ok: false, error: { code: answer, text: 'No.' } }) };
  /** @type {string[]} */
  const own = [];
  const fallback = { async send(/** @type {any[]} */ devices) { own.push(...devices.map((d) => d.token)); return { sent: devices.length, dead: [] }; } };
  /** @type {string[]} */
  const warned = [];
  const logger = { info() {}, warn: (/** @type {string} */ m) => void warned.push(m) };
  const phone = [{ token: 'a1'.repeat(32), platform: 'ios' }];
  assert.deepEqual(await relayPusher({ binding }, { logger, fallback }).send(phone, { title: 't', body: 'b' }), { sent: 1, dead: [] });
  assert.deepEqual(own, ['a1'.repeat(32)]);
  assert.match(warned.join('\n'), /own credentials instead, because the relay refused \(app_has_no_apns\)/);
  answer = 'limited';
  assert.deepEqual(await relayPusher({ binding }, { logger, fallback }).send(phone, { title: 't', body: 'b' }), { sent: 0, dead: [], refused: 'limited' });
  assert.equal(own.length, 1, 'a cap was gone round');

  // With nothing to fall back on, the person who asked for a test is told.
  answer = 'unauthorised';
  const core = new CoordinatorCore({ logger: quiet, push: relayPusher({ binding }, { logger }) });
  await core.registerDevice({ platform: 'ios', token: 'a1'.repeat(32) });
  const tested = await core.testPush(null);
  assert.equal(tested.ok, false);
  assert.equal(tested.error.code, 'relay_refused');
  assert.match(tested.text, /The push relay refused it \(unauthorised\)/);
  assert.doesNotMatch(tested.text, /logging notifications/);
});

test('a GitHub sign-in goes out through the relay and comes back sealed to this coordinator, once', async () => {
  const coord = await keypair();
  const store = memory();
  const github = /** @type {any} */ (async () => new Response(JSON.stringify({ access_token: 'ghu_relayed', expires_in: 28800 }), { status: 200 }));
  const relayDeps = { store, env: { FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv-public', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'ours' }, fetchImpl: github };
  const relayCall = async (/** @type {string} */ path, /** @type {RequestInit} */ init) => answerRelay(new Request(`https://relay.test/relay/v1${path}`, init), relayDeps);
  const registered = await (await relayCall('/fleets', { method: 'POST', body: JSON.stringify({ callback: 'https://their.fleet/oauth/github/relayed', key: coord.publicKey }) })).json();

  // THE COORDINATOR: the App's id and no secret, and the relay registration.
  const core = new CoordinatorCore({
    logger: quiet,
    githubApp: { clientId: 'Iv-public' },
    oauthRelay: { url: 'https://relay.test', fleet: registered.fleet, privateJwk: coord.jwk, publicKey: coord.publicKey },
  });
  /** @type {any[]} */
  const dispatched = [];
  core.dispatch = async (/** @type {any} */ spec) => (dispatched.push(spec), { ok: true });
  const reply = { ok: true, connections: { catalogue: [{ provider: 'github', url: 'https://github.com/settings/tokens/new', codeChallenge: 'A'.repeat(43) }], connected: [] } };
  const offered = core.offerOauth(reply, 'box', 'eli@example.com', 'https://their.fleet');
  const start = new URL(offered.connections.catalogue[0].url);
  assert.equal(`${start.origin}${start.pathname}`, 'https://relay.test/relay/v1/github/start', 'not sent to the relay’s page');
  const [fleet, state] = /** @type {string} */ (start.searchParams.get('state')).split('.');
  assert.equal(fleet, registered.fleet);

  // The relay's page names this coordinator, and its button sends the person
  // on to GitHub with the relay's callback, in a browser that now holds the
  // cookie the callback asks for.
  assert.match(await (await relayCall(`/github/start${start.search}`, { method: 'GET' })).text(), /their\.fleet/);
  const sent = await relayCall('/github/start', {
    method: 'POST',
    headers: { origin: 'https://relay.test', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state: `${fleet}.${state}` }).toString(),
  });
  const authorize = new URL(/** @type {string} */ (sent.headers.get('location')));
  assert.equal(authorize.searchParams.get('client_id'), 'Iv-public');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://relay.test/relay/v1/github/callback', 'not sent to the relay');
  assert.equal(authorize.searchParams.get('code_challenge'), null, 'a challenge whose verifier no exchange here can use');
  const cookie = /** @type {string} */ (sent.headers.get('set-cookie')).split(';')[0];

  // GitHub sends the person to the relay, which sends them back here.
  const back = new URL(/** @type {string} */ ((await relayCall(`/github/callback?code=c0de&state=${fleet}.${state}`, { method: 'GET', headers: { cookie } })).headers.get('location')));
  assert.equal(back.searchParams.get('state'), state);
  // The coordinator's page hands the sealed token on and opens nothing; the
  // app or `/me` finishes it as the person who started it.
  const landed = core.relayedGithubCallback({ state: back.searchParams.get('state'), sealed: back.searchParams.get('sealed'), error: back.searchParams.get('error') });
  assert.equal(landed.finish?.sealed, back.searchParams.get('sealed'));
  assert.deepEqual(dispatched, [], 'the page a browser lands on stored something');
  const eli = { email: 'eli@example.com', admin: false };
  const done = await core.finishRelayedGithubAuthorization({ state: landed.finish.state, sealed: landed.finish.sealed, requester: eli });
  assert.equal(done.ok, true, done.text);
  assert.deepEqual(dispatched.map((d) => [d.verb, d.params.provider, d.params.secret, d.preferHost, d.actor]), [['link', 'github', 'ghu_relayed', 'box', 'eli@example.com']]);
  assert.ok(!dispatched.some((d) => d.verb === 'renew'), 'renewal material deposited with no secret anywhere to renew with');

  // ONCE: the same URL again is refused.
  const again = await core.finishRelayedGithubAuthorization({ state, sealed: back.searchParams.get('sealed'), requester: eli });
  assert.equal(again.ok, false);
  assert.match(again.text, /expired or was already used/);
});

test('a sealed token made for another sign-in, or a flow not made for the relay, connects nothing', async () => {
  const coord = await keypair();
  const { sealTo } = await import('../src/fleet/push-crypto.js');
  const core = new CoordinatorCore({ logger: quiet, githubApp: { clientId: 'Iv' }, oauthRelay: { url: 'https://relay.test', fleet: 'F'.repeat(22), privateJwk: coord.jwk, publicKey: coord.publicKey } });
  /** @type {any[]} */
  const dispatched = [];
  core.dispatch = async (/** @type {any} */ spec) => (dispatched.push(spec), { ok: true });
  // Anybody can seal to a public key; nobody can seal it for a state they never saw.
  core.pendingGithub.mint({ state: 'the-real-state', hostId: 'box', email: 'a@b.com', relayed: true });
  const forged = await sealTo(coord.publicKey, { state: 'some-other-state', accessToken: 'ghu_attacker' });
  const a = { email: 'a@b.com', admin: false };
  const r = await core.finishRelayedGithubAuthorization({ state: 'the-real-state', sealed: forged, requester: a });
  assert.equal(r.ok, false);
  assert.match(r.text, /not made for this link/);
  // A direct-exchange flow cannot be finished with a sealed token.
  core.pendingGithub.mint({ state: 'direct-state', hostId: 'box', email: 'a@b.com' });
  const sealed = await sealTo(coord.publicKey, { state: 'direct-state', accessToken: 'ghu_x' });
  assert.equal((await core.finishRelayedGithubAuthorization({ state: 'direct-state', sealed, requester: a })).ok, false);
  // What the relay said, in this coordinator's words, never the query's.
  assert.match(core.relayedGithubCallback({ state: 'denied-state', error: 'denied' }).text, /not authorised/);
  assert.deepEqual(dispatched, []);
});
