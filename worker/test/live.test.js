// The Worker, running in workerd — the runtime it actually ships to.
//
// WHY THIS FILE EXISTS. The fleet went down because the event ring outgrew
// Durable Object storage's 128KiB value limit, the failed put was an unhandled
// rejection, and an unhandled rejection ABORTS THE OBJECT — every host socket
// reset, every phone request died. No test could have seen it coming, because
// no test ran the Worker in its own runtime: CoordinatorCore was tested in
// Node, where storage has no limits and a floating rejection kills nothing.
// verify.sh checked that the Worker *bundles*. The bug lived entirely in the
// gap between those two.
//
// So this boots the real worker.js under workerd via wrangler's unstable_dev,
// enrols a real host with the host's own identity code, opens the real
// WebSocket, and floods the event ring with maximum-size events. The assertion
// is the one that was false in production: the socket stays up and the
// coordinator keeps answering.
//
// AN HONEST LIMIT, found by reverting the fix and watching this pass anyway:
// local workerd does NOT enforce the production 128KiB storage-value limit, so
// this flood cannot reproduce that exact abort. The size contract is pinned by
// test/event-ring-size.test.js at the root, and the .catch on the persist
// makes even an unenforced limit non-fatal. What THIS file guards is the layer
// nothing else executes at all: the routes, the enrolment pin flow, the signed
// handshake, the upgrade, and a socket that survives real traffic — it caught
// the hardcoded healthz protocol within a minute of first running.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { enrol, proveIdentity } from '../../src/fleet/host/identity.js';
import { PROTOCOL_VERSION } from '../../src/fleet/protocol/intents.js';

const requireWorker = createRequire(new URL('../package.json', import.meta.url));

// The project's own WebSocket client — the one the sidecar ships with. Not the
// `ws` package: that resolved on the machine this was written on from a Debian
// SYSTEM package (/usr/share/nodejs/ws), passed every local run, and then
// failed on CI with MODULE_NOT_FOUND — a dependency that was never declared
// anywhere and worked by coincidence. Using the in-repo client also means the
// handshake below exercises the exact frames a real host sends, over the same
// platform WebSocket the sidecar dials with.
import { connectHostSocket } from '../../test/helpers/host-socket.js';
import { startIssuer, signInAt } from '../../test/helpers/stub-issuer.js';

// THE FLEET'S ADMIN, signed in through the issuer below as the address the
// deployment names its first admin. There is no token to stand in for one:
// what an admin does in this suite, it does with a credential a sign-in issued.
const FIRST_ADMIN = 'founder@example.test';
let ADMIN;
let worker;
let origin;

// A SIGN-IN PROVIDER ON LOOPBACK, which is how anybody is in this fleet at
// all, its admin included (test/helpers/stub-issuer.js). Its tokens are
// signed there, for addresses at example.test.
const AUDIENCE = 'live-test-app';
let issuer;
let issuerUrl;

/** A device credential for `email`, from a token this issuer signed, through the real sign-in route. */
async function signIn(email) {
  return signInAt(origin, await issuer.token(email, AUDIENCE));
}

before(async () => {
  // Fresh state every run. workerd persists DO storage under .wrangler/state,
  // so a host enrolled by the previous run is still enrolled in this one — and
  // the enrolment code correctly refuses to replace a key with a pin minted
  // for adding a new box.
  const { rm } = await import('node:fs/promises');
  await rm(new URL('../.wrangler/state', import.meta.url), { recursive: true, force: true });

  issuer = await startIssuer();
  issuerUrl = issuer.url;
  await boot();
  ADMIN = await signIn(FIRST_ADMIN);
});

/** Start workerd on this fleet's stored state, as a deploy or an eviction rebuilds it. */
async function boot() {
  const { unstable_dev } = await import(requireWorker.resolve('wrangler'));
  worker = await unstable_dev(new URL('../src/worker.js', import.meta.url).pathname, {
    config: new URL('../wrangler.toml', import.meta.url).pathname,
    local: true,
    logLevel: 'error',
    // FLEETWRIGHT_PUSH with no credentials and no binding: a self-hosted
    // coordinator's push, which sends through push-apn-relay over HTTPS once
    // it is registered, and makes its relay key at its first start.
    vars: { FLEETWRIGHT_FIRST_ADMIN: FIRST_ADMIN, FLEETWRIGHT_AUTH_ISSUERS: issuerUrl, FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE, FLEETWRIGHT_AUTH_ALLOW: '@example.test', FLEETWRIGHT_PUSH: '1' },
    experimental: { disableExperimentalWarning: true },
  });
  origin = `http://${worker.address}:${worker.port}`;
}

