// The host socket leg, executed against BOTH coordinators.
//
// WHY THIS FILE EXISTS. There are two coordinators and they are required to
// behave identically — `openapi.test.js` proves that for the HTTP leg by
// EXECUTING the spec against both, and five parity bugs reached a branch before
// it existed. The socket leg had no such contract. The Worker's is proven in
// workerd (`live.test.js`) and the Node coordinator's in Node
// (`test/coordinator.test.js`), but nothing drove one script through both and
// asserted the answers matched — which is exactly the gap the Aug-28 outage
// lived in, where the Worker's socket handler diverged from what Node's tests
// covered.
//
// So this is the ws analogue of the executed OpenAPI spec. It boots the real
// Worker under workerd AND a real Node coordinator, and drives each with the
// SAME host client — `identity.js` and Node's own WebSocket with the proof
// headers, exactly as the sidecar's transport opens it —
// because the enrol / challenge / connect routes are identical on both by
// design. A behaviour that is true of one coordinator and not the other fails
// here instead of on somebody's phone.
//
// The host client being literally the same object for both halves is not a
// convenience — it is the point. If a real host can drive both coordinators
// through one code path, the two are the transport swap the design claims, and
// if it cannot, that is the parity bug.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { enrol, proveIdentity } from '../../src/fleet/host/identity.js';
import { connectHostSocket } from '../../test/helpers/host-socket.js';
import { startIssuer, signInAt } from '../../test/helpers/stub-issuer.js';
import { Coordinator } from '../../test/helpers/node-coordinator.js';
import { PROTOCOL_VERSION } from '../../src/fleet/protocol/intents.js';
import { HEARTBEAT_PING, HEARTBEAT_PONG } from '../../src/fleet/protocol/heartbeat.js';

const requireWorker = createRequire(new URL('../package.json', import.meta.url));

// HOW EACH COORDINATOR'S ADMIN IS REACHED, which is the one thing the two do
// not share. The Worker has no admin token: its admin is the address it names
// its first admin, signed in through a stub issuer, as a phone would. The Node
// stand-in (test/helpers/node-coordinator.js) still takes one, and is driven
// with it. Neither is what this file compares: the socket leg is.
const FIRST_ADMIN = 'parity-admin@example.test';
const AUDIENCE = 'parity-test-app';
const NODE_ADMIN = 'parity-test-node-admin-0123456789';
/** @type {Map<string, string>} origin → the admin credential for it */
const admins = new Map();
let issuer;

/** @type {{ name: string, origin: string, stop: () => Promise<void> }[]} */
let coordinators = [];
/** The isolated on-disk state for this file's workerd, removed on teardown. */
let persistTo = '';

before(async () => {
  // ITS OWN DURABLE-OBJECT STORAGE, and this is load-bearing rather than tidy.
  // `node --test test/` runs the test FILES concurrently, so this file's
  // workerd and live.test.js's boot at the same time. Both persist DO storage
  // under worker/.wrangler/state by default — one SQLite file, two processes —
  // and the collision surfaced as `database is locked: SQLITE_BUSY` thrown out
  // of a host-accept write, failing whichever test happened to be mid-write.
  // A unique persist dir gives this file its own database; a fresh mkdtemp is
  // also the "clean state every run" that deleting the shared dir used to buy,
  // without deleting a directory the other file's workerd is actively using.
  persistTo = await mkdtemp(path.join(os.tmpdir(), 'parity-wrangler-'));
  issuer = await startIssuer();

  const { unstable_dev } = await import(requireWorker.resolve('wrangler'));
  const worker = await unstable_dev(new URL('../src/worker.js', import.meta.url).pathname, {
    config: new URL('../wrangler.toml', import.meta.url).pathname,
    local: true,
    logLevel: 'error',
    persistTo,
    vars: { FLEETWRIGHT_AUTH_ISSUERS: issuer.url, FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE, FLEETWRIGHT_FIRST_ADMIN: FIRST_ADMIN },
    experimental: { disableExperimentalWarning: true },
  });

  // The Node coordinator, in process — the same class openapi.test.js boots.
  const node = new Coordinator({ apiToken: NODE_ADMIN });
  const port = await node.listen(0, '127.0.0.1');

  coordinators = [
    { name: 'worker', origin: `http://${worker.address}:${worker.port}`, stop: () => worker.stop() },
    { name: 'node', origin: `http://127.0.0.1:${port}`, stop: async () => { await node.close(); } },
  ];
  admins.set(coordinators[0].origin, await signInAt(coordinators[0].origin, await issuer.token(FIRST_ADMIN, AUDIENCE)));
  admins.set(coordinators[1].origin, NODE_ADMIN);
});

after(async () => {
  for (const c of coordinators) await c.stop().catch(() => {});
  issuer?.close();
  if (persistTo) await rm(persistTo, { recursive: true, force: true }).catch(() => {});
});

/**
 * Admin headers for the HTTP leg. `/healthz` is the one route that needs none.
 * @param {string} origin
 */
