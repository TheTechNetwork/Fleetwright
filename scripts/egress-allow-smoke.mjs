#!/usr/bin/env node
// A site allowed from a phone (protocol 31), on a real Podman, from the
// signed request to the bytes a running session gets. docs/egress.md,
// "Allowing a site from the phone".
//
// WHY THIS EXISTS. The unit tests show each half of `egressallow` on its own:
// the sidecar's rule, with a signature check that answers whatever the test
// says (test/egress-allow.test.js); the record and the decision
// (egress-allowed.js); what the hub asks of podman (test/egress.test.js).
// The probe (scripts/egress-smoke.mjs) shows a changed list reaching a
// running proxy, but it changes the list itself, as the hub would, and never
// asks the box. Nothing ran the whole thing: a phone's signature checked
// against a key list the minter signed, the sidecar's rule on it, the line
// it builds reaching the hub's own route, the hub writing it down and telling
// the person's proxy, and a session already running on that proxy reaching
// the site. This runs exactly that, on the runner's rootless Podman in CI
// (.github/workflows/sandbox.yml), after the probe.
//
// WHAT IS REAL. The sidecar (Sidecar), with its own IntentKeys: it pins the
// minter's key from the fleet's address and takes a key list only if that
// key signed it, and every request below is signed, or not, with P-256 keys
// made here, as a phone's are. The hub's HTTP route (HttpAdapter), its
// session manager and registry, the hub's record of what was refused
// (EgressSeen) and the sidecar's watcher reading it. ensureEgress, the
// proxies, their networks, and a container on each person's network put
// there by the session line's own arguments (sessionReachArgs), each with a
// tmux pane named for it, as a session's is, so the hub counts it running.
// And the coordinator that turns the box's event into a push
// (CoordinatorCore), and the push's envelope for a phone with a key and for
// one without.
//
// WHAT STANDS IN. The minter's two answers: its key at the fleet's address,
// and the key list, which is signed here with a minter key made here, in
// the same bytes the minter signs (vault.js answerVaultKeys). The
// coordinator's relay of frames between the two, which is a function call
// here rather than a socket. And the session's program: node, running
// SESSION_SCRIPT, told what to try over its stdin, in place of an engine.
// What the session is (its network, its proxy, its arguments, its name, its
// pane) is a session's.
//
// THE HOUR. A session is told of a refused site once an hour at most
// (egress-seen.js NOTICE_QUIET_MS), and the hub reads its clock with
// Date.now(), which nothing hands in. So the three reads that decide it run
// under node's own mock of Date (node:test MockTimers), set two hours back
// and moved forward between them, and every other step runs on the real
// clock. Back and not forward, because a read asks podman for the proxy's
// log since its last read, and a read in the future would ask for nothing.
//
// NAMES THAT LEAD SOMEWHERE NO PROXY GOES. Four names under
// allow-smoke.invalid (RFC 6761: nobody's), which this run makes resolve,
// inside every container it starts and nowhere else, to loopback, the cloud
// metadata address, podman's default network and the other person's
// session: a hosts file of its own, given to podman as its base hosts file
// through CONTAINERS_CONF_OVERRIDE. Nothing outside this run's containers
// reads it, and no other address on this machine's network is asked for.
//
// AND ONE THAT LEADS TO THIS MACHINE'S OWN NETWORK (protocol 33), which the
// proxy refuses unless the box's admin turned "Sessions may reach this
// network" on (sandbox/egress/proxy.mjs, "AND THE MACHINE'S OWN NETWORK").
// To show the switch reaching something, there has to be something there:
// a podman network of this run's own, on a private subnet outside every
// egress subnet and podman's own (LAN_SUBNETS, the first podman agrees is
// free), and on it one container of the session image listening on 443 and
// saying a line of this run's own when a connection opens. The proxy reaches
// it the way it reaches the internet, out of podman's network and through
// the host's routing between the two bridges, which is the path a box's LAN
// is reached by; the run never touches the host's own LAN, or its address.
// `lan.allow-smoke.invalid` resolves to it, in this run's containers alone.
//
// WHAT IT IS NOT: a box under systemd, a phone, or a coordinator's socket.
// What reaches the box is what a coordinator would send it; what a phone
// shows is the apps' (test/egress-in-apps.test.js).
//
//   node scripts/egress-allow-smoke.mjs --image localhost/fleetwright-session:engines-smoke
//   node scripts/egress-allow-smoke.mjs --image docker.io/library/node:24-alpine --ca /path/to/ca-bundle.crt
//
// `--ca` only where this machine's outbound TLS is re-signed by a proxy of
// its own (a sandbox, not a runner): the bundle is mounted read-only into
// the session containers for node to trust. The egress proxy never sees it.
//
// Prints a line for each of the seven things below, and exits 1 on any FAIL.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { mock } from 'node:test';

import { loadConfig } from '../src/config.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { ownerTag } from '../src/core/accounts.js';
import { egressNetworkFor, ensureEgress, LISTS_DIR, proxyContainerFor, sessionReachArgs } from '../src/core/egress.js';
import { podman } from '../src/core/podman.js';
import { Registry } from '../src/core/registry.js';
import { usernsArgs } from '../src/core/sandbox-userns.js';
import { SessionManager } from '../src/core/sessions.js';
import { killSession, newSession } from '../src/core/tmux.js';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { generateKeyPair, sign, signingInput } from '../src/fleet/crypto.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { seedPins } from '../src/fleet/host/pinned-admins.js';
import { Sidecar } from '../src/fleet/host/sidecar.js';
import { delegationSigningInput, intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { envelopeFor } from '../src/fleet/push.js';
import { openWith, toBase64Url } from '../src/fleet/push-crypto.js';

const argv = process.argv.slice(2);
const flag = (name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] ?? '' : '');
const image = flag('--image');
const ca = flag('--ca');
if (!image) {
  console.error('egress-allow-smoke: name the session image to run: --image <name>');
  process.exit(2);
}
if (ca && !existsSync(ca)) {
  console.error(`egress-allow-smoke: no CA bundle at ${ca}`);
  process.exit(2);
}

/** This box's name, the fleet's address, and who is in it. Nobody's addresses (RFC 6761). */
const HOST = 'allow-smoke-box';
const ORIGIN = 'https://allow-smoke.invalid';
const ADA = 'allow-smoke-ada@fleetwright.invalid';
const ELI = 'allow-smoke-eli@fleetwright.invalid';

/** What each session is asked to reach. */
const SITE = Object.freeze({
  // Claude's own, always on every list: the tunnel held open across every change.
  kept: 'api.anthropic.com',
  // Allowed for Eli alone, then taken off.
  mine: 'example.org',
  // Allowed for everybody, then taken off.
  everybody: 'example.net',
  // Refused, never allowed: what the notices are about. Never looked up.
  blocked: ['first.blocked.allow-smoke.invalid', 'second.blocked.allow-smoke.invalid', 'third.blocked.allow-smoke.invalid'],
});
/**
 * The listener on this run's own private network (header, "AND ONE THAT
 * LEADS TO THIS MACHINE'S OWN NETWORK"): its name, the subnets tried for
 * it, none inside an egress subnet (10.89.201.0 to 10.90.8.255 by default)
 * or podman's 10.88/16, and its address once it has one.
 */
