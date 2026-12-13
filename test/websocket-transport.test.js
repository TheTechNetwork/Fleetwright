// The sidecar's transport, on Node's own WebSocket: the heartbeat, and what
// happens when it is not answered.
//
//   node --test test/
//
// The transport used to prove a socket alive with a protocol ping the runtime
// answered; now it sends a heartbeat frame and reads the answer as a message.
// These are the cases that changed shape and had better still hold: a pong
// keeps the socket, any other frame keeps it too (a coordinator that predates
// the pong must not lose its hosts), silence drops it and a reconnect follows,
// and a refused dial says why. Against the harness server, over loopback, with
// the intervals turned down to milliseconds.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { attachWebSocketServer } from './helpers/ws-server.js';
import { WebSocketTransport } from '../src/fleet/host/transports/websocket.js';
import { HEARTBEAT_PING, HEARTBEAT_PONG } from '../src/fleet/protocol/heartbeat.js';

/**
 * A coordinator stand-in on loopback. `onPing` decides what a heartbeat gets.
 * @param {import('node:test').TestContext} t
 * @param {{
 *   onPing?: (conn: import('./helpers/ws-server.js').WsConnection) => void,
 *   authorise?: (req: any) => boolean|string,
 *   hold?: Promise<unknown>,
 * }} [opts]
 *   `hold` keeps every upgrade waiting until it settles: a coordinator that
 *   answers a dial late
 */
async function coordinatorFor(t, opts = {}) {
  const server = createServer((_req, res) => res.writeHead(404).end());
  /** @type {import('./helpers/ws-server.js').WsConnection[]} */
  const conns = [];
  /** @type {string[]} */
  const frames = [];
  /** @type {any[]} */
  const upgrades = [];
  attachWebSocketServer(server, {
    path: '/host/connect',
    authorise: (req) => { upgrades.push(req.headers); return opts.authorise ? opts.authorise(req) : true; },
    onConnection: (conn) => {
      conns.push(conn);
      conn.on('message', (text) => {
        frames.push(text);
        if (text === HEARTBEAT_PING) (opts.onPing ?? ((c) => c.send(HEARTBEAT_PONG)))(conn);
      });
    },
  });
  /** Upgrades that have arrived, answered or still held. */
  const arrived = { upgrades: 0 };
  if (opts.hold) {
    const hold = opts.hold;
    const answer = server.listeners('upgrade');
    server.removeAllListeners('upgrade');
    server.on('upgrade', (req, socket, head) => {
      arrived.upgrades += 1;
      void hold.then(() => { for (const l of answer) /** @type {any} */ (l)(req, socket, head); });
    });
  }
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(null)));
  t.after(async () => {
    for (const c of conns) c.socket.destroy();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r(null)));
  });
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { origin: `http://127.0.0.1:${port}`, conns, frames, upgrades, arrived };
}