after(async () => {
  await worker?.stop();
  issuer?.close();
});

/** A real host: generate a key, spend a pin, prove, connect. `extra` is more of its first health frame. */
async function connectHost(hostId, extra = {}) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);

  const minted = await fetch(`${origin}/api/enroll`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}` },
  }).then((r) => r.json());
  assert.ok(minted.code, `no pin minted: ${JSON.stringify(minted)}`);

  await enrol({ origin, code: minted.code, hostId, publicJwk });
  const { nonce, proof } = await proveIdentity({ origin, hostId, privateJwk });

  const ws = await connectHostSocket(`${origin.replace('http', 'ws')}/host/connect?hostId=${hostId}`, {
    headers: { 'x-fleet-nonce': nonce, 'x-fleet-proof': proof },
  });

  // Volunteer health, as the real sidecar does on connect. Load-bearing, and
  // the first draft of the round-trip test proved it by omission: the
  // scheduler refuses to place work on a host with no health report —
  // "unknown (connected, no health report yet)" — so a connected-but-silent
  // host is reachable for reads and unplaceable for work. Which is correct,
  // and is itself worth having pinned by a test that had to learn it.
  ws.send(JSON.stringify({
    kind: 'health',
    hostId,
    health: {
      hostId,
      labels: [],
      hub: { reachable: true, host: hostId },
      // The protocol it speaks, as every real sidecar reports. Without it
      // the coordinator cannot tell this host can take a v7 `task`, and
      // refuses one rather than starting the session idle.
      protocol: PROTOCOL_VERSION,
      maxSessions: 5,
      running: 0,
      free: 5,
      resumable: [],
      sessions: [],
      ...extra,
    },
  }));
  return ws;
}

test('flooding the event ring does not take down the fleet', async () => {
  const ws = await connectHost('live-box');

  let closed = null;
  ws.on('close', (code, reason) => { closed = `${code} ${reason}`; });

  // 220 events at the maximum the coordinator accepts: 500 chars of text and
  // ~500 of url. Serialised, this is roughly double the 128KiB DO storage
  // limit — the exact overflow that aborted the object in production.
  for (let i = 0; i < 220; i++) {
    ws.send(JSON.stringify({
      kind: 'event',
      event: 'session.ended',
      name: `session-${i}`,
      text: 'x'.repeat(500),
      url: `https://example.com/${'y'.repeat(470)}`,
    }));
  }
  // Let workerd drain the frames and run the coalesced persist.
  await new Promise((r) => setTimeout(r, 1500));

  assert.equal(closed, null, `the host socket was reset: ${closed} — the object aborted`);

  // And the coordinator is still a coordinator: it answers, and the host that
  // delivered the flood is still listed as connected.
  const snap = await fetch(`${origin}/api/hosts`, {
    headers: { authorization: `Bearer ${ADMIN}` },
  }).then((r) => r.json());
  assert.equal(snap.ok, true);
  assert.ok(Array.isArray(snap.events), 'events survived');

  // One more frame round-trips, so the socket is live rather than half-dead.
  ws.send(JSON.stringify({ kind: 'event', event: 'session.ended', name: 'after-the-flood', text: 'still here' }));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(closed, null, 'the socket died on the frame after the flood');

  ws.close();
});