const LAN = { name: 'lan.allow-smoke.invalid', address: '', network: '', container: '' };
const LAN_SUBNETS = ['192.168.237.0/24', '192.168.239.0/24', '10.231.77.0/24', '172.29.233.0/24'];
/** What the listener says when a connection opens: a line of this run's own, so nothing else can answer for it. */
const LAN_SERVER = String.raw`
const word = process.argv[1];
require('net').createServer((s) => { s.on('error', () => {}); s.write(word + '\n'); s.on('data', (d) => s.write(d)); }).listen(443, '0.0.0.0', () => process.stdout.write('listening\n'));
`;

/** Names this run resolves to where the proxy never connects, and the word its refusal says for each. */
const PRIVATE = Object.freeze([
  { name: 'loopback.allow-smoke.invalid', address: '127.0.0.1', why: 'loopback' },
  { name: 'metadata.allow-smoke.invalid', address: '169.254.169.254', why: 'link-local' },
  { name: 'podman.allow-smoke.invalid', address: '10.88.0.1', why: 'podman' },
  // Ada's session's address, filled in once it has one.
  { name: 'peer.allow-smoke.invalid', address: '', why: '' },
]);

/**
 * What a session runs: told what to try over its stdin, a JSON line each,
 * and answering on stdout with the same id. Every connection goes through
 * the proxy its line names, as a session's tools do. `hold` opens a tunnel
 * and a TLS session inside it, and keeps both open, idle, under a key; `tls`
 * sends one request over a session held open and reads the status it
 * answers, which uses it up; `closed` waits for one to be closed from the
 * far end; `until` asks again every half second until a CONNECT is let
 * through.
 */
const SESSION_SCRIPT = String.raw`
const net = require('net'), tls = require('tls');
const [ph, pp] = [process.argv[1].split(':')[0], Number(process.argv[1].split(':')[1])];
const held = new Map();
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
function connect(host, port) {
  return new Promise((done) => {
    let buf = '';
    const s = net.connect({ host: ph, port: pp });
    const t = setTimeout(() => { s.destroy(); done({ error: 'no answer in 15 s' }); }, 15000);
    s.on('error', (e) => { clearTimeout(t); done({ error: String(e.code || e.message) }); });
    s.on('connect', () => s.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n'));
    const head = (d) => { buf += d; if (buf.indexOf('\r\n\r\n') < 0) return; s.removeListener('data', head); clearTimeout(t); done({ line: buf.split('\r\n')[0], socket: s, rest: buf.slice(buf.indexOf('\r\n\r\n') + 4) }); };
    s.on('data', head);
    s.on('close', () => { clearTimeout(t); done({ line: buf.split('\r\n')[0] || null }); });
  });
}
const ok = (line) => /^HTTP\/\d\.\d 200/.test(line || '');
function handshake(socket, host) {
  return new Promise((done) => {
    const t = setTimeout(() => done({ error: 'no handshake in 15 s' }), 15000);
    const c = tls.connect({ socket, servername: host }, () => { clearTimeout(t); done({ tls: c }); });
    c.on('error', (e) => { clearTimeout(t); done({ error: String(e.code || e.message) }); });
  });
}
function speak(c, host) {
  return new Promise((done) => {
    const t = setTimeout(() => done({ error: 'no answer in 15 s' }), 15000);
    let r = '';
    c.on('data', (x) => { r += x; const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(r); if (m) { clearTimeout(t); done({ code: Number(m[1]) }); } });
    c.on('error', (e) => { clearTimeout(t); done({ error: String(e.code || e.message) }); });
    c.on('close', () => { clearTimeout(t); done({ error: 'closed' }); });
    c.write('GET / HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n');
  });
}
const ops = {
  async hold({ key, host }) {
    const r = await connect(host, 443);
    if (!r.socket || !ok(r.line)) { r.socket?.destroy(); return { line: r.line ?? null, error: r.error ?? null }; }
    const h = { socket: r.socket, closed: false, host, tls: null };
    r.socket.on('close', () => { h.closed = true; });
    r.socket.on('error', () => {});
    held.set(key, h);
    const shook = await handshake(r.socket, host);
    h.tls = shook.tls ?? null;
    return { line: r.line, error: shook.error ?? null };
  },
  async ask({ host, port }) {
    const r = await connect(host, port || 443);
    r.socket?.destroy();
    return { line: r.line ?? null, error: r.error ?? null, body: r.rest ?? null };
  },
  // A tunnel with no TLS in it, held open under a key: the first line the
  // far end says, which is how a listener of this run's own is known.
  async raw({ key, host }) {
    const r = await connect(host, 443);
    if (!r.socket || !ok(r.line)) { r.socket?.destroy(); return { line: r.line ?? null, error: r.error ?? null, body: r.rest ?? null }; }
    const h = { socket: r.socket, closed: false, host, tls: null };
    r.socket.on('close', () => { h.closed = true; });
    r.socket.on('error', () => {});
    held.set(key, h);
    const said = await new Promise((done) => {
      let b = r.rest || '';
      if (b.indexOf('\n') >= 0) return done(b.split('\n')[0]);
      const t = setTimeout(() => done(b || null), 15000);
      const f = (d) => { b += d; if (b.indexOf('\n') < 0) return; clearTimeout(t); r.socket.removeListener('data', f); done(b.split('\n')[0]); };
      r.socket.on('data', f);
    });
    return { line: r.line, said };
  },
  async until({ host, ms }) {
    const start = Date.now();
    let r = null;
    while (Date.now() - start < ms) {
      r = await connect(host, 443);
      r.socket?.destroy();
      if (ok(r.line)) break;
      await new Promise((x) => setTimeout(x, 500));
    }
    return { line: r?.line ?? null, error: r?.error ?? null, after: Date.now() - start };
  },
  async tls({ key }) {
    const h = held.get(key);
    if (!h) return { error: 'nothing held under ' + key };
    if (h.closed || !h.tls) return { error: 'closed' };
    return speak(h.tls, h.host);
  },
  async closed({ key, ms }) {
    const h = held.get(key);
    if (!h) return { error: 'nothing held under ' + key };
    const start = Date.now();
    while (!h.closed && Date.now() - start < ms) await new Promise((x) => setTimeout(x, 100));
    return { closed: h.closed, after: Date.now() - start };
  },
};
require('readline').createInterface({ input: process.stdin }).on('line', async (l) => {
  let m;
  try { m = JSON.parse(l); } catch { return; }
  const op = ops[m.op];
  say({ id: m.id, ...(op ? await op(m) : { error: 'no such op' }) });
});
say({ ready: true });
`;