/** @param {() => boolean} cond @param {number} [ms] */
async function until(cond, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  return cond();
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

test('the proof headers ride on the upgrade, and the coordinator reads them', async (t) => {
  const c = await coordinatorFor(t);
  const transport = new WebSocketTransport({
    origin: c.origin,
    hostId: 'box',
    proof: async () => ({ nonce: 'the-nonce', proof: 'the-proof' }),
    logger: quiet,
  });
  t.after(() => transport.stop());
  await transport.start();
  assert.ok(await until(() => transport.connected), 'the transport never connected');
  assert.equal(c.upgrades[0]['x-fleet-nonce'], 'the-nonce');
  assert.equal(c.upgrades[0]['x-fleet-proof'], 'the-proof');
  assert.equal(new URL(transport.url).searchParams.get('hostId'), 'box');
});

test('a heartbeat goes out on the interval, its pong is counted, and nothing reaches the handler', async (t) => {
  const c = await coordinatorFor(t);
  const transport = new WebSocketTransport({ origin: c.origin, hostId: 'box', logger: quiet, pingIntervalMs: 40, pongGraceMs: 30 });
  /** @type {unknown[]} */
  const delivered = [];
  transport.onMessage(async (m) => { delivered.push(m); });
  t.after(() => transport.stop());
  await transport.start();

  assert.ok(await until(() => transport.heartbeats >= 3), `only ${transport.heartbeats} pongs in 3s`);
  assert.ok(c.frames.filter((f) => f === HEARTBEAT_PING).length >= 3, 'the coordinator saw fewer pings than were answered');
  // The pong is the transport's business, not the sidecar's.
  assert.deepEqual(delivered, []);
  // An ordinary frame still gets through, parsed.
  c.conns[0].send(JSON.stringify({ kind: 'intent', verb: 'health', id: 'h1' }));
  assert.ok(await until(() => delivered.length === 1));
  assert.deepEqual(delivered[0], { kind: 'intent', verb: 'health', id: 'h1' });
  assert.equal(transport.connected, true, 'the socket must have stayed up throughout');
});

test('a coordinator that never pongs but keeps talking keeps its host', async (t) => {
  // The compatibility case: a coordinator from before the heartbeat frame
  // drops the ping as an unknown kind, but it still asks for health and sends
  // intents. Any frame is proof of life; only silence is death.
  const c = await coordinatorFor(t, { onPing: (conn) => conn.send(JSON.stringify({ kind: 'intent', verb: 'health', id: 'x' })) });
  const transport = new WebSocketTransport({ origin: c.origin, hostId: 'box', logger: quiet, pingIntervalMs: 40, pongGraceMs: 30 });
  t.after(() => transport.stop());
  await transport.start();
  assert.ok(await until(() => c.frames.length >= 5), 'not enough heartbeats went out to judge');
  assert.equal(transport.heartbeats, 0, 'no pong was ever sent, so none may be counted');
  assert.equal(transport.connected, true, 'a talking coordinator must not be dropped for lacking a pong');
  assert.equal(c.conns.length, 1, 'the transport must not have reconnected');
});

test('silence past the grace drops the socket and the transport reconnects', async (t) => {
  /** @type {string[]} */
  const warned = [];
  const logger = { ...quiet, warn: (/** @type {string} */ m) => { warned.push(m); } };
  // Pings are swallowed: the socket is open as far as TCP knows and nothing
  // ever comes back down it — the half-open case.
  const c = await coordinatorFor(t, { onPing: () => {} });
  const transport = new WebSocketTransport({ origin: c.origin, hostId: 'box', logger, pingIntervalMs: 40, pongGraceMs: 200, maxBackoffMs: 50 });
  t.after(() => transport.stop());
  await transport.start();

  assert.ok(await until(() => c.conns.length >= 2), 'the transport never gave up on the mute socket and dialled again');
  assert.ok(warned.some((m) => /did not answer a heartbeat/.test(m)), `the drop must be said: ${warned.join(' | ')}`);
  // And the new socket is the live one.
  assert.ok(await until(() => transport.connected));
});

test('a refused dial asks why, and the reason reaches the log', async (t) => {
  /** @type {string[]} */
  const warned = [];
  const logger = { ...quiet, warn: (/** @type {string} */ m) => { warned.push(m); } };
  const c = await coordinatorFor(t, { authorise: () => 'that host has been revoked' });
  let asked = 0;
  const transport = new WebSocketTransport({
    origin: c.origin,
    hostId: 'box',
    logger,
    maxBackoffMs: 50,
    proof: async () => ({ nonce: 'n', proof: 'p' }),
    diagnose: async () => { asked += 1; return 'that host has been revoked'; },
  });
  t.after(() => transport.stop());
  await transport.start();
  assert.ok(await until(() => asked >= 1), 'the transport never asked why it was refused');
  assert.ok(warned.some((m) => /refused this host: that host has been revoked/.test(m)), `the reason must be in the log: ${warned.join(' | ')}`);
  assert.equal(transport.connected, false);
  assert.ok(transport.retryTimer, 'and it keeps trying');
});

test('a refused dial without a diagnose hook still says it was refused', async (t) => {
  /** @type {string[]} */
  const warned = [];
  const logger = { ...quiet, warn: (/** @type {string} */ m) => { warned.push(m); } };
  const c = await coordinatorFor(t, { authorise: () => 'nope' });
  const transport = new WebSocketTransport({ origin: c.origin, hostId: 'box', logger, maxBackoffMs: 50 });
  t.after(() => transport.stop());
  await transport.start();
  assert.ok(await until(() => warned.length >= 1));
  assert.match(warned[0], /did not accept the connection/);
});

// A BOX FOLLOWING ITS FLEET (relocation.js) reads "connected" as the new
// address answering. A dial to the old one still in flight when it retargets
// must not be the socket it ends up with.
test('a dial to the old address still in flight when the transport retargets is dropped, and only the new address is connected', async (t) => {
  const old = await coordinatorFor(t);
  const fresh = await coordinatorFor(t);
  /** @type {(v?: unknown) => void} */
  let release = () => {};
  const held = new Promise((r) => { release = r; });
  const transport = new WebSocketTransport({
    origin: old.origin,
    hostId: 'box',
    logger: quiet,
    // The old address's proof is slow; the new one's is not.
    proof: async (origin) => {
      if (origin === old.origin) await held;
      return { nonce: 'n', proof: 'p' };
    },
  });
  t.after(() => transport.stop());
  const started = transport.start();
  transport.retarget(fresh.origin);
  assert.ok(await until(() => transport.connected), 'the new address was never connected');
  release();
  await started;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(old.conns.length, 0, 'the old address got a connection after the transport left it');
  assert.equal(fresh.conns.length, 1);
  assert.equal(transport.origin, fresh.origin);
  assert.ok(transport.connected);
});

// AND ONE THAT OPENS LATE: the proof was made and the upgrade sent to the old
// address before the retarget, and the old coordinator answers it after. The
// socket that opens is not this transport's any more, and is closed.
test('a dial to the old address that opens after the transport retargets is closed, and the new address keeps the connection', async (t) => {
  /** @type {(v?: unknown) => void} */
  let release = () => {};
  const old = await coordinatorFor(t, { hold: new Promise((r) => { release = r; }) });
  const fresh = await coordinatorFor(t);
  const transport = new WebSocketTransport({ origin: old.origin, hostId: 'box', logger: quiet, proof: async () => ({ nonce: 'n', proof: 'p' }) });
  t.after(() => transport.stop());
  const started = transport.start();
  assert.ok(await until(() => old.arrived.upgrades === 1), 'the old address never got the dial');
  transport.retarget(fresh.origin);
  assert.ok(await until(() => transport.connected), 'the new address was never connected');
  release();
  await started;
  assert.ok(await until(() => old.conns.length === 1), 'the late upgrade never completed');
  const closed = await new Promise((r) => {
    old.conns[0].on('close', (/** @type {number} */ code) => r(code));
    setTimeout(() => r('still open'), 2000);
  });
  assert.equal(closed, 1000, 'the socket that opened late at the old address was kept');
  assert.ok(transport.connected);
  assert.equal(fresh.conns.length, 1);
  assert.equal(transport.send({ kind: 'health' }), true);
  assert.ok(await until(() => fresh.frames.some((f) => f.includes('"health"'))), 'what was sent did not reach the new address');
});

// A BUSY COORDINATOR IS NOT A REFUSAL. A box that is moving goes back at once
// only when the new address says it does not know this key (a 401 from
// /api/host/verify); a 503, a 429 or a deploy's "come back in a moment" waits
// for the ten minutes.
test('only a real refusal reaches onRefused, and a busy answer is logged and retried', async (t) => {
  for (const refused of [false, true]) {
    const c = await coordinatorFor(t, { authorise: () => 'nope' });
    let asked = 0;
    /** @type {string[]} */
    const told = [];
    const transport = new WebSocketTransport({
      origin: c.origin,
      hostId: 'box',
      logger: quiet,
      maxBackoffMs: 50,
      proof: async () => ({ nonce: 'n', proof: 'p' }),
      diagnose: async () => { asked += 1; return { reason: refused ? 'this host is not enrolled' : 'coordinator said 503', refused }; },
      onRefused: (why) => { told.push(why); },
    });
    await transport.start();
    assert.ok(await until(() => asked >= 2), 'the transport did not keep asking');
    await transport.stop();
    assert.deepEqual([...new Set(told)], refused ? ['this host is not enrolled'] : [], `refused: ${refused}`);
  }
});

test('stop() closes cleanly and the coordinator sees a normal close', async (t) => {
  const c = await coordinatorFor(t);
  const transport = new WebSocketTransport({ origin: c.origin, hostId: 'box', logger: quiet });
  await transport.start();
  assert.ok(await until(() => transport.connected));
  const closed = new Promise((r) => c.conns[0].on('close', (code) => r(code)));
  await transport.stop();
  assert.equal(await closed, 1000);
  assert.equal(transport.send({ kind: 'reply' }), false, 'nothing is sent after stop');
});