test('an intent round-trips: phone in, host out, reply back', async () => {
  // The whole outage, as a test. The app POSTs an intent, the DO validates and
  // places it, the frame crosses the real WebSocket, the host answers, and the
  // reply comes back to the caller with the hostId attached. Tonight this path
  // died in the middle — the app saw "network connection was lost" and the
  // host saw ECONNRESET — and nothing in CI walked it end to end.
  const ws = await connectHost('roundtrip-box');
  let closed = null;
  ws.on('close', (code, reason) => { closed = `${code} ${reason}`; });

  // The fake host answers like the sidecar does: echo the id, claim success.
  const seen = [];
  ws.on('message', (text) => {
    const intent = JSON.parse(text);
    seen.push(intent);
    ws.send(JSON.stringify({
      v: intent.v,
      kind: 'reply',
      id: intent.id,
      ok: true,
      text: `handled ${intent.verb}`,
      sessions: [],
    }));
  });

  const reply = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      verb: 'start',
      // The v2 fields, through the REAL coordinator. The protocol bump exists
      // for these; if the DO builds a v1 intent or drops the params, this is
      // where it shows.
      // And v7's `task`, the protocol's first `raw` param a start carries: its
      // byte bound was counted with Node's Buffer, which this Worker does not
      // have, and every start with a task threw a 500 in production.
      params: { title: 'refactor auth', brief: 'split the token check out', task: 'Split the token check out.\n  Then run the tests.' },
      // PINNED to this test's own host. Unpinned, the scheduler may place on
      // an earlier test's host whose socket closed a beat ago but whose
      // disconnect has not landed — nobody answers, and the test spends 60s
      // failing about placement when its subject is the wire. Placement has
      // its own test; this one is about what crosses the socket.
      host: 'roundtrip-box',
      id: 'live-roundtrip-0001',
    }),
  }).then((r) => r.json());

  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 200));
  assert.match(reply.text, /handled start/);
  assert.equal(reply.hostId, 'roundtrip-box');

  // What actually crossed the wire to the host.
  assert.equal(seen.length, 1);
  const intent = seen[0];
  assert.equal(intent.kind, 'intent');
  assert.equal(intent.verb, 'start');
  assert.equal(intent.id, 'live-roundtrip-0001', 'the idempotency key must be the caller\'s, not a fresh one');
  assert.equal(intent.params.title, 'refactor auth');
  assert.equal(intent.params.brief, 'split the token check out');
  assert.equal(intent.params.task, 'Split the token check out.\n  Then run the tests.', 'a task crosses the wire word for word');
  // The version the DO sends is the version this build speaks — a literal here
  // is the healthz bug on the write path.
  const { PROTOCOL_VERSION } = await import('../../src/fleet/protocol/intents.js');
  assert.equal(intent.v, PROTOCOL_VERSION);

  assert.equal(closed, null, `the socket died during the round trip: ${closed}`);
  ws.close();
});

test('a host that answers with garbage does not take the object down', async () => {
  // The reply path is the DO parsing bytes a remote machine chose. Tonight
  // proved what one uncaught throw in that position costs, so the hostile
  // shapes get sent from a REAL socket: non-JSON, a reply with no id, a reply
  // for an id nobody is waiting on, and a frame of a kind that does not exist.
  const ws = await connectHost('garbage-box');
  let closed = null;
  ws.on('close', (code, reason) => { closed = `${code} ${reason}`; });

  ws.send('not json at all {{{');
  ws.send(JSON.stringify({ kind: 'reply' }));
  ws.send(JSON.stringify({ kind: 'reply', id: 'nobody-waits-for-this-1' }));
  ws.send(JSON.stringify({ kind: 'no-such-kind', id: 'x'.repeat(64) }));
  await new Promise((r) => setTimeout(r, 600));

  assert.equal(closed, null, `garbage from a host reset its socket: ${closed}`);

  // And the coordinator still coordinates.
  const health = await fetch(`${origin}/healthz`).then((r) => r.json());
  assert.equal(health.ok, true);
  ws.close();
});