const quiet = { debug() {}, info() {}, warn() {}, error() {} };
/** @type {Array<{ status: ' ok '|'FAIL', label: string, detail: string }>} */
const lines = [];
const line = (good, label, detail) => lines.push({ status: good ? ' ok ' : 'FAIL', label, detail });
const said = (r) => (r?.line ?? r?.error ?? (r?.code ? `HTTP ${r.code}` : JSON.stringify(r)));
const through = (r) => /^HTTP\/\d\.\d 200/.test(String(r?.line));
const refused = (r) => /^HTTP\/\d\.\d 403/.test(String(r?.line));

// ── Everything this run makes, and only that, removed at the end ───────────

const scratch = mkdtempSync(path.join(os.tmpdir(), 'fleetwright-allow-smoke-'));
const hostsFile = path.join(scratch, 'hosts');
const writeHosts = () => writeFileSync(hostsFile, `${[...PRIVATE, LAN].filter((p) => p.address).map((p) => `${p.address} ${p.name}`).join('\n')}\n`);
/** @type {import('../src/config.js').Config} */
let cfg;
/** The hub's session records. @type {Registry} */
let registry;
// Removed with everything else if any of this fails, as below if anything after it does.
try {
  writeHosts();
  writeFileSync(path.join(scratch, 'containers.conf'), `[containers]\nbase_hosts_file = "${hostsFile}"\n`);
  process.env.CONTAINERS_CONF_OVERRIDE = path.join(scratch, 'containers.conf');
  // A tmux server of this run's own, so the hub's sessions are ours and no one else's panes are read.
  mkdirSync(path.join(scratch, 'tmux'), { mode: 0o700 });
  process.env.TMUX_TMPDIR = path.join(scratch, 'tmux');
  cfg = {
    ...loadConfig({
      ...process.env,
      FLEETWRIGHT_STATE_DIR: path.join(scratch, 'state'),
      FLEETWRIGHT_WORKDIR: path.join(scratch, 'work'),
      FLEETWRIGHT_SANDBOX: '1',
      FLEETWRIGHT_SANDBOX_EGRESS: 'allowlist',
      FLEETWRIGHT_SANDBOX_IMAGE: image,
      FLEETWRIGHT_ADOPT_UNTRACKED: '0',
    }),
    // On loopback, on a port of its own; and the box's own extra sites left
    // out, so every list here is the same on every runner.
    port: 0, bind: '127.0.0.1', sandboxEgressAllow: [], sandboxEgressAllowHttp: [],
  };
  mkdirSync(cfg.stateDir, { recursive: true });
  mkdirSync(cfg.workdir, { recursive: true });
  registry = new Registry(cfg);
} catch (e) {
  rmSync(scratch, { recursive: true, force: true });
  throw e;
}
/** @type {Array<{ email: string, name: string, container: string, child: import('node:child_process').ChildProcess|null }>} */
const sessions = [];
/** @type {Array<() => Promise<unknown>|unknown>} */
const undo = [];

try {
  await run();
} catch (e) {
  line(false, 'the smoke ran to its end', `it stopped: ${/** @type {Error} */ (e).stack ?? e}`);
} finally {
  mock.timers.reset();
  for (const u of undo.reverse()) {
    try { await u(); } catch { /* the lines below say what is left */ }
  }
  for (const s of sessions) {
    s.child?.kill('SIGKILL');
    podman(cfg, ['rm', '-f', '-t', '0', s.container], { timeout: 60_000 });
    killSession(s.name);
  }
  spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
  for (const email of [ADA, ELI]) podman(cfg, ['rm', '-f', '-t', '0', proxyContainerFor(email)], { timeout: 60_000 });
  for (const email of [ADA, ELI]) podman(cfg, ['network', 'rm', egressNetworkFor(email)], { timeout: 60_000 });
  if (LAN.container) podman(cfg, ['rm', '-f', '-t', '0', LAN.container], { timeout: 60_000 });
  if (LAN.network) podman(cfg, ['network', 'rm', LAN.network], { timeout: 60_000 });
  const left = [...[ADA, ELI].map(egressNetworkFor), ...(LAN.network ? [LAN.network] : [])].filter((n) => podman(cfg, ['network', 'inspect', n], { timeout: 30_000 }).status === 0);
  const ctrs = podman(cfg, ['ps', '-a', '--format', '{{.Names}}'], { timeout: 30_000 }).stdout.split('\n').filter((n) => sessions.some((s) => s.container === n) || (LAN.container && n === LAN.container));
  rmSync(scratch, { recursive: true, force: true });
  line(!left.length && !ctrs.length && !existsSync(scratch), 'everything this run made is removed', left.length || ctrs.length ? `still there: ${[...left, ...ctrs].join(', ')}` : `${scratch}, three networks, two proxies, two sessions, one listener`);
}
// In the order of the seven things, though 5 runs first (notices, below).
lines.sort((a, b) => a.label.localeCompare(b.label));
for (const l of lines) console.log(`${l.status}  ${l.label}${l.detail ? `  — ${l.detail}` : ''}`);
process.exit(lines.some((l) => l.status === 'FAIL') ? 1 : 0);

// ── The run ────────────────────────────────────────────────────────────────

