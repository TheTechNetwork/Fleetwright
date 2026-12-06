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
// into a listener standing where a session's container would. Then what the
// hub leans on Podman for: a helper goes with its connection, and is removed
// when its caller goes and the session's server does not let go; a stopped
// session is not started again by a dial into it; a stop with a helper still
// connected is quick and leaves nothing; and a dial racing a stop does not
// bring the session back. One line more is information for later: whether a
// helper joined by the namespace's path, which podman records no dependency
// for, reaches the same listener. It warns and never fails. The runtime
// setting adds its own checks here.
//
// IT TOUCHES NOTHING OF ANYBODY'S. A listener is the container of a session
// called `fw-probe-` and a random tail, which no session on this box has, and
// one podman refuses to create (the name taken) is never adopted: only what
// this made is stopped or removed, by the hub's own stop, so the hub's own
// derivations (sandboxNames, portHelperPrefix) are the ones exercised. Its
// network is podman's default, never a person's.
//
// Each check prints one line in `fleetwright doctor`'s format: ` ok `, `FAIL`
// or `warn`, two spaces, what was found.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

import { answerSessionPort, DIAL_SCRIPT, isSessionPortUpgrade, SESSION_PORT_UPGRADE } from './session-port.js';
import { podmanAsync, portHelperPrefix, sandboxNames, stopSandboxContainer } from './podman.js';
import { sessionImage } from './sandbox-variant.js';
import { usernsArgs } from './sandbox-userns.js';

/** What every name this makes begins with. */
export const PROBE_PREFIX = 'fw-probe-';
/** The checks this knows, in the order they run. */
export const SMOKE_CHECKS = Object.freeze(['port']);
/** The runtimes it can be asked about. crun is podman's default: nothing is passed. */
export const SMOKE_RUNTIMES = Object.freeze(['crun']);

/** Where the listener answers, inside its own network namespace. */
const LISTEN_PORT = 8080;
/** Where it takes a connection and never lets go of it. */
const HOLD_PORT = 8081;
/** Connections timed, for the median. */
const ROUNDS = 5;
/** How long a stop with a helper connected may take. */
const STOP_MS = 2_000;
/** The owner the stand-in record names; a domain that cannot be anybody's (RFC 6761). */
const OWNER = 'probe@fleetwright.invalid';

/**
 * A listener where a session would be: on one port it answers each
 * connection with what it heard; on the other it takes the caller's end,
 * never closes, and keeps talking, as a server holding a connection does.
 * It says when it is up, and stops when it is told to.
 */
const LISTENER = [
  "const net=require('net');",
  `net.createServer((s)=>{s.on('data',(d)=>s.end('inside: '+d));s.on('error',()=>{});}).listen(${LISTEN_PORT},'127.0.0.1',()=>console.log('listening'));`,
  `net.createServer({allowHalfOpen:true},(s)=>{s.on('error',()=>{});const t=setInterval(()=>s.write('x'),200);s.on('close',()=>clearInterval(t));}).listen(${HOLD_PORT},'127.0.0.1');`,
  "process.on('SIGTERM',()=>process.exit(0));",
].join('');

/**
 * @typedef {{ mark: ' ok '|'FAIL'|'warn', label: string }} SmokeLine
 */

/**
 * One connection through the hub's upgrade, as the sidecar makes it: says
 * `ping` and reads to the end. Resolves with what came back, or the refusal.
 * Held open instead, with `hold`: resolves at the upgrade, with the socket.
 *
 * @param {number} hubPort @param {string} name @param {{ hold?: boolean, port?: number }} [opts]
 * @returns {Promise<{ ok: true, heard: string, ms: number, socket?: import('node:stream').Duplex } | { ok: false, status: number, text: string }>}
 */