test('one mute host does not stall the fleet for everyone', async () => {
  // The question that unravelled the outage, asked by the person watching it:
  // "is it possible that if not all hosts are reachable the app breaks?" Yes —
  // the fan-out waited the FULL intent timeout (60s here) for every host under
  // Promise.all, so one connected-but-mute socket made every /list take a
  // minute, and every phone gave up first. One member refusing to answer a
  // question priced the whole fleet.
  const talker = await connectHost('talker-box');
  const mute = await connectHost('mute-box');
  let muteClosed = null;
  mute.on('close', (code, reason) => { muteClosed = `${code} ${reason}`; });

  talker.on('message', (text) => {
    const intent = JSON.parse(String(text));
    if (intent.kind !== 'intent') return;
    talker.send(JSON.stringify({
      v: intent.v, kind: 'reply', id: intent.id, ok: true,
      text: 'talker answered', sessions: [{ name: 'from-the-talker', status: 'running' }],
    }));
  });
  // The mute host receives and says nothing, exactly like a half-open socket
  // from a reconnect storm — or the first probe run against production, which
  // demonstrated this failure by accident on a real fleet.

  const started = Date.now();
  const reply = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'list', params: {}, id: 'live-fanout-mute-001' }),
  }).then((r) => r.json());
  const elapsed = Date.now() - started;

  // The healthy host's answer arrives, attributed; the mute one degrades ITS
  // OWN entry; and the whole thing costs the fan-out deadline, not the intent
  // timeout. 15s of headroom over the 10s deadline, far under the old 60s.
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 200));
  assert.ok(elapsed < 15_000, `fan-out took ${elapsed}ms — the mute host set the price again`);
  assert.ok(reply.sessions.some((s) => s.name === 'from-the-talker' && s.hostId === 'talker-box'));
  const muteResult = reply.hosts.find((h) => h.hostId === 'mute-box');
  assert.ok(muteResult, `mute-box missing from fan-out: ${JSON.stringify(reply.hosts)}`);
  assert.equal(muteResult.ok, false);
  assert.equal(muteResult.error?.code, 'host_timeout');

  assert.equal(muteClosed, null, 'being slow must not get a host disconnected — only ignored');
  talker.close();
  mute.close();
});


test('a start with a chosen host lands on that host', async () => {
  // End to end through the real runtime: the app names a host beside the
  // intent, the DO places on exactly that host, and the intent that crosses
  // the wire carries NO host parameter -- a host would refuse one, since
  // `start` does not declare it.
  const chosen = await connectHost('chosen-box');
  const other = await connectHost('other-box');
  const arrived = { chosen: [], other: [] };
  const answer = (ws, bucket) => (text) => {
    const intent = JSON.parse(String(text));
    if (intent.kind !== 'intent') return;
    bucket.push(intent);
    ws.send(JSON.stringify({ v: intent.v, kind: 'reply', id: intent.id, ok: true, text: 'started here' }));
  };
  chosen.on('message', answer(chosen, arrived.chosen));
  other.on('message', answer(other, arrived.other));

  const reply = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'start', params: {}, host: 'chosen-box', id: 'live-pick-0001' }),
  }).then((r) => r.json());

  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 160));
  assert.equal(arrived.chosen.length, 1, 'the chosen host got the work');
  assert.equal(arrived.other.length, 0, 'the other host got none of it');
  assert.equal(arrived.chosen[0].params.host, undefined, 'the preference must never leak into the intent');

  const refused = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'start', params: {}, host: 'no-such-box', id: 'live-pick-0002' }),
  }).then((r) => r.json());
  assert.equal(refused.ok, false);
  assert.match(refused.text, /not a host this fleet knows/);

  chosen.close();
  other.close();
});

test('a lasting machine through the Worker is taken only signed, and an unsigned one is sent nowhere', async () => {
  // Protocol 32 (docs/hypervisors.md, "A lasting machine"): the Durable
  // Object knows the verb, and a request nobody signed on a phone is refused
  // in words before a join token is minted or any box is sent a thing. The
  // rest of who may is test/lasting-coordinator.test.js, against the same core.
  const box = await connectHost('lasting-box');
  const arrived = [];
  box.on('message', (text) => {
    const intent = JSON.parse(String(text));
    if (intent.kind === 'intent') arrived.push(intent);
  });
  const reply = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'lasting', params: { op: 'make', name: 'lab-box', template: '11111111-2222-8333-8444-555555555555' }, host: 'lasting-box', id: 'live-lasting-0001' }),
  }).then((r) => r.json());
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, 'signature_required', JSON.stringify(reply).slice(0, 200));
  assert.match(reply.text, /^lasting-box makes a lasting machine only as you signed it, and this request was not signed\. Ask again from the hypervisor’s page in the Fleetwright app\. Nothing was made\.$/);
  assert.equal(arrived.length, 0, 'no box was sent anything');
  box.close();
});