async function run() {
  // THE KEYS: the minter's, the box's own, and a phone each for Ada and Eli.
  const minter = await generateKeyPair();
  const boxKey = await generateKeyPair();
  const jwk = (k) => ({ kty: 'EC', crv: 'P-256', x: String(k.publicJwk.x), y: String(k.publicJwk.y) });
  /** @type {Record<string, { email: string, privateJwk: any, kid: string, key: any }>} */
  const phone = {};
  for (const email of [ADA, ELI]) {
    const k = await generateKeyPair();
    phone[email] = { email, privateJwk: k.privateJwk, kid: await keyId(jwk(k)), key: jwk(k) };
  }
  /** The minter's key list, for the box that asked, in the bytes the minter signs (vault.js answerVaultKeys). */
  const keyList = async (request) => {
    const payload = { v: 1, at: Date.now(), host: await keyId(request.hostKey), people: Object.values(phone).map((p) => ({ email: p.email, keys: [{ kid: p.kid, key: p.key, label: 'phone' }] })) };
    return { ok: true, payload, signature: await sign(minter.privateJwk, signingInput('vault-keys-answer', payload)) };
  };
  /** The fleet's address answering with the minter's key, or with nothing a minter says. */
  const wellKnown = (answers) => async (url) => {
    if (String(url) !== `${ORIGIN}/.well-known/fleetwright-minter`) throw new Error(`asked ${url}`);
    return answers
      ? new Response(JSON.stringify({ signing: jwk(minter), fleets: false }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response('not here', { status: 404 });
  };

  // THE HUB, on loopback, with its sidecar's own token.
  const manager = new SessionManager(cfg, registry);
  const sidecarToken = randomBytes(24).toString('hex');
  const adapter = new HttpAdapter(cfg, { sessions: manager, login: /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null }), token: ensureApiToken(cfg), sidecarToken });
  await adapter.start();
  undo.push(() => new Promise((r) => { adapter.server?.closeAllConnections(); adapter.server?.close(() => r(null)); }));
  const hubUrl = `http://127.0.0.1:${/** @type {any} */ (adapter.server).address().port}`;

  // THE SIDECAR, three times: one that checks signatures, and two that
  // cannot (a minter that gives no key at the fleet's address, and a box
  // with no key of its own to ask for a list with). All take other work on
  // the fleet's word (FLEETWRIGHT_REQUIRE_SIGNED off, the constructor's own).
  /** @type {any[]} */
  const frames = [];
  const sidecarOf = (/** @type {string} */ id, /** @type {{ vaultKey?: any, answers?: boolean }} */ { vaultKey = null, answers = true } = {}) => {
    const dir = mkdtempSync(path.join(scratch, `${id}-`));
    /** @type {any} */
    let me = null;
    me = new Sidecar({
      hub: new HubClient({ baseUrl: hubUrl, token: sidecarToken, readTimeoutMs: 10_000 }),
      transport: /** @type {any} */ ({
        origin: ORIGIN, onMessage() {}, start: async () => true, stop: async () => true,
        // THE COORDINATOR'S RELAY: a box's ask for the key list goes to the
        // minter and its answer comes back as `minted` (core.js #onHostKeys).
        send: (/** @type {any} */ m) => {
          frames.push(m);
          if (m.kind === 'keys') void keyList(m.request).then((a) => me.handle({ v: PROTOCOL_VERSION, kind: 'minted', id: m.id, ...a }));
          return true;
        },
      }),
      hostId: HOST, healthIntervalMs: 0, watch: id === 'box', xoStateDir: dir, logger: quiet,
      ...(vaultKey ? { vaultKey } : {}), fetchImpl: wellKnown(answers),
    });
    // Told by the coordinator's first config frame, on a coordinator that speaks 31.
    me.coordinatorSpeaks = PROTOCOL_VERSION;
    return { sidecar: me, dir };
  };
  const boxVault = { publicJwk: boxKey.publicJwk, sign: (/** @type {string} */ m) => sign(boxKey.privateJwk, m) };
  const box = sidecarOf('box', { vaultKey: boxVault });
  const noMinter = sidecarOf('no-minter', { vaultKey: boxVault, answers: false });
  const noKey = sidecarOf('no-key');
  // What the sidecar does once it has a socket (sidecar.js, on connect): ask for the list.
  const took = await box.sidecar.intentKeys.refresh();
  const notTaken = await noMinter.sidecar.intentKeys.refresh();
  if (!took || notTaken || noKey.sidecar.intentKeys !== null) throw new Error(`the signature checks are not as set up: ${box.sidecar.intentKeys.problem ?? ''}`);

  let n = 0;
  const tail = randomBytes(4).toString('hex');
  /**
   * An intent as a coordinator delivers it: signed by `who`'s phone for this
   * box, or carrying a delegation in place of a signature, or neither.
   * @param {string} who @param {string} verb @param {Record<string, unknown>} p @param {{ sign?: boolean, delegation?: any }} [how]
   */
  const intentOf = async (who, verb, p, how = {}) => {
    const id = `allow-smoke-${tail}-${String(++n).padStart(3, '0')}`;
    const issuedAt = Date.now();
    /** @type {any} */
    const intent = { v: PROTOCOL_VERSION, kind: 'intent', id, verb, params: p, actor: who, issuedAt };
    if (how.sign !== false && !how.delegation) {
      intent.sig = await sign(phone[who].privateJwk, intentSigningInput({ actor: who, id, issuedAt, params: p, verb }, HOST));
      intent.kid = phone[who].kid;
    }
    if (how.delegation) intent.delegation = how.delegation;
    return intent;
  };
  /** An `egressallow`. @param {string} who @param {Record<string, unknown>} params @param {{ sign?: boolean, delegation?: any }} [how] */
  const ask = (who, params, how = {}) => intentOf(who, 'egressallow', { kind: 'https', scope: 'me', op: 'add', ...params }, how);
  /** An `egresslan` (protocol 33). @param {string} who @param {'on'|'off'} to @param {{ sign?: boolean, delegation?: any }} [how] */
  const lanAsk = (who, to, how = {}) => intentOf(who, 'egresslan', { to }, how);
  /** A grant `who`'s phone signed, with its real key, for `verbs`. */
  const grantOf = async (/** @type {string[]} */ verbs, who = ELI) => {
    const now = Date.now();
    const grant = { v: 1, id: `allow-smoke-grant-${tail}-${verbs.join('-')}`, actor: who, verbs, hosts: [HOST], match: {}, issuedAt: now, expires: now + 3_600_000 };
    return { grant, sig: await sign(phone[who].privateJwk, delegationSigningInput(grant)), kid: phone[who].kid };
  };

  // THE LISTENER ON A PRIVATE NETWORK OF THIS RUN'S OWN, before any proxy
  // is made, so the name for it is in every proxy's hosts file.
  await startListener(tail);
  writeHosts();

  // THE SESSIONS: Ada's first, whose address the peer name then points at;
  // then the hosts file is final, and Eli's proxy is made with it.
  const ada = await startSession(ADA);
  PRIVATE[3].address = ada.address;
  PRIVATE[3].why = 'egress-subnet';
  writeHosts();
  const eli = await startSession(ELI);
  const proxyOf = (/** @type {string} */ email) => proxyContainerFor(email);
  const idOf = (/** @type {string} */ email) => podman(cfg, ['container', 'inspect', '--format', '{{.Id}}', proxyOf(email)], { timeout: 30_000 }).stdout.trim();
  const listsOf = (/** @type {string} */ email) => {
    const dir = path.join(cfg.stateDir, 'egress', ownerTag(email), LISTS_DIR);
    return ['allow.list', 'http.list'].map((f) => { try { return readFileSync(path.join(dir, f), 'utf8'); } catch (e) { return String(/** @type {any} */ (e).code); } }).join('\n--\n');
  };
  const records = () => ['machine-allowed.json', path.join(ownerTag(ADA), 'allowed.json'), path.join(ownerTag(ELI), 'allowed.json')]
    .map((f) => { try { return readFileSync(path.join(cfg.stateDir, 'egress', f), 'utf8'); } catch (e) { return String(/** @type {any} */ (e).code); } }).join('\n--\n');
  const reloads = (/** @type {string} */ email) => logOf(proxyOf(email)).filter((l) => l.t === 'reload' && l.ok === true).length;
  const removedTunnels = (/** @type {string} */ email, /** @type {string} */ site) => logOf(proxyOf(email)).filter((l) => l.why === 'removed' && l.host === site).length;

  /** A tunnel and a TLS session in it to the site Claude needs, held open by `s` under `key` across a change. */
  const hold = async (/** @type {any} */ s, /** @type {string} */ key) => {
    const h = await s.do({ op: 'hold', key, host: SITE.kept });
    if (!through(h) || h.error) throw new Error(`${s.email}'s session could not hold a tunnel to ${SITE.kept}: ${said(h)}`);
  };

  // 5 FIRST, while nothing else has been refused: a notice names the first
  // site a session was refused since its last, and counts the rest.
  await notices({ box, eli, adapter, frames });

  // 1. SIGNED, FOR ELI: taken, and reached by Eli's running session through the same proxy.
  {
    const label = '1. a signed Allow for me reaches the running session through the same proxy, its open tunnel kept';
    const before = await eli.do({ op: 'ask', host: SITE.mine });
    await hold(eli, 'kept1');
    const id = idOf(ELI);
    const loads = reloads(ELI);
    const t0 = Date.now();
    const r = await box.sidecar.handle(await ask(ELI, { site: SITE.mine }));
    const reached = await eli.do({ op: 'until', host: SITE.mine, ms: 30_000 });
    const seconds = ((Date.now() - t0) / 1000).toFixed(1);
    const kept = await eli.do({ op: 'tls', key: 'kept1' });
    const same = id !== '' && idOf(ELI) === id;
    const reloaded = reloads(ELI) > loads;
    const adaStill = await ada.do({ op: 'ask', host: SITE.mine });
    line(refused(before) && r.ok === true && through(reached) && typeof kept.code === 'number' && same && reloaded && refused(adaStill), label,
      `before: ${said(before)}; box: ${r.ok ? 'taken' : `refused (${r.error?.code})`} “${r.text}”; reached in ${seconds} s: ${said(reached)}; ` +
      `${SITE.kept} through the tunnel held open: ${said(kept)}; proxy ${same ? `the same (${id.slice(0, 12)})` : `replaced (${id.slice(0, 12)} → ${idOf(ELI).slice(0, 12)})`}, ` +
      `${reloaded ? 'read its lists again on SIGHUP' : 'printed no reload'}; Ada's session, not allowed it: ${said(adaStill)}`);
  }

  // 2. DELEGATED, UNSIGNED, OR WHERE NO SIGNATURE CAN BE CHECKED: refused, nothing changed.
  {
    const target = 'www.example.org';
    const cases = [
      ['a grant Eli signed for stop, carried with it', box.sidecar, await ask(ELI, { site: target }, { delegation: await grantOf(['stop']) })],
      ['a grant Eli signed naming egressallow itself', box.sidecar, await ask(ELI, { site: target }, { delegation: await grantOf(['stop', 'egressallow']) })],
      ['unsigned, on a box that takes unsigned work', box.sidecar, await ask(ELI, { site: target }, { sign: false })],
      ['signed, on a box whose minter gives no key', noMinter.sidecar, await ask(ELI, { site: target })],
      ['signed, on a box with no key to ask for a list', noKey.sidecar, await ask(ELI, { site: target })],
    ];
    const disk = records();
    const lists = listsOf(ELI);
    const id = idOf(ELI);
    const loads = reloads(ELI);
    /** @type {string[]} */
    const said2 = [];
    let all = true;
    for (const [what, sc, intent] of cases) {
      const r = await sc.handle(intent);
      const good = r.ok === false && r.error?.code === 'signature_required';
      all &&= good;
      // What the check found, in the box's own words for it.
      const found = /\(([a-z-]+)\)\. Nothing was changed\.$/.exec(String(r.text))?.[1] ?? (/cannot check anybody/.test(String(r.text)) ? 'cannot check' : String(r.text));
      said2.push(`${what}: ${good ? `refused, ${found}` : `NOT REFUSED (${r.ok}, ${r.error?.code})`}`);
    }
    // And the box does take other work unsigned: its mode is off.
    const other = await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `allow-smoke-${tail}-other`, verb: 'peek', params: { name: eli.name }, actor: ELI, issuedAt: Date.now() });
    const after = await eli.do({ op: 'ask', host: target });
    const unchanged = records() === disk && listsOf(ELI) === lists && idOf(ELI) === id && reloads(ELI) === loads;
    line(all && unchanged && refused(after) && other.ok === true, '2. delegated, unsigned or unchecked, the same request changes nothing',
      `${said2.join('; ')}; records and lists ${unchanged ? 'unchanged, no reload' : 'CHANGED'}; ${target} from Eli's session: ${said(after)}; an unsigned peek on the same box: ${other.ok ? 'taken' : `refused: ${other.text}`}`);
  }

  // 3. FOR EVERYBODY: whoever runs it where nobody is pinned; a pinned admin alone where somebody is.
  {
    const free = await box.sidecar.handle(await ask(ELI, { site: SITE.everybody, scope: 'machine' }));
    const reachedA = await ada.do({ op: 'until', host: SITE.everybody, ms: 30_000 });
    const reachedE = await eli.do({ op: 'until', host: SITE.everybody, ms: 30_000 });
    line(free.ok === true && through(reachedA) && through(reachedE), '3a. for everybody, with nobody pinned, a signed request is taken',
      `Eli, signed: ${free.ok ? 'taken' : `refused (${free.error?.code}) ${free.text}`}; ${SITE.everybody} from Ada's session: ${said(reachedA)}, from Eli's: ${said(reachedE)}`);

    // Ada pinned on the box, as its operator pins her (fleetwright-sidecar pin-admin).
    const pinned = await seedPins(box.dir, [ADA]);
    const disk = records();
    const notPinned = await box.sidecar.handle(await ask(ELI, { site: SITE.everybody, scope: 'machine', op: 'remove' }));
    const stillE = await eli.do({ op: 'ask', host: SITE.everybody });
    const kept = records() === disk;
    const byAdmin = await box.sidecar.handle(await ask(ADA, { site: SITE.everybody, scope: 'machine', op: 'remove' }));
    const goneA = await ada.do({ op: 'ask', host: SITE.everybody });
    const goneE = await eli.do({ op: 'ask', host: SITE.everybody });
    line(Array.isArray(pinned) && notPinned.ok === false && notPinned.error?.code === 'pinned_admins' && through(stillE) && kept && byAdmin.ok === true && refused(goneA) && refused(goneE),
      '3b. for everybody, on a box that pins Ada, Eli is refused and Ada is taken',
      `pinned: ${JSON.stringify(pinned)}; Eli, signed, takes it off: ${notPinned.ok ? 'TAKEN' : `refused (${notPinned.error?.code})`}, record ${kept ? 'unchanged' : 'CHANGED'}, ${SITE.everybody} from Eli's: ${said(stillE)}; ` +
      `Ada, signed: ${byAdmin.ok ? 'taken' : `refused (${byAdmin.error?.code}) ${byAdmin.text}`}; then from Ada's: ${said(goneA)}, from Eli's: ${said(goneE)}`);
  }

  // 4. TAKEN OFF: the tunnel Eli's session holds to it is cut, and the other kept.
  {
    const held = await eli.do({ op: 'hold', key: 'mine', host: SITE.mine });
    await hold(eli, 'kept4');
    const id = idOf(ELI);
    const r = await box.sidecar.handle(await ask(ELI, { site: SITE.mine, op: 'remove' }));
    const cut = await eli.do({ op: 'closed', key: 'mine', ms: 15_000 });
    const again = await eli.do({ op: 'ask', host: SITE.mine });
    const kept = await eli.do({ op: 'tls', key: 'kept4' });
    line(through(held) && r.ok === true && cut.closed === true && refused(again) && removedTunnels(ELI, SITE.mine) >= 1 && typeof kept.code === 'number' && idOf(ELI) === id,
      '4. Stop allowing takes the site off and closes the tunnel open to it',
      `held open: ${said(held)}; box: ${r.ok ? 'taken' : `refused (${r.error?.code})`} “${r.text}”; the held tunnel ${cut.closed ? `closed after ${(cut.after / 1000).toFixed(1)} s` : 'STILL OPEN'}, ` +
      `the proxy said “removed” for it ${removedTunnels(ELI, SITE.mine)} time(s); asked again: ${said(again)}; ${SITE.kept} through its tunnel: ${said(kept)}; proxy ${idOf(ELI) === id ? 'the same' : 'REPLACED'}`);
  }

  // 6. NAMES THAT LEAD SOMEWHERE NO PROXY GOES: allowed, and still refused.
  {
    /** @type {string[]} */
    const out = [];
    let all = true;
    for (const p of PRIVATE) {
      const r = await box.sidecar.handle(await ask(ELI, { site: p.name }));
      const tried = await eli.do({ op: 'ask', host: p.name });
      const why = logOf(proxyOf(ELI)).filter((l) => l.host === p.name && l.port === 443 && typeof l.why === 'string' && !l.t).map((l) => l.why).at(-1) ?? null;
      const good = r.ok === true && refused(tried) && why === p.why;
      all &&= good;
      out.push(`${p.name} → ${p.address}: allowed ${r.ok ? 'yes' : `NO (${r.error?.code})`}, ${said(tried)}, refused as ${why ?? 'nothing'}`);
    }
    line(all, '6. a name allowed that leads to loopback, link-local, podman or another person stays refused', out.join('; '));
  }

  // 7. THIS MACHINE'S OWN NETWORK (protocol 33): refused for a name allowed
  // from a phone while the switch is off, reached once the box's admin turns
  // it on, never turned by a request she did not sign, and cut when off.
  await lanCases({ box, noMinter, noKey, eli, adapter, lanAsk, ask, grantOf, idOf, reloads, hold });
}

