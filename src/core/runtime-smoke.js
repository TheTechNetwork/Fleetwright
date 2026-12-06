// What only a real Podman can say about how this box runs sessions, asked of
// it with containers of the smoke's own. `scripts/runtime-smoke.mjs` is the
// same thing for CI.
//
// WHY IT EXISTS. Everything around a session's containers is tested against a
// podman that records what it is asked (test/browse.test.js has one), and that
// proves the line the hub writes, never that Podman does what the line says.
// A helper joined to another container's network under `--userns=nomap` is
// exactly the kind of thing that is either fine or refused outright, and no
// recording can tell which.
//
// ONE CHECK SO FAR, `port`: a session's port reached the way the hub reaches it
// (session-port.js), through `answerSessionPort` and the helper it starts,
// into a listener standing where a session's container would. Then the two
// things the hub leans on Podman for: a stopped session is not started again
// by a dial into it, and a helper still connected does not stop the session's
// container being removed. The runtime setting adds its own checks here.
//
// IT TOUCHES NOTHING OF ANYBODY'S. The listener is the container of a session
// called `fw-probe-` and a random tail, which no session on this box has, and
// it is made, stopped and removed here and nowhere else: a hub's own names,
// so the hub's own derivations (sandboxNames, portHelperPrefix) are the ones
// exercised. Its network is podman's default, never a person's.
//
// Each check prints one line in `fleetwright doctor`'s format: ` ok `, `FAIL`
// or `warn`, two spaces, what was found.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

import { answerSessionPort, isSessionPortUpgrade, SESSION_PORT_UPGRADE } from './session-port.js';
import { podmanAsync, portHelperPrefix, sandboxNames, stopSandboxContainer } from './podman.js';
import { sessionImage } from './sandbox-variant.js';
import { usernsArgs } from './sandbox-userns.js';

/** What every name this makes begins with. */
export const PROBE_PREFIX = 'fw-probe-';
/** The checks this knows, in the order they run. */
export const SMOKE_CHECKS = Object.freeze(['port']);
/** The runtimes it can be asked about. crun is podman's default: nothing is passed. */
export const SMOKE_RUNTIMES = Object.freeze(['crun']);

/** Where the listener listens, inside its own network namespace. */
const LISTEN_PORT = 8080;
/** Connections timed, for the median. */
const ROUNDS = 5;
/** The owner the stand-in record names; a domain that cannot be anybody's (RFC 6761). */
const OWNER = 'probe@fleetwright.invalid';

/**
 * A listener where a session would be: it answers each connection with what
 * it heard, says when it is up, and stops when it is told to.
 */
const LISTENER = [
  "const net=require('net');",
  `net.createServer((s)=>{s.on('data',(d)=>s.end('inside: '+d));s.on('error',()=>{});}).listen(${LISTEN_PORT},'127.0.0.1',()=>console.log('listening'));`,
  "process.on('SIGTERM',()=>process.exit(0));",
].join('');

/**
 * @typedef {{ mark: ' ok '|'FAIL'|'warn', label: string }} SmokeLine
 */

/**
 * One connection through the hub's upgrade, as the sidecar makes it: says
 * `ping` and reads to the end. Resolves with what came back, or the refusal.
 *
 * Held open instead, with `hold`: resolves at the upgrade, with the socket.
 *
 * @param {number} hubPort @param {string} name @param {{ hold?: boolean }} [opts]
 * @returns {Promise<{ ok: true, heard: string, ms: number, socket?: import('node:stream').Duplex } | { ok: false, status: number, text: string }>}
 */
function dial(hubPort, name, { hold = false } = {}) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: hubPort,
      path: `/api/session-port?${new URLSearchParams({ name, port: String(LISTEN_PORT), owner: OWNER })}`,
      headers: { connection: 'Upgrade', upgrade: SESSION_PORT_UPGRADE },
      timeout: 60_000,
    });
    req.on('upgrade', (_res, socket, head) => {
      if (hold) return resolve({ ok: true, heard: '', ms: performance.now() - t0, socket });
      let heard = head?.length ? String(head) : '';
      socket.on('data', (d) => (heard += d));
      socket.on('end', () => resolve({ ok: true, heard, ms: performance.now() - t0 }));
      socket.on('error', () => resolve({ ok: true, heard, ms: performance.now() - t0 }));
      socket.end('ping');
    });
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        let text = body;
        try {
          text = String(JSON.parse(body)?.text || body);
        } catch { /* as it came */ }
        resolve({ ok: false, status: res.statusCode || 0, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('no answer in 60 seconds')));
    req.on('error', (e) => resolve({ ok: false, status: 0, text: e.message }));
    req.end();
  });
}