test('a message for a running session goes through the Worker to its machine, for its own person and not for an admin', async () => {
  // Protocol 34. In workerd because everything this verb adds to the
  // coordinator runs on a path Node's tests cannot stand in for: the words
  // are bounded and counted in UTF-8 bytes with no Buffer to do it (the v7
  // `task` threw a 500 here for exactly that), the record's line is written
  // from that count, and who the asker is comes from a real sign-in. Who may
  // send, in full, is test/send-coordinator.test.js against the same core.
  const alice = await signIn('alice@example.test');
  const words = 'Stop: that is the wrong branch.\n\nUse “release/2” — naïve façade ✓ 🧪';
  const ws = await connectHost('send-box', { running: 1, free: 4, sessions: [{ name: 'alices', status: 'running', createdBy: 'fleet:alice@example.test' }] });
  const arrived = [];
  ws.on('message', (text) => {
    const intent = JSON.parse(String(text));
    if (intent.kind !== 'intent') return;
    arrived.push(intent);
    ws.send(JSON.stringify({ v: intent.v, kind: 'reply', id: intent.id, ok: true, text: 'It is working. Your message is next in line.', sent: 'queued', position: 1, queuedMessages: 1, why: 'working' }));
  });
  await new Promise((r) => setTimeout(r, 400));
  const send = (credential, id) => fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'send', params: { name: 'alices', text: words, interrupt: 'yes' }, host: 'send-box', id }),
  }).then((r) => r.json());

  // The fleet's admin can see the session and stop it, and cannot type into it.
  const admin = await send(ADMIN, 'live-send-0001');
  assert.equal(admin.error?.code, 'not_yours', JSON.stringify(admin).slice(0, 200));
  assert.match(admin.text, /^"alices" is alice@example\.test’s session, and only the person a session belongs to can type into it\./);
  assert.equal(arrived.length, 0, 'an admin’s message reached the machine');

  // Its own person: the words cross the socket exactly, and the machine's
  // answer comes back with the fields a phone reads.
  const reply = await send(alice, 'live-send-0002');
  assert.equal(reply.ok, true, JSON.stringify(reply).slice(0, 200));
  assert.deepEqual([reply.sent, reply.position, reply.queuedMessages, reply.why], ['queued', 1, 1, 'working']);
  assert.equal(arrived.length, 1);
  assert.deepEqual(arrived[0].params, { name: 'alices', text: words, interrupt: 'yes' });
  assert.equal(arrived[0].actor, 'alice@example.test');
  assert.equal(arrived[0].v, PROTOCOL_VERSION);

  // The record names who sent it and how much, counted in bytes, and the
  // machine's report becomes the fleet's own sentence. Neither holds a word
  // of the message.
  ws.send(JSON.stringify({ kind: 'event', event: 'session.message-queued', name: 'alices', by: 'fleet:alice@example.test', bytes: new TextEncoder().encode(words).length, position: 1, text: 'the machine’s own words' }));
  await new Promise((r) => setTimeout(r, 400));
  const events = await fetch(`${origin}/api/events`, { headers: { authorization: `Bearer ${ADMIN}` } }).then((r) => r.json());
  const bytes = new TextEncoder().encode(words).length;
  const about = events.events.filter((e) => e.name === 'alices').map((e) => e.text);
  assert.ok(about.includes(`alice@example.test asked for send alices: a message of ${bytes} bytes, with an interrupt`), JSON.stringify(about));
  assert.ok(about.includes(`A message of ${bytes} bytes from alice@example.test is waiting to be typed, next in line.`), JSON.stringify(about));
  assert.doesNotMatch(JSON.stringify(events), /wrong branch|release\/2|the machine’s own words/);
  ws.close();
});

test('healthz reports the protocol version of the code that is running', async () => {
  // Asserted here as well as in the source grep, because this is the REAL
  // runtime answering — the hardcoded 1 this catches was live for two days
  // and pointed an outage investigation at the one thing that was not wrong.
  const { PROTOCOL_VERSION } = await import('../../src/fleet/protocol/intents.js');
  const health = await fetch(`${origin}/healthz`).then((r) => r.json());
  assert.equal(health.protocol, PROTOCOL_VERSION);
});