/**
 * The machine's own network, the switch and what it reaches.
 * @param {any} c
 */
async function lanCases({ box, noMinter, noKey, eli, adapter, lanAsk, ask, grantOf, idOf, reloads, hold }) {
  const proxy = proxyContainerFor(ELI);
  const record = () => { try { return readFileSync(path.join(cfg.stateDir, 'egress', 'machine-lan.json'), 'utf8'); } catch (e) { return String(/** @type {any} */ (e).code); } };
  const lanFile = () => { try { return readFileSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI), LISTS_DIR, 'lan'), 'utf8').trim(); } catch (e) { return String(/** @type {any} */ (e).code); } };
  const lanLines = () => logOf(proxy).filter((l) => l.host === LAN.name && !l.t && l.why === 'lan');
  const health = async () => (await box.sidecar.health()).egressLan;
  const banner = `LAN-SMOKE ${lastOf(LAN.container)}`;

  // 7a. Allowed from Eli's phone, and still refused while the switch is off.
  {
    const allowed = await box.sidecar.handle(await ask(ELI, { site: LAN.name }));
    const tried = await eli.do({ op: 'ask', host: LAN.name });
    const words = /has an address on this machine's own network/.test(String(tried.body));
    const lanSaid = lanLines().length;
    const off = await health();
    line(allowed.ok === true && refused(tried) && words && lanSaid >= 1 && off === false && lanFile() === 'refuse',
      '7a. a name allowed from the phone that leads to this machine’s own network is refused, as that, while the switch is off',
      `${LAN.name} → ${LAN.address} on ${LAN.network}; allowed for Eli: ${allowed.ok ? 'yes' : `NO (${allowed.error?.code})`}; asked: ${said(tried)}, “${String(tried.body ?? '').trim()}”; ` +
      `the proxy said lan ${lanSaid} time(s); health egressLan: ${off}; the file beside Eli's lists: ${lanFile()}`);
  }

  // 7b. Turned on any way but signed by the box's pinned admin: refused, nothing changed.
  {
    const cases = [
      ['a grant Ada signed for stop, carried with it', box.sidecar, await lanAsk(ADA, 'on', { delegation: await grantOf(['stop'], ADA) }), 'signature_required'],
      ['a grant Ada signed naming egresslan itself', box.sidecar, await lanAsk(ADA, 'on', { delegation: await grantOf(['stop', 'egresslan'], ADA) }), 'signature_required'],
      ['unsigned, on a box that takes unsigned work', box.sidecar, await lanAsk(ADA, 'on', { sign: false }), 'signature_required'],
      ['signed, on a box whose minter gives no key', noMinter.sidecar, await lanAsk(ADA, 'on'), 'signature_required'],
      ['signed, on a box with no key to ask for a list', noKey.sidecar, await lanAsk(ADA, 'on'), 'signature_required'],
      ['signed by Eli, who is not pinned', box.sidecar, await lanAsk(ELI, 'on'), 'pinned_admins'],
    ];
    const disk = record();
    const id = idOf(ELI);
    const loads = reloads(ELI);
    /** @type {string[]} */
    const out = [];
    let all = true;
    for (const [what, sc, intent, code] of cases) {
      const r = await sc.handle(intent);
      const good = r.ok === false && r.error?.code === code;
      all &&= good;
      out.push(`${what}: ${good ? `refused (${code})` : `NOT REFUSED AS ${code} (${r.ok}, ${r.error?.code})`}`);
    }
    const after = await eli.do({ op: 'ask', host: LAN.name });
    const unchanged = record() === disk && lanFile() === 'refuse' && idOf(ELI) === id && reloads(ELI) === loads && (await health()) === false;
    line(all && unchanged && refused(after), '7b. delegated, unsigned, unchecked or unpinned, turning it on changes nothing',
      `${out.join('; ')}; record ${unchanged ? 'unchanged, no reload, health still false' : `CHANGED (${record()}, ${lanFile()})`}; ${LAN.name} from Eli's session: ${said(after)}`);
  }

  // 7c. Turned on by Ada, signed: the same proxy reads it again, and Eli's
  // running session reaches the listener.
  {
    await hold(eli, 'kept7');
    const id = idOf(ELI);
    const loads = reloads(ELI);
    const t0 = Date.now();
    const r = await box.sidecar.handle(await lanAsk(ADA, 'on'));
    /** @type {any} */
    let reached = null;
    for (const until = Date.now() + 30_000; Date.now() < until;) {
      reached = await eli.do({ op: 'raw', key: 'lan', host: LAN.name });
      if (through(reached)) break;
      await new Promise((x) => setTimeout(x, 500));
    }
    const seconds = ((Date.now() - t0) / 1000).toFixed(1);
    const kept = await eli.do({ op: 'tls', key: 'kept7' });
    const on = await health();
    line(r.ok === true && through(reached) && reached?.said === banner && idOf(ELI) === id && reloads(ELI) > loads && typeof kept.code === 'number' && on === true && lanFile() === 'allow',
      '7c. turned on by the pinned admin, signed, the same proxy lets the running session reach the listener',
      `box: ${r.ok ? 'taken' : `refused (${r.error?.code})`} “${r.text}”; reached in ${seconds} s: ${said(reached)}, the listener said “${reached?.said ?? ''}”${reached?.said === banner ? '' : ` (WANTED “${banner}”)`}; ` +
      `proxy ${idOf(ELI) === id ? 'the same' : 'REPLACED'}, ${reloads(ELI) > loads ? 'read it again on SIGHUP' : 'printed no reload'}; ${SITE.kept} through the tunnel held open: ${said(kept)}; health egressLan: ${on}`);
  }

  // 7d. Turned off: the tunnel open to the listener is cut and said as lan.
  {
    await hold(eli, 'kept7d');
    const before = lanLines().length;
    const r = await box.sidecar.handle(await lanAsk(ADA, 'off'));
    const cut = await eli.do({ op: 'closed', key: 'lan', ms: 15_000 });
    const again = await eli.do({ op: 'ask', host: LAN.name });
    const kept = await eli.do({ op: 'tls', key: 'kept7d' });
    const cutSaid = lanLines().length > before;
    line(r.ok === true && cut.closed === true && cutSaid && refused(again) && typeof kept.code === 'number' && (await health()) === false && lanFile() === 'refuse',
      '7d. turned off, the tunnel open to the listener is closed and said as lan, and the rest kept',
      `box: ${r.ok ? 'taken' : `refused (${r.error?.code})`} “${r.text}”; the held tunnel ${cut.closed ? `closed after ${(cut.after / 1000).toFixed(1)} s` : 'STILL OPEN'}, the proxy said lan for it: ${cutSaid ? 'yes' : 'NO'}; ` +
      `asked again: ${said(again)}; ${SITE.kept} through its tunnel: ${said(kept)}`);
  }

  // 7e. And its person is told it was the machine's own network, not the
  // list: the hub's read of the proxy's minute, and the watcher's event.
  {
    const printed = await waitFor(() => logOf(proxy).some((l) => l.t === 'tally' && l.host === LAN.name && l.why === 'lan'), 75_000);
    // An hour past Eli's last notice (5a, two hours back on the mock clock).
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 3_600_000 });
    try {
      await adapter.egressSeen.ingest();
    } finally {
      mock.timers.reset();
    }
    /** @type {any[]} */
    const fired = [];
    const was = box.sidecar.transport.send;
    box.sidecar.transport.send = (/** @type {any} */ m) => { fired.push(m); return was(m); };
    await box.sidecar.watcher.tick();
    box.sidecar.transport.send = was;
    const e = fired.find((m) => m.kind === 'event' && m.event === 'session.egress-blocked');
    line(printed && e?.site === LAN.name && e?.siteWhy === 'lan' && /own network/.test(String(e?.text)) && !/not on the list/.test(String(e?.text)),
      '7e. a site refused for this machine’s own network is said to its person as that, never as the list',
      e ? `event: ${e.name} ${e.site} siteWhy ${e.siteWhy}, “${e.text}”` : `no event (the proxy's minute printed it: ${printed})`);
  }
}