const auth = (origin) => ({ authorization: `Bearer ${admins.get(origin)}`, 'content-type': 'application/json' });

/**
 * A real host against either coordinator: mint a pin over the admin API, spend
 * it, prove the key, open the socket, and volunteer health the way the sidecar
 * does on connect. Identical for both origins because the routes are.
 *
 * @param {string} origin
 * @param {string} hostId
 */
async function connectHost(origin, hostId) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);

  const minted = await fetch(`${origin}/api/enroll`, { method: 'POST', headers: auth(origin), body: '{}' }).then((r) => r.json());
  assert.ok(minted.code, `no pin minted on ${origin}: ${JSON.stringify(minted)}`);

  await enrol({ origin, code: minted.code, hostId, publicJwk });
  const { nonce, proof } = await proveIdentity({ origin, hostId, privateJwk });

  const ws = await connectHostSocket(`${origin.replace('http', 'ws')}/host/connect?hostId=${hostId}`, {
    headers: { 'x-fleet-nonce': nonce, 'x-fleet-proof': proof },
  });

  // The health frame that makes a host schedulable — no `protocol`, no
  // `claudeAccounts: 0`, no expired credential, so the shared registry ladder
  // lands it on `healthy`. The one place a divergence would show is if one
  // coordinator read this frame differently, which is what scenario 1 checks.
  ws.send(JSON.stringify({
    kind: 'health',
    hostId,
    health: { hostId, labels: [], hub: { reachable: true, host: hostId }, maxSessions: 5, running: 0, free: 5, resumable: [], sessions: [] },
  }));
  return ws;
}

/** Poll `/api/hosts` until `hostId` reaches `state`, or give up. */
async function waitForState(origin, hostId, state, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const body = await fetch(`${origin}/api/hosts`, { headers: auth(origin) }).then((r) => r.json());
    const host = (body.hosts || []).find((/** @type {any} */ h) => h.hostId === hostId);
    if (host?.state === state) return host;
    await new Promise((r) => setTimeout(r, 50));
  }
  const body = await fetch(`${origin}/api/hosts`, { headers: auth(origin) }).then((r) => r.json());
  return (body.hosts || []).find((/** @type {any} */ h) => h.hostId === hostId) || null;
}

// Each scenario runs the SAME steps against both coordinators and asserts the
// SAME observable result. `for (const c of coordinators)` inside one test keeps
// the two halves visibly one contract rather than two tests that happen to look
// alike and could drift apart.

test('a host connects and a health frame makes it schedulable, the same on both', async () => {
  for (const c of coordinators) {
    const ws = await connectHost(c.origin, 'parity-connect');
    try {
      const host = await waitForState(c.origin, 'parity-connect', 'healthy');
      assert.ok(host, `[${c.name}] the connected host is absent from /api/hosts`);
      assert.equal(host.connected, true, `[${c.name}] a connected host must report connected`);
      assert.equal(host.state, 'healthy', `[${c.name}] a host that reported clean health must be healthy`);
    } finally {
      ws.close();
    }
  }
});

test('an intent round-trips phone → host → reply with the host id attached, the same on both', async () => {
  for (const c of coordinators) {
    const ws = await connectHost(c.origin, 'parity-intent');
    /** @type {any[]} */
    const seen = [];
    // Answer every intent so the coordinator's own health ask (Node sends one
    // on connect) does not sit unanswered; the assertion looks only at `start`.
    ws.on('message', (text) => {
      const intent = JSON.parse(String(text));
      if (intent.kind !== 'intent') return;
      seen.push(intent);
      ws.send(JSON.stringify({ v: intent.v, kind: 'reply', id: intent.id, ok: true, text: `handled ${intent.verb}`, sessions: [] }));
    });

    try {
      await waitForState(c.origin, 'parity-intent', 'healthy');
      const reply = await fetch(`${c.origin}/api/intent`, {
        method: 'POST',
        headers: auth(c.origin),
        body: JSON.stringify({ verb: 'start', params: { title: 'a job' }, host: 'parity-intent', id: 'parity-intent-0001' }),
      }).then((r) => r.json());

      assert.equal(reply.ok, true, `[${c.name}] ${JSON.stringify(reply).slice(0, 160)}`);
      assert.match(reply.text, /handled start/, `[${c.name}] the host's reply text must come back`);
      assert.equal(reply.hostId, 'parity-intent', `[${c.name}] the reply must name the host that answered`);

      const start = seen.find((i) => i.verb === 'start');
      assert.ok(start, `[${c.name}] the start intent never crossed the wire`);
      assert.equal(start.kind, 'intent', `[${c.name}] a host frame must be an intent`);
      assert.equal(start.id, 'parity-intent-0001', `[${c.name}] the idempotency key must be the caller's, not a fresh one`);
      assert.equal(start.params.host, undefined, `[${c.name}] the host preference must never leak into the intent`);
      assert.equal(start.v, PROTOCOL_VERSION, `[${c.name}] the intent must carry this build's protocol version`);
    } finally {
      ws.close();
    }
  }
});