test('the push relay’s pages reach the fleet object with no credential, GET only', async () => {
  // In workerd because the key is made with the runtime's WebCrypto and kept
  // in Durable Object storage, and the front door has to route an
  // unauthenticated GET to the object rather than refuse it at the gate, in
  // single mode, which is the only mode this base has (worker.js).
  const page = await fetch(`${origin}/.well-known/push-apn-relay`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const doc = JSON.parse(await page.text());
  assert.deepEqual(Object.keys(doc).sort(), ['app', 'key', 'kid', 'v']);
  assert.match(doc.key, /^[A-Za-z0-9_-]{87}$/);
  // A challenge the object is not answering is the object's 404, not the
  // gate's 401: it got there.
  const challenge = await fetch(`${origin}/.well-known/push-apn-relay/${'A'.repeat(43)}`);
  assert.equal(challenge.status, 404);
  assert.equal(((await challenge.json())).error.code, 'not_found');
  assert.equal((await fetch(`${origin}/.well-known/push-apn-relay/${'A'.repeat(43)}`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${origin}/.well-known/push-apn-relay`, { method: 'POST' })).status, 405);
  // The same key again: it is kept, not made per request.
  assert.equal((await fetch(`${origin}/.well-known/push-apn-relay`).then((r) => r.json())).key, doc.key);
});

test('a person’s own engine sign-in on a box is shown to that person and to nobody else, the admin included', async () => {
  // In workerd because the tag a box writes for a person is worked out here
  // from the address the coordinator verified, by a SHA-256 of its own: the
  // Worker has no node:crypto, and the snapshot that draws every phone is
  // synchronous (src/fleet/coordinator/owner-tag.js).
  const { createHash } = await import('node:crypto');
  const tag = (email) => `person.${createHash('sha256').update(email).digest('hex').slice(0, 16)}`;
  // The fleet's named first admin, signed in on a second device; the other
  // two are members.
  const admin = await signIn(FIRST_ADMIN);
  const alice = await signIn('alice@example.test');
  const bob = await signIn('bob@example.test');
  const since = Date.now() - 60_000;
  const ws = await connectHost('own-signin-box', {
    sandboxed: true,
    engines: ['claude-code', 'codex'],
    engineSignins: [{ owner: tag('alice@example.test'), engine: 'codex', since }],
  });
  await new Promise((r) => setTimeout(r, 400));
  const seenBy = async (credential) => {
    const snap = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${credential}` } }).then((r) => r.json());
    assert.equal(snap.ok, true, JSON.stringify(snap).slice(0, 200));
    return snap.hosts.find((h) => h.hostId === 'own-signin-box')?.health?.engineSignins;
  };
  assert.deepEqual(await seenBy(alice), [{ owner: tag('alice@example.test'), engine: 'codex', since }]);
  assert.deepEqual(await seenBy(bob), []);
  assert.deepEqual(await seenBy(admin), []);
  ws.close();
});