/** The last eight characters of a name. @param {string} s */
function lastOf(s) {
  return s.slice(-8);
}

/**
 * The listener (LAN): a podman network on the first of LAN_SUBNETS podman
 * agrees is free, and one container of the session image on it saying its
 * line on 443. Root in the container, which binds 443 in its own namespace
 * and is not root on the host under rootless podman.
 * @param {string} runTail
 */
async function startListener(runTail) {
  const network = `allow-smoke-lan-${runTail}`;
  for (const subnet of LAN_SUBNETS) {
    const made = podman(cfg, ['network', 'create', '--subnet', subnet, network], { timeout: 60_000 });
    if (made.status !== 0) continue;
    LAN.network = network;
    LAN.address = subnet.replace(/0\/24$/, '10');
    break;
  }
  if (!LAN.network) throw new Error(`no private subnet for the listener was free: ${LAN_SUBNETS.join(', ')}`);
  LAN.container = `allow-smoke-lan-listener-${runTail}`;
  const r = podman(cfg, ['run', '-d', '--name', LAN.container, '--network', `${LAN.network}:ip=${LAN.address}`, '--user', '0:0', '--entrypoint', 'node', image, '-e', LAN_SERVER, `LAN-SMOKE ${lastOf(LAN.container)}`], { timeout: 10 * 60_000 });
  if (r.status !== 0) throw new Error(`the listener did not start: ${r.stderr.trim().slice(0, 300)}`);
  if (!(await waitFor(() => /listening/.test(podman(cfg, ['logs', LAN.container], { timeout: 30_000 }).stdout), 60_000))) {
    throw new Error(`the listener never said it was listening: ${printedOf(LAN.container)}`);
  }
}