test('a garbage frame does not drop the socket, and the coordinator still answers, the same on both', async () => {
  for (const c of coordinators) {
    const ws = await connectHost(c.origin, 'parity-garbage');
    let closed = null;
    ws.on('close', (code, reason) => { closed = `${code} ${reason}`; });
    try {
      ws.send('not json at all {{{');
      ws.send(JSON.stringify({ kind: 'reply' }));
      ws.send(JSON.stringify({ kind: 'reply', id: 'nobody-waits-for-this' }));
      ws.send(JSON.stringify({ kind: 'no-such-kind', id: 'x'.repeat(32) }));
      await new Promise((r) => setTimeout(r, 500));

      assert.equal(closed, null, `[${c.name}] garbage from a host reset its socket: ${closed}`);
      const health = await fetch(`${c.origin}/healthz`).then((r) => r.json());
      assert.equal(health.ok, true, `[${c.name}] the coordinator stopped answering after garbage`);
    } finally {
      ws.close();
    }
  }
});

test('an unenrolled host is refused the upgrade with a reason, the same on both', async () => {
  for (const c of coordinators) {
    // A real signature over a real challenge, made by a key that was never
    // enrolled — the interesting impostor, not a missing header. The challenge
    // route hands one to anyone; only the signature check refuses.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const { nonce, proof } = await proveIdentity({ origin: c.origin, hostId: 'parity-impostor', privateJwk });

    let refused = null;
    try {
      const ws = await connectHostSocket(`${c.origin.replace('http', 'ws')}/host/connect?hostId=parity-impostor`, {
        headers: { 'x-fleet-nonce': nonce, 'x-fleet-proof': proof },
      });
      ws.close();
    } catch (e) {
      refused = /** @type {Error} */ (e).message;
    }

    assert.ok(refused, `[${c.name}] an unenrolled host was NOT refused the socket`);
    // The refusal is a refusal on both. The reason phrasing comes from the
    // shared core (`hostIds.prove`), so where a body survives the transport it
    // says the same thing — but the contract both must keep is that the upgrade
    // does not complete.
    assert.match(refused, /refused|enrolled|401|Unauthorized/i, `[${c.name}] the refusal gave no legible reason: ${refused}`);

    // And it left nothing behind: the impostor is not in the fleet.
    const body = await fetch(`${c.origin}/api/hosts`, { headers: auth(c.origin) }).then((r) => r.json());
    assert.ok(
      !(body.hosts || []).some((/** @type {any} */ h) => h.hostId === 'parity-impostor'),
      `[${c.name}] a refused host entered the registry`,
    );
  }
});

test('a heartbeat is answered byte for byte, and moves nothing, the same on both', async () => {
  // The sidecar's liveness check, once it dials with Node's own WebSocket: it
  // sends HEARTBEAT_PING and compares what comes back to HEARTBEAT_PONG as
  // BYTES. On the Worker the runtime's auto-response answers; on the Node
  // harness the core does. Same wire either way, or a host would drop a
  // perfectly good socket every thirty-five seconds against one of them.
  for (const c of coordinators) {
    const ws = await connectHost(c.origin, 'parity-heartbeat');
    try {
      await waitForState(c.origin, 'parity-heartbeat', 'healthy');
      const before = await fetch(`${c.origin}/api/events`, { headers: auth(c.origin) }).then((r) => r.json());

      const pong = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`[${c.name}] no pong within 2s`)), 2000);
        ws.on('message', (text) => {
          if (String(text) === HEARTBEAT_PONG) { clearTimeout(timer); resolve(String(text)); }
        });
      });
      ws.send(HEARTBEAT_PING);
      assert.equal(await pong, HEARTBEAT_PONG, `[${c.name}] the pong must be the shared constant, byte for byte`);

      // And it was nothing but an answer: the host is where it was, and no
      // event was recorded for it. Twenty hosts ask three times a minute.
      const host = await waitForState(c.origin, 'parity-heartbeat', 'healthy', 500);
      assert.equal(host?.state, 'healthy', `[${c.name}] a heartbeat moved the host's state`);
      const after = await fetch(`${c.origin}/api/events`, { headers: auth(c.origin) }).then((r) => r.json());
      assert.equal((after.events || []).length, (before.events || []).length, `[${c.name}] a heartbeat recorded an event`);
    } finally {
      ws.close();
    }
  }
});

test('/healthz reports this build’s protocol version on both', async () => {
  for (const c of coordinators) {
    const health = await fetch(`${c.origin}/healthz`).then((r) => r.json());
    assert.equal(health.protocol, PROTOCOL_VERSION, `[${c.name}] /healthz must report the running protocol version`);
    assert.deepEqual(Object.keys(health).sort(), ['ok', 'protocol'], `[${c.name}] /healthz must leak nothing beyond {ok, protocol}`);
  }
});