/** @param {number[]} xs */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** @param {() => Promise<boolean>} test @param {number} ms */
async function until(test, ms) {
  const end = Date.now() + ms;
  for (;;) {
    if (await test()) return true;
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * The `port` check.
 *
 * @param {import('../config.js').Config} cfg
 * @param {(line: SmokeLine) => void} say
 * @returns {Promise<{ medianMs: number|null }>}
 */
async function portCheck(cfg, say) {
  const name = `${PROBE_PREFIX}${randomBytes(4).toString('hex')}`;
  const { container } = sandboxNames(name);
  const helpers = portHelperPrefix(name);
  const image = sessionImage(cfg);
  const running = async () => (await podmanAsync(cfg, ['container', 'inspect', '--format', '{{.State.Running}}', container])).stdout.trim() === 'true';
  const leftHelpers = async () => (await podmanAsync(cfg, ['ps', '-a', '--filter', `name=${helpers}`, '--format', '{{.Names}}'])).stdout.split('\n').filter((n) => n.trim().startsWith(helpers));

  const hub = http.createServer((_req, res) => res.end());
  hub.on('upgrade', (req, socket, head) => {
    if (!isSessionPortUpgrade(req)) return void socket.destroy();
    answerSessionPort(req, socket, head, {
      principal: 'sidecar',
      contained: true,
      record: (n) => (n === name ? { status: 'running', createdBy: `fleet:${OWNER}` } : undefined),
      cfg,
    });
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', () => r(null)));
  const hubPort = /** @type {import('node:net').AddressInfo} */ (hub.address()).port;
  let medianMs = null;
  try {
    const up = await podmanAsync(cfg, ['run', '-d', '--name', container, ...usernsArgs(cfg), '--entrypoint', 'node', image, '-e', LISTENER], { timeout: 120_000 });
    if (up.status !== 0) {
      say({ mark: 'FAIL', label: `port: a listener could not be started from ${image}: ${(up.stderr || up.stdout).trim().split('\n').pop()}` });
      return { medianMs };
    }
    const listening = await until(async () => /listening/.test((await podmanAsync(cfg, ['logs', container])).stdout), 30_000);
    if (!listening) {
      say({ mark: 'FAIL', label: 'port: the listener did not say it was listening within 30 seconds' });
      return { medianMs };
    }

    // THROUGH THE HELPER, as a phone's page goes.
    /** @type {number[]} */
    const times = [];
    for (let i = 0; i < ROUNDS; i++) {
      const r = await dial(hubPort, name);
      if (!r.ok || r.heard !== 'inside: ping') {
        say({ mark: 'FAIL', label: `port: a helper did not reach the listener: ${r.ok ? `it answered ${JSON.stringify(r.heard.slice(0, 80))}` : `HTTP ${r.status}, ${r.text}`}` });
        return { medianMs };
      }
      times.push(r.ms);
    }
    medianMs = Math.round(median(times));
    say({ mark: ' ok ', label: `port: a helper joined to the listener's network reached it ${ROUNDS} times (median ${medianMs} ms a connection)` });

    const gone = await until(async () => (await leftHelpers()).length === 0, 15_000);
    say(gone ? { mark: ' ok ', label: 'port: each helper went with its connection' } : { mark: 'FAIL', label: `port: helpers were still there 15 seconds after their connections closed: ${(await leftHelpers()).join(', ')}` });

    // STOPPED, AND NOT STARTED AGAIN BY A DIAL.
    await podmanAsync(cfg, ['stop', '-t', '5', container], { timeout: 30_000 });
    const refused = await dial(hubPort, name);
    const still = await running();
    say(!refused.ok && !still
      ? { mark: ' ok ', label: `port: a dial into a stopped container is refused (HTTP ${refused.status}) and does not start it` }
      : { mark: 'FAIL', label: `port: a dial into a stopped container ${refused.ok ? 'was answered' : 'was refused'}${still ? ', and the container is running again' : ''}` });
    await podmanAsync(cfg, ['start', container], { timeout: 60_000 });
    await until(async () => {
      const r = await dial(hubPort, name);
      return r.ok && r.heard === 'inside: ping';
    }, 30_000);

    // A HELPER STILL CONNECTED, AND THE SESSION'S STOP.
    const held = /** @type {any} */ (await dial(hubPort, name, { hold: true }));
    const holding = held.ok ? (await leftHelpers()).length : 0;
    const removed = stopSandboxContainer(cfg, name);
    const after = (await podmanAsync(cfg, ['container', 'inspect', container])).status === 0;
    held.socket?.destroy();
    say(held.ok && holding > 0 && removed && !after && (await leftHelpers()).length === 0
      ? { mark: ' ok ', label: 'port: stopping a session removes a helper still connected to it, and then the session' }
      : { mark: 'FAIL', label: `port: with a helper connected, the stop ${after ? 'left the container in place' : 'left a helper behind'}${held.ok ? '' : ` (the held dial was refused: ${held.text})`}` });
  } finally {
    stopSandboxContainer(cfg, name);
    await new Promise((r) => hub.close(() => r(null)));
  }
  return { medianMs };
}

/**
 * Run the checks against this box's Podman.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ runtime?: string, only?: string|null, say?: (line: SmokeLine) => void }} [opts]
 * @returns {Promise<{ ok: boolean, lines: SmokeLine[], medianMs: number|null }>}
 */
export async function runtimeSmoke(cfg, { runtime = 'crun', only = null, say = () => {} } = {}) {
  /** @type {SmokeLine[]} */
  const lines = [];
  const record = (/** @type {SmokeLine} */ l) => {
    lines.push(l);
    say(l);
  };
  if (!SMOKE_RUNTIMES.includes(runtime)) {
    record({ mark: 'FAIL', label: `runtime ${runtime} is not one this can check (${SMOKE_RUNTIMES.join(', ')})` });
    return { ok: false, lines, medianMs: null };
  }
  if (only !== null && !SMOKE_CHECKS.includes(only)) {
    record({ mark: 'FAIL', label: `${only} is not a check this has (${SMOKE_CHECKS.join(', ')})` });
    return { ok: false, lines, medianMs: null };
  }
  let medianMs = null;
  if (only === null || only === 'port') ({ medianMs } = await portCheck(cfg, record));
  return { ok: !lines.some((l) => l.mark === 'FAIL'), lines, medianMs };
}