/** @param {string} container */
function printedOf(container) {
  const r = podman(cfg, ['logs', container], { timeout: 30_000 });
  return `${r.stdout}${r.stderr}`.trim().slice(0, 300);
}

/**
 * The hour's notices, read as the hub reads them and said as the watcher
 * says them, and the coordinator's push of each to a phone with a push key
 * and to one without.
 * @param {{ box: any, eli: any, adapter: any, frames: any[] }} ctx
 */
async function notices({ box, eli, adapter, frames }) {
  const real = Date.now();
  const at = (/** @type {number} */ ms) => mock.timers.setTime(real - 2 * 3_600_000 + ms);
  /** Refused for a site, then wait for the proxy's minute to print it, then read it as the hub does at `ms`. */
  const refuse = async (/** @type {string} */ site, /** @type {number} */ ms) => {
    const r = await eli.do({ op: 'ask', host: site });
    const printed = await waitFor(() => logOf(proxyContainerFor(ELI)).some((l) => l.t === 'tally' && l.host === site && l.r >= 1), 75_000);
    mock.timers.enable({ apis: ['Date'], now: real - 2 * 3_600_000 });
    at(ms);
    try {
      await adapter.egressSeen.ingest();
    } finally {
      mock.timers.reset();
    }
    const before = frames.length;
    await box.sidecar.watcher.tick();
    return { r, printed, events: frames.slice(before).filter((f) => f.kind === 'event' && f.event === 'session.egress-blocked') };
  };
  // The watcher's first look, which is not news.
  await box.sidecar.watcher.tick();
  const first = await refuse(SITE.blocked[0], 0);
  const within = await refuse(SITE.blocked[1], 30 * 60_000);
  const later = await refuse(SITE.blocked[2], 61 * 60_000);
  const e1 = first.events[0];
  const e3 = later.events[0];
  line(first.printed && within.printed && later.printed && first.events.length === 1 && e1?.name === eli.name && e1?.site === SITE.blocked[0] && within.events.length === 0 && later.events.length === 1 && e3?.site === SITE.blocked[2] && e3?.more === 1,
    '5a. a refused site is said once an hour a session at most',
    `at 0: ${first.events.length} event(s) ${e1 ? `${e1.name} ${e1.site}` : ''}; at 30 min, refused ${SITE.blocked[1]}: ${within.events.length} event(s); ` +
    `at 61 min, refused ${SITE.blocked[2]}: ${later.events.length} event(s) ${e3 ? `${e3.site}, more ${e3.more ?? 0}` : ''}; the proxy's minute printed each: ${[first, within, later].map((x) => x.printed).join('/')}`);

  // THE COORDINATOR: the box's own health and event, and Eli's two phones.
  const pushed = /** @type {any[]} */ ([]);
  const core = new CoordinatorCore({ logger: quiet, push: { send: async (/** @type {any} */ d, /** @type {any} */ m) => { pushed.push({ devices: d, message: m }); } } });
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pushKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  core.devices.set('eli-keyed', { token: 'eli-keyed', platform: 'ios', actor: `fleet:${ELI}`, pushKey });
  core.devices.set('eli-bare', { token: 'eli-bare', platform: 'android', actor: `fleet:${ELI}` });
  core.registry.connect(HOST, () => {});
  await core.onHostMessage(HOST, { v: PROTOCOL_VERSION, kind: 'health', hostId: HOST, health: await box.sidecar.health() });
  await core.onHostMessage(HOST, e1 ?? { kind: 'event', event: 'session.egress-blocked' });
  // Its health makes a push of its own (no Claude login here); the one asked about is the site's.
  const ours = pushed.find((p) => p.message?.data?.event === 'session.egress-blocked');
  const message = ours?.message;
  const keyed = message ? await envelopeFor({ pushKey }, message) : null;
  const bare = message ? await envelopeFor({}, message) : null;
  /** @type {any} */
  let opened = null;
  try {
    opened = keyed?.encrypted ? await openWith(pair.privateKey, pushKey, keyed.data.e) : null;
  } catch (e) {
    opened = { error: String(/** @type {Error} */ (e).message) };
  }
  const site = SITE.blocked[0];
  const sealedHasSite = JSON.stringify(opened ?? {}).includes(site);
  const clearOfKeyed = JSON.stringify({ ...keyed, data: { ...(keyed?.data ?? {}), e: undefined } }).includes(site);
  const bareHasSite = JSON.stringify(bare ?? {}).includes(site);
  const feed = JSON.stringify(core.recentEvents(null)).includes(site);
  line(Boolean(message) && keyed?.encrypted === true && sealedHasSite && !clearOfKeyed && bare?.encrypted === false && !bareHasSite && !feed,
    '5b. the push names the site only sealed to a phone with a key',
    message
      ? `to ${ours.devices.length} phone(s) of Eli's; with a key: ${keyed?.encrypted ? 'sealed' : 'IN THE CLEAR'}, the site ${sealedHasSite ? 'inside the seal' : 'NOT inside'}${clearOfKeyed ? ' AND OUTSIDE IT' : ''}; ` +
        `without: “${bare?.body}”, the site ${bareHasSite ? 'NAMED' : 'not named'}; the feed ${feed ? 'NAMES it' : 'does not name it'}`
      : `no push was made of the box's event ${JSON.stringify(e1 ?? null)}`);
}