test('a join token is made with a credential, spent with none, cancelled, and outlives a restart', async () => {
  // Through the real front door: /api/enroll/join must be on worker.js's list
  // of routes a machine reaches with no credential, or the Durable Object
  // never sees it, and /api/join-tokens must not be. Then a restart, which is
  // what an eviction is here, between the mint and the spend and again after
  // the spend: a token lives for days, and a spending forgotten would let a
  // copy pass for an unknown token.
  const auth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  const key = async () => crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])).publicKey);
  const join = async (token) => fetch(`${origin}/api/enroll/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, publicJwk: await key() }) });

  const unsigned = await fetch(`${origin}/api/join-tokens`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hostId: 'later-1' }) });
  assert.equal(unsigned.status, 401, 'a join token was made with no credential');
  const made = await fetch(`${origin}/api/join-tokens`, { method: 'POST', headers: auth, body: JSON.stringify({ hostId: 'later-1', hours: 1 }) }).then((r) => r.json());
  assert.match(made.token, /^fwj_[0-9a-f]{12}_[0-9a-f]{48}$/, JSON.stringify(made));
  const other = await fetch(`${origin}/api/join-tokens`, { method: 'POST', headers: auth, body: JSON.stringify({ hostId: 'later-2' }) }).then((r) => r.json());
  assert.equal((await fetch(`${origin}/api/join-tokens/${other.id}`, { method: 'DELETE', headers: auth })).status, 200);

  await worker.stop();
  await boot();
  const listed = await fetch(`${origin}/api/join-tokens`, { headers: auth }).then((r) => r.json());
  assert.deepEqual(listed.tokens.map((t) => t.hostId), ['later-1'], 'the waiting token did not survive the restart, or the cancelled one came back');
  const first = await join(made.token);
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal((await join(other.token)).status, 403, 'a cancelled token admitted a machine');

  await worker.stop();
  await boot();
  const copy = await join(made.token);
  assert.equal(copy.status, 403);
  assert.equal((await copy.json()).error.code, 'token_reused', 'a spent token read as unknown after a restart');
});

test('what sessions started by sessions run on, set by an admin, survives the Durable Object being rebuilt', async () => {
  // In workerd because the record is one Durable Object value, written by
  // the object's own persistence and read back by its own restore: the
  // Node coordinator keeps its state in a file, and the outage this suite
  // exists for lived in exactly that gap. Last, because it restarts workerd.
  const auth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  const set = await fetch(`${origin}/api/spawning`, { method: 'PUT', headers: auth, body: JSON.stringify({ engines: 'claude-code,codex=house-model' }) });
  assert.equal(set.status, 200, await set.clone().text());
  await worker.stop();
  await boot();
  const read = await fetch(`${origin}/api/spawning`, { headers: auth }).then((r) => r.json());
  assert.deepEqual([read.ok, read.engines, read.text], [true, 'claude-code,codex=house-model', 'Sessions started by sessions run on Claude Code, then Codex (house-model). A change applies to leave given after it.']);
});

test('an MCP task made through /mcp is answered from Durable Object storage after the object is rebuilt, and polled by its Mcp-Name', async () => {
  // docs/mcp.md, "MCP tasks". In workerd because the record is the Durable
  // Object's own rows, written by its persistence and read back by its
  // restore, and because the hosted server reaches the coordinator
  // in-process here (localFetch), on a path Node does not have. Last, with
  // the other test that restarts workerd.
  const email = 'mcp-tasks@example.test';
  const credential = await signIn(email);
  const words = 'LIVE-MCP-TASK-WORDS: run the tests again';
  const ws = await connectHost('mcp-box', { running: 1, free: 4, sessions: [{ name: 'followed', status: 'running', createdBy: `fleet:${email}` }] });
  ws.on('message', (text) => {
    const intent = JSON.parse(String(text));
    if (intent.kind !== 'intent') return;
    const answer = intent.verb === 'send'
      ? { ok: true, text: 'It is working. Your message is next in line.', sent: 'queued', position: 1, queuedMessages: 1, why: 'working', messageId: 'live-msg-1' }
      : { ok: true, text: 'followed', sessions: [{ name: 'followed', status: 'running', createdBy: `fleet:${email}` }] };
    ws.send(JSON.stringify({ v: intent.v, kind: 'reply', id: intent.id, ...answer }));
  });
  await new Promise((r) => setTimeout(r, 400));
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } };
  const mcp = (body, name) => fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': body.method, ...(name ? { 'Mcp-Name': name } : {}) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));

  const sent = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_send', arguments: { name: 'followed', text: words }, _meta: meta } }, 'fleet_send');
  assert.equal(sent.status, 200);
  assert.equal(sent.json.result?.resultType, 'task', JSON.stringify(sent.json).slice(0, 400));
  const { taskId } = sent.json.result;

  ws.send(JSON.stringify({ kind: 'event', event: 'session.message-delivered', name: 'followed', by: `fleet:${email}`, bytes: new TextEncoder().encode(words).length, waitedMs: 3000, confirmed: 'hook', messageId: 'live-msg-1' }));
  await new Promise((r) => setTimeout(r, 400));
  const poll = () => mcp({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId, _meta: meta } }, taskId);
  const done = await poll();
  assert.equal(done.json.result?.status, 'completed', JSON.stringify(done.json).slice(0, 400));
  assert.match(done.json.result.result.content[0].text, /was typed at its prompt after waiting 3 seconds, and the session took it\.$/);

  ws.close();
  await worker.stop();
  await boot();
  const after = await poll();
  assert.deepEqual([after.status, after.json.result?.status], [200, 'completed'], JSON.stringify(after.json).slice(0, 400));
  assert.equal(after.json.result.result.content[0].text, done.json.result.result.content[0].text);
  assert.doesNotMatch(JSON.stringify([sent.json, done.json, after.json]), /LIVE-MCP-TASK-WORDS/);
});