function dial(hubPort, name, { hold = false, port = LISTEN_PORT } = {}) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: hubPort,
      path: `/api/session-port?${new URLSearchParams({ name, port: String(port), owner: OWNER })}`,
      headers: { connection: 'Upgrade', upgrade: SESSION_PORT_UPGRADE },
      timeout: 60_000,
    });
    req.on('upgrade', (_res, socket, head) => {
      socket.on('error', () => {});
      if (hold) return resolve({ ok: true, heard: '', ms: performance.now() - t0, socket });
      let heard = head?.length ? String(head) : '';
      socket.on('data', (d) => (heard += d));
      socket.on('end', () => resolve({ ok: true, heard, ms: performance.now() - t0 }));
      socket.on('close', () => resolve({ ok: true, heard, ms: performance.now() - t0 }));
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

/** @param {{ stderr: string, stdout: string }} r */
const lastLine = (r) => (r.stderr || r.stdout).trim().split('\n').pop() || 'it said nothing';

/**
 * The `port` check.
 *
 * @param {import('../config.js').Config} cfg
 * @param {(line: SmokeLine) => void} say
 * @returns {Promise<{ medianMs: number|null }>}
 */
async function portCheck(cfg, say) {
  const image = sessionImage(cfg);
  /** The record the stand-in hub reads, per session, as sessions.js keeps it. @type {Map<string, string>} */
  const status = new Map();
  /** The listeners this made, and so may stop. @type {Set<string>} */
  const made = new Set();

  const hub = http.createServer((_req, res) => res.end());
  hub.on('upgrade', (req, socket, head) => {
    if (!isSessionPortUpgrade(req)) return void socket.destroy();
    answerSessionPort(req, socket, head, {
      principal: 'sidecar',
      contained: true,
      record: (n) => (status.has(n) ? { status: status.get(n), createdBy: `fleet:${OWNER}` } : undefined),
      cfg,
    });
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', () => r(null)));
  const hubPort = /** @type {import('node:net').AddressInfo} */ (hub.address()).port;

  /** @param {string} name */
  const containerOf = (name) => sandboxNames(name).container;
  /** @param {string} name */
  const running = async (name) => (await podmanAsync(cfg, ['container', 'inspect', '--format', '{{.State.Running}}', containerOf(name)])).stdout.trim() === 'true';
  /** @param {string} name */
  const exists = async (name) => (await podmanAsync(cfg, ['container', 'inspect', containerOf(name)])).status === 0;
  /** @param {string} name */
  const helpersOf = async (name) => (await podmanAsync(cfg, ['ps', '-a', '--filter', `name=${portHelperPrefix(name)}`, '--format', '{{.Names}}'])).stdout.split('\n').map((n) => n.trim()).filter((n) => n.startsWith(portHelperPrefix(name)));
  /** A session's stop, as sessions.js runs it: the container, then the record. @param {string} name */
  const stop = (name) => {
    stopSandboxContainer(cfg, name);
    status.set(name, 'stopped');
  };
  /** A listener of this smoke's own, or null with the reason said. @returns {Promise<string|null>} */
  const listener = async () => {
    const name = `${PROBE_PREFIX}${randomBytes(4).toString('hex')}`;
    const up = await podmanAsync(cfg, ['run', '-d', '--name', containerOf(name), ...usernsArgs(cfg), '--entrypoint', 'node', image, '-e', LISTENER], { timeout: 120_000 });
    if (up.status !== 0) {
      say({ mark: 'FAIL', label: `port: a listener could not be started from ${image}: ${lastLine(up)}` });
      return null;
    }
    made.add(name);
    status.set(name, 'running');
    if (await until(async () => /listening/.test((await podmanAsync(cfg, ['logs', containerOf(name)])).stdout), 30_000)) return name;
    say({ mark: 'FAIL', label: 'port: the listener did not say it was listening within 30 seconds' });
    return null;
  };

  let medianMs = null;
  try {
    const name = await listener();
    if (!name) return { medianMs };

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
    const gone = await until(async () => (await helpersOf(name)).length === 0, 15_000);
    say(gone ? { mark: ' ok ', label: 'port: each helper went with its connection' } : { mark: 'FAIL', label: `port: helpers were still there 15 seconds after their connections closed: ${(await helpersOf(name)).join(', ')}` });

    // A SERVER THAT DOES NOT LET GO: the caller goes, and the helper is removed.
    const held = /** @type {any} */ (await dial(hubPort, name, { hold: true, port: HOLD_PORT }));
    const there = held.ok ? (await helpersOf(name)).length : 0;
    held.socket?.destroy();
    const dropped = await until(async () => (await helpersOf(name)).length === 0, 8_000);
    say(held.ok && there > 0 && dropped
      ? { mark: ' ok ', label: 'port: a helper whose caller went is removed though the server holds its connection' }
      : { mark: 'FAIL', label: held.ok ? `port: a helper whose caller went was still there 8 seconds later (${there} were running before)` : `port: a connection to a holding server was refused: ${held.text}` });

    // FOR LATER: joined by the namespace's path, there is no dependency for
    // podman to start a stopped session through. Information, never a failure.
    const key = (await podmanAsync(cfg, ['container', 'inspect', '--format', '{{.NetworkSettings.SandboxKey}}', containerOf(name)])).stdout.trim();
    const byPath = key
      ? await podmanAsync(cfg, ['run', '--rm', '-i', '--pull=never', ...usernsArgs(cfg), '--network', `ns:${key}`, '--read-only', '--cap-drop=all', '--security-opt=no-new-privileges', '--log-driver=none', '--entrypoint', '["/usr/bin/tini","--","node"]', image, '-e', DIAL_SCRIPT, String(LISTEN_PORT)], { input: 'ping', timeout: 60_000 })
      : null;
    say(byPath && byPath.stdout.includes('inside: ping')
      ? { mark: ' ok ', label: `port: (for later) a helper joined by the namespace's path also reaches it (${key})` }
      : { mark: 'warn', label: `port: (for later) a helper joined by the namespace's path did not reach it: ${byPath ? lastLine(byPath) : 'podman named no path'}` });

    // STOPPED, AND NOT STARTED AGAIN BY A DIAL, though the record still says
    // running: that is the window between a session ending and a reconcile.
    await podmanAsync(cfg, ['stop', '-t', '5', containerOf(name)], { timeout: 30_000 });
    const refused = await dial(hubPort, name);
    const still = await running(name);
    say(!refused.ok && !still
      ? { mark: ' ok ', label: `port: a dial into a stopped container is refused (HTTP ${refused.status}) and does not start it` }
      : { mark: 'FAIL', label: `port: a dial into a stopped container ${refused.ok ? 'was answered' : 'was refused'}${still ? ', and the container is running again' : ''}` });
    await podmanAsync(cfg, ['start', containerOf(name)], { timeout: 60_000 });
    await until(async () => {
      const r = await dial(hubPort, name);
      return r.ok && r.heard === 'inside: ping';
    }, 30_000);

    // A HELPER STILL CONNECTED, AND THE SESSION'S STOP: quick, and nothing left.
    const holding = /** @type {any} */ (await dial(hubPort, name, { hold: true }));
    const before = holding.ok ? (await helpersOf(name)).length : 0;
    const t0 = performance.now();
    stop(name);
    const took = Math.round(performance.now() - t0);
    const after = await exists(name);
    holding.socket?.destroy();
    const left = await helpersOf(name);
    say(holding.ok && before > 0 && !after && left.length === 0 && took < STOP_MS
      ? { mark: ' ok ', label: `port: a stop with a helper connected removed both in ${took} ms` }
      : { mark: 'FAIL', label: `port: a stop with a helper connected took ${took} ms${after ? ', and left the container' : ''}${left.length ? `, and left ${left.join(', ')}` : ''}${holding.ok ? '' : ` (the held dial was refused: ${holding.text})`}` });

    // A DIAL RACING A STOP: whichever wins, the session stays stopped.
    const racer = await listener();
    if (!racer) return { medianMs };
    const racing = dial(hubPort, racer, { hold: true, port: HOLD_PORT });
    const caught = await until(async () => (await helpersOf(racer)).length > 0, 5_000);
    stop(racer);
    /** @type {any} */ (await racing).socket?.destroy();
    await new Promise((r) => setTimeout(r, 3_000));
    const back = await exists(racer);
    say(!back && (await helpersOf(racer)).length === 0
      ? { mark: ' ok ', label: `port: a dial racing a stop left the session's container gone (${caught ? 'its helper was up as the stop ran' : 'the stop ran before its helper was up'})` }
      : { mark: 'FAIL', label: `port: a dial racing a stop left the session's container ${(await running(racer)) ? 'running again' : 'in place'}` });
  } finally {
    for (const name of made) if (await exists(name)) stopSandboxContainer(cfg, name);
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