// ── A session ──────────────────────────────────────────────────────────────

/**
 * One person's session: their network and proxy made as a launch makes them
 * (ensureEgress), a record the hub keeps as running, a container named as a
 * session's on the session line's own arguments, and a tmux pane of its name
 * that lives as long as the container does.
 * @param {string} email
 */
async function startSession(email) {
  const owner = `fleet:${email}`;
  const name = `allow-smoke-${email.split('@')[0].replace('allow-smoke-', '')}-${randomBytes(3).toString('hex')}`;
  const container = `agent-${name}`;
  /** @type {{ email: string, name: string, container: string, child: any }} */
  const s = { email, name, container, child: null };
  sessions.push(s);
  const way = await ensureEgress(cfg, owner, { hosts: () => [] });
  if (!way.ok || !way.network || !way.proxy) throw new Error(`could not make ${email}'s network and proxy: ${way.message ?? 'no route came back'}`);
  const caArgs = ca ? ['-v', `${path.resolve(ca)}:/run/allow-smoke-ca.crt:ro`, '-e', 'NODE_EXTRA_CA_CERTS=/run/allow-smoke-ca.crt'] : [];
  const args = ['run', '-i', '--rm', '--name', container, ...usernsArgs(cfg), ...sessionReachArgs(cfg, { network: way.network, proxy: way.proxy }), ...caArgs, '--entrypoint', 'node', image, '-e', SESSION_SCRIPT, way.proxy];
  const child = spawn(cfg.podmanBin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  s.child = child;
  /** @type {Map<string, (v: any) => void>} */
  const waiting = new Map();
  let ready = /** @type {(v: any) => void} */ (() => {});
  const up = new Promise((r) => { ready = r; });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  createInterface({ input: child.stdout }).on('line', (l) => {
    let m;
    try { m = JSON.parse(l); } catch { return; }
    if (m.ready) ready(true);
    else if (m.id && waiting.has(m.id)) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
  });
  child.on('exit', (code) => { stderr += `\nexited ${code}`; ready(false); });
  const started = await Promise.race([up, new Promise((r) => setTimeout(() => r(false), 10 * 60_000))]);
  if (!started) throw new Error(`${email}'s session did not start: ${stderr.trim().slice(0, 400)}`);
  const made = newSession({ name, cwd: cfg.workdir, command: `exec ${cfg.podmanBin} wait ${container}` });
  if (made.status !== 0) throw new Error(`no tmux pane for ${name}: ${made.stderr}`);
  registry.upsert(name, { status: 'running', createdBy: owner, cwd: cfg.workdir, detail: 'allow smoke' });
  let k = 0;
  const address = podman(cfg, ['container', 'inspect', '--format', `{{(index .NetworkSettings.Networks "${way.network}").IPAddress}}`, container], { timeout: 30_000 }).stdout.trim();
  return {
    email, name, address,
    /** @param {Record<string, unknown>} op */
    do: (op) => new Promise((resolve) => {
      const id = `op-${++k}`;
      const t = setTimeout(() => { waiting.delete(id); resolve({ error: `no answer to ${op.op} in 90 s` }); }, 90_000);
      waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
      child.stdin.write(`${JSON.stringify({ ...op, id })}\n`);
    }),
  };
}

/**
 * A container's log, its JSON lines parsed.
 * @param {string} container
 * @returns {any[]}
 */
function logOf(container) {
  const r = podman(cfg, ['logs', container], { timeout: 30_000 });
  return `${r.stdout}\n${r.stderr}`.split('\n').filter((l) => l.startsWith('{')).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

/** @param {() => boolean} ok @param {number} ms */
async function waitFor(ok, ms) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return ok();
}
