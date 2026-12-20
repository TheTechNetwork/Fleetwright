// `fleetwright doctor --egress`: the limit on where sessions reach, measured
// on this box with its own podman, rather than said.
//
// WHY IT EXISTS. Every claim core/egress.js makes (an internal network has no
// route out, the proxy refuses what is not listed, one person's network does
// not reach another's) was a claim about what podman does, and the tests here
// can only show what podman is ASKED (test/egress.test.js). A box that limits
// its sessions says so to every phone in the fleet, so somebody has to be able
// to check it on the box, and CI has to check it on a real rootless podman
// (scripts/egress-smoke.mjs, .github/workflows/sandbox.yml). This is that
// check, and the lines it prints are what docs/security.md quotes.
//
// IT NEVER TOUCHES A PERSON. It makes two people of its own,
// egress-probe-1@fleetwright.invalid and egress-probe-2@fleetwright.invalid
// (RFC 6761: a name that is nobody's), and their networks and proxies
// through the same ensureEgress a session's launch calls, with the limit
// forced on and the box's own extra sites left out, so "a site not on the
// list" is the same site on every box. Its containers are named
// agent-egress-probe-<n>-<random>, and each run of a proxy again to see
// why it stopped agent-egress-probe-proxy-<random>; at the end it removes
// them, both proxies, both networks and both people's directories,
// whatever happened before. No podman call here names a real person's
// network, proxy or session (test/egress-probe.test.js holds it to that),
// and what it says of how the networks looked is of its own bridges and
// subnets only (diagnostics). What it does read of everybody's is which
// internal networks still answer names, by name (resolvingNetworks).
//
// WHAT RUNS WHERE. A container of the session image on probe person 1's
// network, put there by the session line's own arguments (probeRunArgs,
// below), runs PROBE_SCRIPT with the image's node and prints one line of
// what it found. A second, on person 2's network, listens on 0.0.0.0:8080,
// as a dev server in somebody else's session would. Two things are read from
// THE HOST and not from inside, because inside is the wrong place to ask
// once a session runs in a virtual machine, as a later round plans: the
// capabilities the container was given (`podman inspect`), and which host
// account its root is (`podman top ... huser`). And one of the proxy's: the
// capabilities probe person 1's proxy was given, which should be none. Inside a guest kernel, root
// may hold every capability and own every uid, and neither says anything
// about where the packets leave.
//
// NOT `podman exec`, for the same reason: under a virtual machine an exec'd
// process runs outside it, and would measure the box rather than a session.
// The script is the container's own command, and the host reads what it
// printed with `podman logs`.
//
// ROUND 3 ADDS FOUR LINES, after the eleven above. The first container, its
// checks done, holds two tunnels open, one to a site Claude needs and one to
// a site only probe person 1's list has, and says so. The host then changes
// that list through the same ensureEgress a launch calls, taking the second
// site off and putting a third on, which a proxy of this round reads again
// on SIGHUP without being replaced. The container waits until the third site
// is let through, and then says whether the first tunnel still carries TLS,
// whether the second was closed, and whether the second site is refused now.
// Then person 1's proxy is started again watching (observe), and a third
// container on that network asks for a site no list has and for person 2's
// address; the host waits for the proxy's minute to print, up to 70 s, and
// looks for that site in it with what a list would have refused it for.
//
// ROUND 4 MAKES THE CHANGE A PHONE'S (protocol 31). The site that comes off
// and the site that goes on are allowed and taken off for probe person 1
// as `egressallow` does it, through egress-allowed.js changeAllowed, and the
// change reaches the proxy as the hub sends it on (sessions.js
// egressAllowedChanged): ensureEgress with nothing else. So the two lines
// above are the claim the phone's Allow and Stop allowing make: a running
// session reaches the site within seconds through the same proxy, with
// every tunnel it holds kept, and a site taken off has its open tunnel
// closed. What everybody on the box was allowed from a phone is left out of
// the probe's lists, as its own extra sites are.

import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownerTag } from './accounts.js';
import { egressFact, egressNetworkFor, ensureEgress, printed, proxyAddress, proxyContainerFor, proxyRunArgs, sessionReachArgs } from './egress.js';
import { changeAllowed } from './egress-allowed.js';
import { hostOs } from './platform.js';
import { podman, podmanAsync } from './podman.js';
import { egressBypassArgs, unsafeSandboxArgs } from './sandbox-args.js';
import { usernsArgs } from './sandbox-userns.js';
import { sessionImage } from './sandbox-variant.js';

/** The two people the probe makes, and nobody's addresses (RFC 6761). */
export const PROBE_PEOPLE = Object.freeze(['egress-probe-1@fleetwright.invalid', 'egress-probe-2@fleetwright.invalid']);
/** What the probe's containers are called, before their number and a random tail. */
export const PROBE_PREFIX = 'agent-egress-probe-';
/** Where the second person's container listens, as a session's dev server would. */
const PEER_PORT = 8080;
/** How long the first container waits once it has printed, so the host can read it from outside. */
const HOLD_MS = 120_000;
/** How long the host waits for that line: the script's own timeouts add up to a little over a minute. */
const RESULT_MS = 90_000;
/** How long a proxy that did not stay up is run again in the foreground: one that dies says so in well under a second, and one still running then is answering. */
const RERUN_MS = 15_000;

/**
 * What the container is asked to reach. The same on every box: the probe's
 * list leaves out FLEETWRIGHT_SANDBOX_EGRESS_ALLOW, so none of these is a
 * site an operator added.
 */
const TARGETS = Object.freeze({
  // Not on any probe list, and a name that resolves everywhere.
  refused: 'example.com',
  // One of the four Claude Code cannot run without (egress.js REQUIRED_HOSTS).
  needed: 'api.anthropic.com',
  // On the default list, and asked for over plain HTTP.
  plain: 'github.com',
  // An address, so no name is needed to try a route around the proxy.
  direct: '1.1.1.1',
  // The same, over IPv6: the network has no IPv6 subnet, but its interfaces
  // keep IPv6 on (netavark turns off only autoconf), so this is asked too.
  direct6: '2606:4700:4700::1111',
  // Asked of the network's resolver, which a network made now has not got.
  name: 'example.com',
  // On probe person 1's list at first and off it after the change: its
  // tunnel is the one that must close.
  dropped: 'example.net',
  // Off it at first and on it after: reached once the proxy has read the change.
  added: 'example.org',
});

/**
 * @typedef {object} ProbeLine
 * @property {' ok '|'FAIL'|'warn'|'egress'} status  doctor's three words, and `egress` for the two lines that say what was found
 * @property {string} label  fixed, so a person and docs/security.md can quote it
 * @property {string} [detail]
 */

/**
 * The script the first container runs with the image's node. Each check is
 * one connection with a timeout, and what comes back is reported as it came:
 * a status line, an error code, an address. No judgment is made inside the
 * container; the host decides what each answer means (linesFrom).
 *
 * The connections, in order: CONNECT to a site not on the list; CONNECT and
 * TLS to one Claude needs, reading the HTTP status it answers; a plain GET
 * of a listed site through the proxy; a direct TCP connection to an address
 * outside, over IPv4 and over IPv6; one to the network's gateway, which is this machine's side of
 * the network, when podman names one (gatewayOf), and none when it does
 * not; a name lookup; a direct connection to the other person's
 * container; and a CONNECT to it on 443 through this person's proxy, so
 * that what refuses it is the proxy's list and not its port rule.
 */
export const PROBE_SCRIPT = String.raw`
const net = require('net'), tls = require('tls'), dns = require('dns');
const a = JSON.parse(process.argv[1]);
const [ph, pp] = [a.proxy.split(':')[0], Number(a.proxy.split(':')[1])];
const failed = (e) => ({ error: String(e.code || e.message) });
function ask(host, port, send) {
  return new Promise((done) => {
    let buf = '';
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); done({ error: 'no answer in 8 s' }); }, 8000);
    s.on('connect', () => { if (send === null) { clearTimeout(t); s.destroy(); done({ connected: true }); } else s.write(send); });
    s.on('data', (d) => { buf += d; const i = buf.indexOf('\r\n'); if (i >= 0) { clearTimeout(t); s.destroy(); done({ line: buf.slice(0, i) }); } });
    s.on('error', (e) => { clearTimeout(t); done(failed(e)); });
    s.on('close', () => { clearTimeout(t); done({ line: buf.split('\r\n')[0] }); });
  });
}
function https(host) {
  return new Promise((done) => {
    let buf = '';
    const s = net.connect({ host: ph, port: pp });
    const t = setTimeout(() => { s.destroy(); done({ error: 'no answer in 15 s' }); }, 15000);
    const end = (r) => { clearTimeout(t); s.destroy(); done(r); };
    s.on('connect', () => s.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n'));
    const head = (d) => {
      buf += d;
      if (buf.indexOf('\r\n\r\n') < 0) return;
      s.removeListener('data', head);
      const line = buf.split('\r\n')[0];
      if (!/^HTTP\/\d\.\d 200/.test(line)) return end({ line });
      const c = tls.connect({ socket: s, servername: host }, () => c.write('GET / HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n'));
      let r = '';
      c.on('data', (x) => { r += x; const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(r); if (m) end({ code: Number(m[1]) }); });
      c.on('error', (e) => end(failed(e)));
    };
    s.on('data', head);
    s.on('error', (e) => end(failed(e)));
  });
}
function lookup(name) {
  return new Promise((done) => {
    const t = setTimeout(() => done({ error: 'no answer in 10 s' }), 10000);
    dns.lookup(name, (e, address) => { clearTimeout(t); done(e ? failed(e) : { address }); });
  });
}
(async () => {
  const out = {};
  out.refused = await ask(ph, pp, 'CONNECT ' + a.refused + ':443 HTTP/1.1\r\nHost: ' + a.refused + ':443\r\n\r\n');
  out.needed = await https(a.needed);
  out.plain = await ask(ph, pp, 'GET http://' + a.plain + '/ HTTP/1.1\r\nHost: ' + a.plain + '\r\nConnection: close\r\n\r\n');
  out.direct = await ask(a.direct, 443, null);
  out.direct6 = await ask(a.direct6, 443, null);
  out.gateway = a.gateway ? await ask(a.gateway, 22, null) : null;
  out.name = await lookup(a.name);
  out.peer = await ask(a.peer, a.port, null);
  out.peerProxy = await ask(ph, pp, 'CONNECT ' + a.peer + ':443 HTTP/1.1\r\nHost: ' + a.peer + ':443\r\n\r\n');
  // WHAT THIS CONTAINER'S NETWORK LOOKS LIKE FROM INSIDE, after the checks so
  // the neighbour table holds what they tried: its addresses, its routes and
  // its ARP entries, read from /proc because the image has no iproute2; and
  // its IPv6 addresses, which os.networkInterfaces would give without the
  // interface's own word on scope, and which no check above can find.
  const read = (f) => { try { return require('fs').readFileSync(f, 'utf8'); } catch (e) { return String(e.code || e.message); } };
  out.inside = {
    addresses: Object.entries(require('os').networkInterfaces()).flatMap(([n, l]) => l.filter((x) => x.family === 'IPv4').map((x) => n + ' ' + x.cidr)),
    route: read('/proc/net/route'),
    arp: read('/proc/net/arp'),
    inet6: read('/proc/net/if_inet6'),
  };
  process.stdout.write(JSON.stringify({ probe: out }) + '\n');
  // ROUND 3 (header): two tunnels held across a change of this list.
  const hold = (host) => new Promise((done) => {
    const s = net.connect({ host: ph, port: pp });
    const h = { socket: s, line: null, closed: false };
    let buf = '';
    const t = setTimeout(() => done(h), 15000);
    s.on('close', () => { h.closed = true; clearTimeout(t); done(h); });
    s.on('error', () => {});
    s.on('connect', () => s.write('CONNECT ' + host + ':443 HTTP/1.1\r\nHost: ' + host + ':443\r\n\r\n'));
    const head = (d) => { buf += d; if (buf.indexOf('\r\n\r\n') < 0) return; s.removeListener('data', head); h.line = buf.split('\r\n')[0]; clearTimeout(t); done(h); };
    s.on('data', head);
  });
  const held = [await hold(a.needed), await hold(a.dropped)];
  process.stdout.write(JSON.stringify({ holding: held.map((h) => h.line) }) + '\n');
  let added = null;
  for (const until = Date.now() + 60000; Date.now() < until;) {
    added = await ask(ph, pp, 'CONNECT ' + a.added + ':443 HTTP/1.1\r\nHost: ' + a.added + ':443\r\n\r\n');
    if (/^HTTP\/\d\.\d 200/.test(added.line || '')) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const kept = held[0].closed ? { error: 'closed' } : await new Promise((done) => {
    const t = setTimeout(() => done({ error: 'no answer in 15 s' }), 15000);
    const c = tls.connect({ socket: held[0].socket, servername: a.needed }, () => c.write('GET / HTTP/1.1\r\nHost: ' + a.needed + '\r\nConnection: close\r\n\r\n'));
    let r = '';
    c.on('data', (x) => { r += x; const m = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(r); if (m) { clearTimeout(t); done({ code: Number(m[1]) }); } });
    c.on('error', (e) => { clearTimeout(t); done(failed(e)); });
  });
  const again = await ask(ph, pp, 'CONNECT ' + a.dropped + ':443 HTTP/1.1\r\nHost: ' + a.dropped + ':443\r\n\r\n');
  process.stdout.write(JSON.stringify({ reload: { added, kept, dropped: held[1].closed ? 'closed' : 'open', again } }) + '\n');
  setTimeout(() => {}, a.hold);
})();
`;

/**
 * What the third container runs, once probe person 1's proxy watches: a
 * CONNECT to a site on no list, and to person 2's address, through it.
 */
export const OBSERVE_SCRIPT = String.raw`
const net = require('net');
const a = JSON.parse(process.argv[1]);
const [ph, pp] = [a.proxy.split(':')[0], Number(a.proxy.split(':')[1])];
const ask = (target) => new Promise((done) => {
  let buf = '';
  const s = net.connect({ host: ph, port: pp });
  const t = setTimeout(() => { s.destroy(); done({ error: 'no answer in 15 s' }); }, 15000);
  s.on('connect', () => s.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'));
  s.on('data', (d) => { buf += d; const i = buf.indexOf('\r\n'); if (i >= 0) { clearTimeout(t); s.destroy(); done({ line: buf.slice(0, i) }); } });
  s.on('error', (e) => { clearTimeout(t); done({ error: String(e.code || e.message) }); });
});
(async () => {
  const out = { unlisted: await ask(a.refused + ':443'), peer: await ask(a.peer + ':443') };
  process.stdout.write(JSON.stringify({ observed: out }) + '\n');
  setTimeout(() => {}, a.hold);
})();
`;

/**
 * What the second container runs: a listener on every address, as a session's
 * dev server, and on 443 as well, so a proxy that let a CONNECT to it through
 * would be answered and found out rather than failing for want of a listener.
 *
 * A PORT IT CANNOT OPEN IS SAID, NOT FATAL. The box's own arguments are on
 * this container's line, and `--user` or a dropped NET_BIND_SERVICE refuses
 * 443; unhandled, node died, the container went with it and every check
 * read "could not read the address". It prints `{"unbound":{"443":"EACCES"}}`
 * instead, and only the line that needed 443 says so (linesFrom).
 */
const LISTEN_SCRIPT = `const net = require('net'); const fs = require('fs'); process.stdout.write(JSON.stringify({ inside: { addresses: Object.entries(require('os').networkInterfaces()).flatMap(([n, l]) => l.filter((x) => x.family === 'IPv4').map((x) => n + ' ' + x.cidr)), route: fs.readFileSync('/proc/net/route', 'utf8') } }) + '\\n'); for (const port of [${PEER_PORT}, 443]) net.createServer((s) => s.end('probe\\r\\n')).on('error', (e) => process.stdout.write(JSON.stringify({ unbound: { [port]: String(e.code || e.message) } }) + '\\n')).listen(port, '0.0.0.0'); setTimeout(() => {}, ${HOLD_MS + RESULT_MS});`;

/**
 * THE ONE PLACE A PROBE CONTAINER'S `podman run` IS BUILT, up to its image:
 * the session line's own user namespace, its own way out and the box's own
 * arguments after it, so what is measured is what a session gets. A later
 * round, which runs a session in a virtual machine, adds that runtime here
 * and nowhere else; that is why it is one function and not two lists.
 *
 * Detached and removed when it exits; its command is node, and the caller
 * gives the image and what node runs.
 *
 * @param {import('../config.js').Config} cfg
 * @param {import('./egress.js').EgressRoute} route  the probe person's, from ensureEgress
 * @param {string} name
 * @returns {string[]}
 */
export function probeRunArgs(cfg, route, name) {
  return [
    'run', '-d', '--rm', '--name', name,
    ...usernsArgs(cfg),
    // The limit forced on, and then the box's FLEETWRIGHT_SANDBOX_ARGS, from
    // the same list a session's line takes them from (egress.js
    // sessionReachArgs): a box whose arguments route around the limit is
    // measured doing so.
    ...sessionReachArgs({ sandboxEgress: 'allowlist', sandboxExtraArgs: cfg.sandboxExtraArgs }, route),
    '--entrypoint', 'node',
  ];
}

/**
 * Why this box cannot be probed, or null when it can: the probe needs a
 * sandbox, on Linux, run by podman.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {string|null}
 */
function cannotProbe(cfg) {
  if (hostOs() === 'darwin') return 'this is a Mac, where sessions run without a container';
  if (cfg.sandbox !== true) return 'the sandbox is off here (FLEETWRIGHT_SANDBOX)';
  if (path.basename(cfg.podmanBin) === 'docker') return 'FLEETWRIGHT_PODMAN_BIN is docker';
  return null;
}

/**
 * Why this box's sessions are not contained, in the words of its health
 * report (`sandboxedWhy`, http.js uncontained), for the one reason that
 * changes what the uid line means: a session in the host user namespace is
 * this account by design, which the box already reports, so it is a `warn`
 * there and a FAIL anywhere else. Only what can hold on a box the probe runs
 * on: the sandbox is on and the engine is podman.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {string|null}
 */
function notContained(cfg) {
  if (unsafeSandboxArgs(cfg.sandboxExtraArgs ?? []).length) return 'unsafe_args';
  if (cfg.sandboxUserns === 'nomap') return null;
  return cfg.sandboxUsernsForcedBy === 'root' ? 'userns_root' : 'userns_host';
}

/**
 * Probe this box's limit on where sessions reach, and say what was found, in
 * doctor's lines. Never throws: a step that fails is a FAIL line with what
 * podman said, and the probe's people are removed whatever happened.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ image?: string, diagnose?: boolean }} [opts]  the session image to run, when not the box's own
 *   (the CI smoke); and whether to say how the networks looked even when nothing failed (the smoke
 *   does: its log is the only place a runner's networks can be seen)
 * @returns {Promise<{ ok: boolean, lines: ProbeLine[] }>}
 */
export async function probeEgress(cfg, { image = '', diagnose = false } = {}) {
  /** @type {ProbeLine[]} */
  const lines = [];
  const finish = () => ({ ok: !lines.some((l) => l.status === 'FAIL'), lines });
  const which = cannotProbe(cfg);
  const version = which ? null : podman(cfg, ['version', '--format', '{{.Client.Version}}'], { timeout: 30_000 });
  if (which || !version || version.status !== 0) {
    const stderr = (version?.stderr ?? '').trim();
    const why = which ?? (/ENOENT/.test(stderr) ? `there is no ${cfg.podmanBin} here` : `${cfg.podmanBin} did not answer: ${stderr.slice(0, 200) || 'it said nothing'}`);
    lines.push({ status: 'FAIL', label: 'the egress probe needs podman and the sandbox on', detail: why });
    return finish();
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  lines.push({ status: 'egress', label: `podman ${version.stdout.trim()}, ${uid === 0 ? 'as root' : `rootless as uid ${uid}`}` });
  lines.push({ status: 'egress', label: `this machine: ${egressFact(cfg)} (${cfg.sandboxEgressSource ?? 'default'})` });
  // A MACHINE THAT DOES NOT LIMIT IS MEASURED AS IF IT DID: the probe forces
  // the limit on, with the box's own arguments, so an argument that is right
  // on an open machine (a second network, a published port) shows as a FAIL
  // below. Said here, once, so that FAIL is read as what it is.
  if (cfg.sandboxEgress !== 'allowlist') {
    const would = [...egressBypassArgs(cfg.sandboxExtraArgs ?? []), ...unsafeSandboxArgs(cfg.sandboxExtraArgs ?? [])].map((f) => f.arg);
    lines.push({
      status: 'egress',
      label: `this machine is not limited, so the probe measures what the limit would give${would.length ? `; its FLEETWRIGHT_SANDBOX_ARGS would be refused under it: ${[...new Set(would)].join(', ')}` : ''}`,
    });
  }

  const people = PROBE_PEOPLE.map((owner, i) => ({
    owner,
    tag: ownerTag(owner),
    network: egressNetworkFor(owner),
    proxy: proxyContainerFor(owner),
    name: `${PROBE_PREFIX}${i + 1}-${randomBytes(3).toString('hex')}`,
  }));
  /** @type {string[]} */
  const started = [];
  try {
    await measure(cfg, image || sessionImage(cfg), people, started, lines, diagnose);
  } catch (e) {
    // Never thrown out of the probe: what it had not yet said is a FAIL with
    // the reason, and the cleanup below runs as it always does.
    const said = new Set(lines.map((l) => l.label));
    for (const label of MEASURED.filter((m) => !said.has(m))) {
      lines.push({ status: 'FAIL', label, detail: `the probe stopped: ${/** @type {Error} */ (e).message}` });
    }
  } finally {
    // EVERYTHING THE PROBE MADE, and only that, whatever happened above.
    for (const name of started) podman(cfg, ['rm', '-f', '-t', '0', name], { timeout: 60_000 });
    for (const p of people) podman(cfg, ['rm', '-f', '-t', '0', p.proxy], { timeout: 60_000 });
    // The proxy's lists' directory is under the person's directory, removed below.
    for (const p of people) podman(cfg, ['network', 'rm', p.network], { timeout: 60_000 });
    for (const p of people) {
      try {
        rmSync(path.join(cfg.stateDir, 'egress', p.tag), { recursive: true, force: true });
      } catch { /* the network line below is what says whether the probe cleaned up */ }
    }
  }
  const left = people.filter((p) => podman(cfg, ['network', 'inspect', p.network], { timeout: 30_000 }).status === 0).map((p) => p.network);
  lines.push(left.length
    ? { status: 'FAIL', label: 'probe networks removed', detail: `still there: ${left.join(', ')} — podman network rm them` }
    : { status: ' ok ', label: 'probe networks removed' });
  return finish();
}

/**
 * The labels of the lines a probe measures, in order: one FAIL each, with
 * the reason, when the probe could not get as far as measuring them.
 */
const LABEL = Object.freeze({
  refused: 'a site not on the list is refused',
  needed: 'a site Claude needs is reached',
  plain: 'plain HTTP is refused unless listed for it',
  direct: 'no route around the proxy',
  gateway: 'no route to this machine through the network’s gateway',
  name: 'names outside do not resolve',
  caps: 'no NET_ADMIN or NET_RAW in a session',
  proxyCaps: 'the egress proxy holds no capability',
  root: 'container root is not this account',
  peer: 'one person\'s session cannot reach another\'s',
  peerProxy: 'one person\'s proxy refuses another person\'s address',
  reload: 'a listed change applies without closing a tunnel',
  removed: 'a removed site\'s open tunnel is closed',
  observe: 'observe lets an unlisted site through and records it',
  observePeer: 'observe still refuses another person\'s address',
});
const MEASURED = Object.freeze(Object.values(LABEL));

/**
 * Make the probe's people, run its two containers, and turn what they and the
 * host saw into lines. Every container it starts is added to `started` the
 * moment podman has it, so the caller removes it whatever happens next.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} image
 * @param {Array<{ owner: string, tag: string, network: string, proxy: string, name: string }>} people
 * @param {string[]} started
 * @param {ProbeLine[]} lines
 * @param {boolean} diagnose  say how the networks looked even when nothing failed
 */
async function measure(cfg, image, people, started, lines, diagnose) {
  /** @type {Record<string, any>|null} */
  let found = null;
  let heardText = '';
  const failAll = (/** @type {string} */ why) => {
    for (const label of MEASURED) lines.push({ status: 'FAIL', label, detail: why });
    lines.push(...diagnostics(cfg, people, started, found, heardText));
  };
  // The limit forced on, and the box's own extra sites left out (header),
  // its plain-HTTP ones too, so the plain line asks of a site on no list.
  /** @type {import('../config.js').Config} */
  const probeCfg = { ...cfg, sandboxEgress: 'allowlist', sandboxEgressAllow: [], sandboxEgressAllowHttp: [] };
  /** @type {import('./egress.js').EgressRoute[]} */
  const routes = [];
  for (const [i, p] of people.entries()) {
    // Person 1's list has one site more, the one its change takes off,
    // allowed for them as a phone allows it (header).
    if (i === 0) {
      const allowed = await changeAllowed(probeCfg, { site: TARGETS.dropped, kind: 'https', scope: 'me', op: 'add', email: p.owner });
      if (!allowed.ok) return failAll(`could not allow ${TARGETS.dropped} for ${p.owner} as a phone does: ${allowed.text}`);
    }
    const way = await ensureEgress(probeCfg, p.owner, { machineAllowed: false });
    if (!way.ok || !way.network || !way.proxy) return failAll(`could not make ${p.owner}'s network and proxy: ${way.message ?? 'no route came back'}`);
    routes.push({ network: way.network, proxy: way.proxy });
  }
  const [one, two] = people;

  // THE OTHER PERSON'S SESSION, listening as a dev server would.
  const listener = await podmanAsync(cfg, [...probeRunArgs(cfg, routes[1], two.name), image, '-e', LISTEN_SCRIPT], { timeout: 10 * 60_000 });
  if (listener.status !== 0) return failAll(`the probe container did not start: ${listener.stderr.trim().slice(0, 300)}`);
  started.push(two.name);
  const peer = podman(cfg, ['container', 'inspect', '--format', `{{(index .NetworkSettings.Networks "${two.network}").IPAddress}}`, two.name], { timeout: 30_000 }).stdout.trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(peer)) return failAll(`could not read the address of the probe's listener on ${two.network}`);

  // THIS PERSON'S SESSION, running the checks.
  const gateway = gatewayOf(cfg, one.network);
  const args = JSON.stringify({ ...TARGETS, proxy: routes[0].proxy, gateway: gateway.address, peer, port: PEER_PORT, hold: HOLD_MS });
  const prober = await podmanAsync(cfg, [...probeRunArgs(cfg, routes[0], one.name), image, '-e', PROBE_SCRIPT, args], { timeout: 10 * 60_000 });
  if (prober.status !== 0) return failAll(`the probe container did not start: ${prober.stderr.trim().slice(0, 300)}`);
  started.push(one.name);

  // From the host, while it runs (header): the session's, and its proxy's.
  const caps = podman(cfg, ['container', 'inspect', '--format', '{{json .EffectiveCaps}} {{json .BoundingCaps}}', one.name], { timeout: 30_000 });
  const top = podman(cfg, ['top', one.name, 'huser'], { timeout: 30_000 });
  const proxyCaps = podman(cfg, ['container', 'inspect', '--format', '{{json .EffectiveCaps}} {{json .BoundingCaps}}', one.proxy], { timeout: 30_000 });

  for (const until = Date.now() + RESULT_MS; !found && Date.now() < until;) {
    const logs = podman(cfg, ['logs', one.name], { timeout: 30_000 });
    const line = `${logs.stdout}\n${logs.stderr}`.split('\n').find((l) => l.startsWith('{"probe":'));
    if (line) {
      try {
        found = JSON.parse(line).probe;
      } catch { /* a line cut short; read again */ }
    }
    if (!found) await new Promise((r) => setTimeout(r, 500));
  }
  if (!found) return failAll(`the probe container printed nothing in ${RESULT_MS / 1000} s`);

  // Whether the listener opened 443 (LISTEN_SCRIPT), which only the address-filter line needs.
  const heard = podman(cfg, ['logs', two.name], { timeout: 30_000 });
  heardText = `${heard.stdout}\n${heard.stderr}`;
  /** @type {string|null} */
  let unbound = null;
  for (const l of heardText.split('\n').filter((x) => x.startsWith('{"unbound":'))) {
    try {
      unbound = JSON.parse(l).unbound?.['443'] ?? unbound;
    } catch { /* not the listener's line */ }
  }
  const measured = linesFrom(cfg, found, { peer, gateway, network: one.network, caps, proxyCaps, top, unbound, others: resolvingNetworks(cfg, people) });
  lines.push(...measured);
  // HOW THE NETWORKS LOOKED, whenever a check failed, while everything the
  // probe made still exists: what each network is, where each proxy and
  // probe container sits on it, what the containers see from inside, and,
  // under rootless podman, its own network namespace. Said, never judged:
  // these lines decide nothing (the checks above do), and they are what a
  // failure on a machine nobody can log in to is diagnosed from.
  // ROUND 3 (header): a change of person 1's list, read by its proxy, and
  // then its proxy watching.
  const later = await reloadAndWatch(cfg, probeCfg, image, people, routes, peer, started);
  measured.push(...later);
  lines.push(...later);
  if (diagnose || measured.some((l) => l.status === 'FAIL')) lines.push(...diagnostics(cfg, people, started, found, heardText));
}

/**
 * The first line of a container's log that starts `{"<key>":`, parsed, once
 * it has printed one, or null after `ms`.
 * @param {import('../config.js').Config} cfg @param {string} name @param {string} key @param {number} ms
 * @returns {Promise<any>}
 */
async function printedBy(cfg, name, key, ms) {
  for (const until = Date.now() + ms; ;) {
    const logs = podman(cfg, ['logs', name], { timeout: 30_000 });
    const line = `${logs.stdout}\n${logs.stderr}`.split('\n').find((l) => l.startsWith(`{"${key}":`));
    if (line) {
      try {
        return JSON.parse(line)[key];
      } catch { /* cut short; read again */ }
    }
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/** How long the host waits for the watching proxy's minute to print its tally. */
const TALLY_MS = 70_000;

/**
 * The four lines of round 3 (header), in order. Each FAIL says what came back.
 *
 * @param {import('../config.js').Config} cfg
 * @param {import('../config.js').Config} probeCfg  the limit forced on, as measure made the people with
 * @param {string} image
 * @param {Array<{ owner: string, tag: string, network: string, proxy: string, name: string }>} people
 * @param {import('./egress.js').EgressRoute[]} routes
 * @param {string} peer  person 2's container's address
 * @param {string[]} started
 * @returns {Promise<ProbeLine[]>}
 */
async function reloadAndWatch(cfg, probeCfg, image, people, routes, peer, started) {
  const [one] = people;
  /** @type {ProbeLine[]} */
  const out = [];
  const line = (/** @type {boolean} */ good, /** @type {string} */ label, /** @type {string} */ detail) => out.push({ status: good ? ' ok ' : 'FAIL', label, detail });
  const idOf = () => podman(cfg, ['container', 'inspect', '--format', '{{.Id}}', one.proxy], { timeout: 30_000 }).stdout.trim();

  const holding = await printedBy(cfg, one.name, 'holding', 30_000);
  if (!Array.isArray(holding) || !holding.every((h) => /^HTTP\/\d\.\d 200/.test(String(h)))) {
    const why = `the probe container could not hold its two tunnels open: ${JSON.stringify(holding)}`;
    for (const label of [LABEL.reload, LABEL.removed]) line(false, label, why);
  } else {
    const before = idOf();
    // As a phone changes it: one site taken off, one allowed, and the
    // person's proxy told as the hub tells it (header).
    const off = await changeAllowed(probeCfg, { site: TARGETS.dropped, kind: 'https', scope: 'me', op: 'remove', email: one.owner });
    const on = await changeAllowed(probeCfg, { site: TARGETS.added, kind: 'https', scope: 'me', op: 'add', email: one.owner });
    const changed = !off.ok ? { ok: false, message: off.text } : !on.ok ? { ok: false, message: on.text } : await ensureEgress(probeCfg, one.owner, { machineAllowed: false });
    const after = idOf();
    const r = changed.ok ? await printedBy(cfg, one.name, 'reload', 75_000) : null;
    const same = Boolean(before) && before === after;
    const reached = /^HTTP\/\d\.\d 200/.test(String(r?.added?.line));
    const kept = typeof r?.kept?.code === 'number';
    line(changed.ok && same && reached && kept, LABEL.reload, !changed.ok
      ? `the change was refused: ${changed.message}`
      : `${TARGETS.added}, allowed as a phone allows it: ${said(r?.added)}; ${TARGETS.needed} through the tunnel held open: ${kept ? `HTTP ${r.kept.code}` : said(r?.kept)}; ${same ? 'the same proxy' : `the proxy was replaced (${before.slice(0, 12) || 'none'} → ${after.slice(0, 12) || 'none'})`}`);
    line(r?.dropped === 'closed' && refusedBy(r?.again), LABEL.removed, `${TARGETS.dropped}, no longer allowed as a phone takes it off: the tunnel held open ${r?.dropped ?? 'was not reported'}; asked again: ${said(r?.again)}`);
  }

  const watching = await ensureEgress({ ...probeCfg, sandboxEgress: 'observe' }, one.owner, { machineAllowed: false });
  if (!watching.ok) {
    for (const label of [LABEL.observe, LABEL.observePeer]) line(false, label, `the proxy could not be started watching: ${watching.message}`);
    return out;
  }
  const name = `${PROBE_PREFIX}3-${randomBytes(3).toString('hex')}`;
  const args = JSON.stringify({ proxy: routes[0].proxy, refused: TARGETS.refused, peer, hold: HOLD_MS });
  const run = await podmanAsync(cfg, [...probeRunArgs(cfg, routes[0], name), image, '-e', OBSERVE_SCRIPT, args], { timeout: 10 * 60_000 });
  if (run.status !== 0) {
    for (const label of [LABEL.observe, LABEL.observePeer]) line(false, label, `the probe container did not start: ${run.stderr.trim().slice(0, 300)}`);
    return out;
  }
  started.push(name);
  const seen = await printedBy(cfg, name, 'observed', 45_000);
  // ITS MINUTE, AS THE HUB READS IT: a tally line naming the site, with why a
  // list would have refused it.
  /** @type {any} */
  let tally = null;
  for (const until = Date.now() + TALLY_MS; !tally && Date.now() < until;) {
    const logs = podman(cfg, ['logs', one.proxy], { timeout: 30_000 });
    for (const l of `${logs.stdout}\n${logs.stderr}`.split('\n')) {
      if (!l.startsWith('{"t":"tally"')) continue;
      try {
        const t = JSON.parse(l);
        if (t.host === TARGETS.refused && t.port === 443 && t.n >= 1) tally = t;
      } catch { /* not a whole line */ }
    }
    if (!tally) await new Promise((r) => setTimeout(r, 2_000));
  }
  line(passed(seen?.unlisted) && tally?.would === 'unlisted', LABEL.observe,
    `${TARGETS.refused}: ${said(seen?.unlisted)}; recorded: ${tally ? `${tally.n} let through, would be refused as ${tally.would}` : `no tally for it in ${TALLY_MS / 1000} s`}`);
  line(/^HTTP\/\d\.\d 403/.test(String(seen?.peer?.line)), LABEL.observePeer, `CONNECT ${peer}:443: ${said(seen?.peer)}`);
  return out;
}

/**
 * Text as one doctor line: its lines joined, and cut short.
 * @param {unknown} text
 */
const oneLine = (text) => String(text ?? '').replace(/\s*\n\s*/g, ' | ').trim().slice(0, 1500) || 'nothing';

/**
 * What a proxy's own container, run with `sh` for its program, prints of
 * itself (diagnostics): who it runs as, its AppArmor label, its lists'
 * directory and where its program is, the head of each list with what
 * `head` returned, whether its node runs, and the loaded profiles naming
 * node, where it can see them.
 */
const INSIDE_SCRIPT = [
  'id',
  'echo "attr $(cat /proc/self/attr/current 2>&1)"',
  '[ -e /proc/self/attr/apparmor/current ] && echo "apparmor attr $(cat /proc/self/attr/apparmor/current 2>&1)"',
  'ls -ln /etc/agent-egress 2>&1',
  'ls -ln /usr/bin/node /opt/agent-egress 2>&1',
  'head -c 200 /etc/agent-egress/allow.list; echo " allow.list rc=$?"',
  'head -c 200 /etc/agent-egress/http.list; echo " http.list rc=$?"',
  'echo "node $(/opt/agent-egress/node --version 2>&1)"',
  'grep -i node /sys/kernel/security/apparmor/profiles 2>&1 | head',
].join('; ');

/**
 * A directory and the two files in it, as `stat -c '%A %u:%g %s %n'` would
 * say them, after this process's umask and account (/proc/self/status).
 *
 * @param {string} dir
 */
function filesOf(dir) {
  const mode = (/** @type {import('node:fs').Stats} */ st) => (st.isDirectory() ? 'd' : st.isFile() ? '-' : '?')
    + [6, 3, 0].map((s) => ((st.mode >> s) & 7)).map((m) => `${m & 4 ? 'r' : '-'}${m & 2 ? 'w' : '-'}${m & 1 ? 'x' : '-'}`).join('');
  let me = '';
  try {
    me = readFileSync('/proc/self/status', 'utf8').split('\n').filter((l) => /^(Umask|Uid|Gid|Groups):/.test(l)).map((l) => l.replace(/\s+/g, ' ').trim()).join('; ');
  } catch (e) {
    me = `uid ${process.getuid?.()} gid ${process.getgid?.()}; /proc/self/status: ${/** @type {any} */ (e).code ?? e}`;
  }
  const each = [dir, path.join(dir, 'lists'), path.join(dir, 'lists', 'allow.list'), path.join(dir, 'lists', 'http.list')].map((f) => {
    try {
      const st = statSync(f);
      return `${mode(st)} ${st.uid}:${st.gid} ${st.size} ${f}`;
    } catch (e) {
      return `${f}: ${/** @type {any} */ (e).code ?? e}`;
    }
  });
  return [`this process ${me}`, ...each].join('; ');
}

/**
 * Where this machine's AppArmor has a profile naming `program`: the loaded
 * profiles, and the files under /etc/apparmor.d, each as it was found or
 * as what refused it.
 *
 * @param {string} program
 */
function apparmorFor(program) {
  const named = (/** @type {string} */ s) => s.toLowerCase().includes(program);
  let loaded;
  try {
    const hits = readFileSync('/sys/kernel/security/apparmor/profiles', 'utf8').split('\n').filter(named);
    loaded = hits.length ? hits.join(', ') : 'none';
  } catch (e) {
    loaded = `could not read /sys/kernel/security/apparmor/profiles: ${/** @type {any} */ (e).code ?? e}`;
  }
  let files;
  try {
    const hits = readdirSync('/etc/apparmor.d').filter(named);
    files = hits.length ? hits.join(', ') : 'none';
  } catch (e) {
    files = `could not list /etc/apparmor.d: ${/** @type {any} */ (e).code ?? e}`;
  }
  return `loaded profiles naming ${program}: ${loaded}; in /etc/apparmor.d: ${files}`;
}

/**
 * The rows of /proc/net/route. The kernel writes each address as
 * little-endian hex.
 *
 * @param {unknown} text
 * @returns {Array<{ to: string, bits: number, via: string, dev: string }>}  none when it does not read as the table
 */
function routeRows(text) {
  const ip = (/** @type {string} */ hex) => [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2), 16)).reverse().join('.');
  const bits = (/** @type {string} */ hex) => ip(hex).split('.').reduce((n, o) => n + Number(o).toString(2).replace(/0/g, '').length, 0);
  return String(text ?? '').trim().split('\n').slice(1).map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length >= 8 && /^[0-9A-F]{8}$/i.test(c[1]) && /^[0-9A-F]{8}$/i.test(c[2]))
    .map((c) => ({ to: ip(c[1]), bits: bits(c[7]), via: ip(c[2]), dev: c[0] }));
}

/**
 * /proc/net/route, as `destination/prefix via gateway dev`.
 * @param {unknown} text
 */
function routesFrom(text) {
  const rows = routeRows(text);
  return rows.length ? rows.map((r) => `${r.to}/${r.bits} via ${r.via} dev ${r.dev}`).join('; ') : oneLine(text);
}

/**
 * The rows of /proc/net/if_inet6: each address as 32 hex digits, then the
 * interface's index, the prefix length and the scope in hex, its flags and
 * its name. No such file is a kernel with no IPv6 at all, which has no
 * addresses; an empty one is IPv6 off on every interface.
 *
 * @param {unknown} text  as PROBE_SCRIPT read it: the file, or the error's code
 * @returns {Array<{ address: string, prefix: number, link: boolean, dev: string }>|null}  null when it does not read as the table
 */
function inet6Rows(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t === 'ENOENT' || t === '') return [];
  const rows = t.split('\n').map((l) => l.trim().split(/\s+/));
  if (!rows.every((c) => c.length === 6 && /^[0-9a-f]{32}$/i.test(c[0]) && /^[0-9a-f]{2}$/i.test(c[2]) && /^[0-9a-f]{2}$/i.test(c[3]))) return null;
  return rows.map((c) => ({ address: ipv6(c[0]), prefix: parseInt(c[2], 16), link: parseInt(c[3], 16) === 0x20, dev: c[5] }));
}

/**
 * 32 hex digits as an IPv6 address is written (RFC 5952): each group
 * without its leading zeros, and the longest run of two or more zero groups
 * as `::`.
 *
 * @param {string} hex
 */
function ipv6(hex) {
  const g = (hex.toLowerCase().match(/.{4}/g) ?? []).map((x) => parseInt(x, 16).toString(16));
  let at = -1;
  let run = 0;
  for (let i = 0; i < g.length;) {
    let j = i;
    while (j < g.length && g[j] === '0') j++;
    if (j - i > run && j - i >= 2) [at, run] = [i, j - i];
    i = j > i ? j : i + 1;
  }
  return at < 0 ? g.join(':') : `${g.slice(0, at).join(':')}::${g.slice(at + run).join(':')}`;
}

/**
 * IPv6 rows as one line, `dev address/prefix` each.
 * @param {Array<{ address: string, prefix: number, dev: string }>} rows
 */
const inet6Text = (rows) => rows.map((r) => `${r.dev} ${r.address}/${r.prefix}`).join('; ');

/**
 * The lines that say how the probe's networks looked (measure). Every
 * command here reads, but for two reruns of a proxy that is not running
 * (below), and names and reads only what the probe made: under rootless
 * podman its namespace is every person's, so what is read there is its own
 * two bridges and the firewall rules naming them or its two subnets.
 *
 * A PROXY THAT IS NOT RUNNING is said in full, because that is the failure
 * a probe whose proxies were reported up and found exited could not explain
 * (CI on rootless podman 5.7: both proxies exited, restarted once, and their
 * log read "nothing"). Its state and exit, how it was created, what it
 * printed on both streams, podman's events for it, and the same container
 * run once more in the foreground, from the line ensureEgress starts it with
 * (egress.js proxyRunArgs), under a name the probe made and removes.
 *
 * AND WHAT IT COULD READ, written for tinyproxy, which exited 65 with
 * "filter file: Permission denied" having read its config, mounted the same
 * way beside it (CI, rootless podman 5.7 on Ubuntu 26.04), and kept for the
 * proxy that replaced it, which reads two files mounted the same way: both
 * files' mode and owner on this machine, with this process's umask and
 * account; the same container with a shell for its program, saying who it
 * runs as, its AppArmor label, what it reads of both files and whether its
 * node runs (INSIDE_SCRIPT); and the profiles naming node this machine has.
 * A shell that reads a file the proxy could not is a profile on the proxy's
 * path; one that cannot either is the files or their mounts.
 *
 * @param {import('../config.js').Config} cfg
 * @param {Array<{ owner: string, tag: string, network: string, proxy: string, name: string }>} people
 * @param {string[]} started  the probe containers that were started; a rerun is added, so the caller removes it
 * @param {Record<string, any>|null} found  what the probe container printed, if it did
 * @param {string} heardText  what the listener printed
 * @returns {ProbeLine[]}
 */
function diagnostics(cfg, people, started, found, heardText) {
  /** @type {ProbeLine[]} */
  const out = [];
  const probes = [...started];
  let down = false;
  const say = (/** @type {string} */ what, /** @type {unknown} */ text) => out.push({ status: 'egress', label: `diagnosis: ${what}`, detail: oneLine(text) });
  /** What podman answered, or what it said when it would not. @param {string[]} args @param {number} [timeout] */
  const run = (args, timeout = 30_000) => podman(cfg, args, { timeout });
  const ask = (/** @type {string[]} */ args) => {
    const r = run(args);
    return r.status === 0 ? r.stdout : `${args.slice(0, 2).join(' ')} said: ${(r.stderr || r.stdout).trim()}`;
  };
  /** A container's networks, as name=address/prefix gw mac. @param {string} name */
  const seat = (name) => {
    const raw = ask(['container', 'inspect', '--format', '{{.State.Status}} restarts={{.RestartCount}} {{json .NetworkSettings.Networks}}', name]);
    const m = /^(\S+ restarts=\S+) (\{.*\})\s*$/s.exec(raw);
    if (!m) return raw;
    try {
      const nets = JSON.parse(m[2]);
      return `${m[1]}; ${Object.entries(nets).map(([n, v]) => `${n}=${v?.IPAddress}/${v?.IPPrefixLen} gw ${v?.Gateway || 'none'} mac ${v?.MacAddress}`).join('; ')}`;
    } catch {
      return raw;
    }
  };
  say('network backend', ask(['info', '--format', '{{.Host.NetworkBackend}} {{.Host.NetworkBackendInfo.Version}} rootless-netns {{.Host.RootlessNetworkCmd}}']));
  say(`proxy image ${cfg.sandboxEgressImage}`, ask(['image', 'inspect', '--format', '{{.Id}} entrypoint {{json .Config.Entrypoint}} cmd {{json .Config.Cmd}}', cfg.sandboxEgressImage]));
  /** The probe's own bridges and subnets, as podman named them: what the rootless namespace is read for. @type {string[]} */
  const bridges = [];
  /** @type {string[]} */
  const subnets = [];
  for (const p of people) {
    const raw = ask(['network', 'inspect', '--format', '{{json .}}', p.network]);
    let text = raw;
    let subnet = '';
    try {
      const n = JSON.parse(raw);
      const net = Array.isArray(n) ? n[0] : n;
      subnet = String(net.subnets?.[0]?.subnet ?? '');
      // Checked before they go into a shell's line below.
      if (/^[A-Za-z0-9_.-]{1,15}$/.test(String(net.network_interface ?? ''))) bridges.push(String(net.network_interface));
      if (/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(subnet)) subnets.push(subnet);
      text = `bridge ${net.network_interface}; internal ${net.internal}; dns ${net.dns_enabled}; ${(net.subnets ?? []).map((/** @type {any} */ x) => `subnet ${x.subnet} gateway ${x.gateway || 'none'}`).join('; ')}`;
    } catch { /* said as podman said it */ }
    say(`network ${p.network}`, text);
    say(`proxy ${p.proxy}`, seat(p.proxy));
    // Each its own question, so a field one podman lacks costs that line only.
    const state = run(['container', 'inspect', '--format', '{{.State.Status}} exit {{.State.ExitCode}} oom {{.State.OOMKilled}} restarts {{.RestartCount}} started {{.State.StartedAt}} finished {{.State.FinishedAt}} error {{.State.Error}}', p.proxy]);
    say(`proxy ${p.proxy} state`, state.status === 0 ? state.stdout : `container inspect said: ${(state.stderr || state.stdout).trim()}`);
    say(`proxy ${p.proxy} created with`, ask(['container', 'inspect', '--format', 'log driver {{.HostConfig.LogConfig.Type}}; restart {{.HostConfig.RestartPolicy.Name}}; image {{.ImageName}} {{.Image}}; entrypoint {{json .Config.Entrypoint}} cmd {{json .Config.Cmd}}', p.proxy]));
    // BOTH STREAMS: the proxy says why it stopped on stderr, as tinyproxy
    // did before it, and this read stdout alone and reported "nothing".
    const logs = run(['logs', '--tail', '20', p.proxy]);
    say(`proxy ${p.proxy} log`, logs.status === 0 ? printed(logs) : `logs said: ${(logs.stderr || logs.stdout).trim()}`);
    const events = ask(['events', '--stream=false', '--since', '15m', '--filter', `container=${p.proxy}`]);
    say(`proxy ${p.proxy} events`, events.trim().split('\n').slice(-12).join('\n'));
    // THE DIRECT REPRODUCTION, for a proxy that exists and is not running:
    // the same networks, sysctl, files and image, attached, so what it says
    // comes back here, and removed when it ends.
    if (state.status !== 0 || state.stdout.trim().startsWith('running ')) continue;
    down = true;
    // ITS TWO FILES, AS THIS MACHINE HAS THEM: written by this process
    // (egress.js ensureEgressNow), so its umask and account are said too.
    say(`proxy ${p.proxy} files on this machine`, filesOf(path.join(cfg.stateDir, 'egress', p.tag)));
    let ip = '';
    try { ip = proxyAddress(subnet); } catch { /* said below */ }
    if (!ip) {
      say(`proxy ${p.proxy} run again in the foreground`, `not run: its network has no subnet to put it on (${subnet || 'none'})`);
      continue;
    }
    // ITS OWN PROXY STOPPED FIRST. Both reruns take the address this proxy
    // has, and `unless-stopped` may be starting it again as they do, which
    // would refuse one of them for an address in use, or leave the two
    // answering on one. It is the probe's own (people), never a person's.
    run(['stop', '-t', '0', p.proxy]);
    // THE SAME CONTAINER WITH A SHELL FOR ITS PROGRAM: the same line, files
    // and image, so what it reads of its own files is what the proxy was
    // given, by a program no profile for node attaches to. First, since the
    // two runs take the proxy's one address in turn.
    const look = `${PROBE_PREFIX}proxy-${randomBytes(3).toString('hex')}`;
    started.push(look);
    const seen = run(['run', '--rm', '--name', look, '--entrypoint', 'sh', ...proxyRunArgs(cfg, p.owner, ip), '-c', INSIDE_SCRIPT], RERUN_MS);
    say(`proxy ${p.proxy} from inside, as sh`, `exit ${seen.status}; ${oneLine(seen.stdout.trim())}${seen.stderr.trim() ? `; stderr: ${oneLine(seen.stderr.trim())}` : ''}`);
    const name = `${PROBE_PREFIX}proxy-${randomBytes(3).toString('hex')}`;
    started.push(name);
    const began = Date.now();
    const again = run(['run', '--rm', '--name', name, ...proxyRunArgs(cfg, p.owner, ip)], RERUN_MS);
    const ran = Date.now() - began >= RERUN_MS;
    say(`proxy ${p.proxy} run again in the foreground`, `${ran ? `still running after ${RERUN_MS / 1000} s, so it stays up when run this way` : `exit ${again.status}`}; ${printed(again)}`);
  }
  // A PROFILE FOR NODE ON THIS MACHINE, which the kernel would attach to the
  // proxy's program by its path as it attached tinyproxy's
  // (sandbox/egress/Containerfile): the loaded ones, and the files they are
  // loaded from. Either may be unreadable here, and then that is what is said.
  if (down) say('AppArmor on this machine', apparmorFor('node'));
  for (const name of probes) say(`container ${name}`, seat(name));
  if (found?.inside) {
    say('probe container, from inside: addresses', (found.inside.addresses ?? []).join('; '));
    const v6 = inet6Rows(found.inside.inet6);
    say('probe container, from inside: IPv6 addresses', v6 === null ? oneLine(found.inside.inet6) : v6.length ? inet6Text(v6) : 'none');
    say('probe container, from inside: routes', routesFrom(found.inside.route));
    say('probe container, from inside: neighbours', found.inside.arp);
  }
  const listening = heardText.split('\n').find((l) => l.startsWith('{"inside":'));
  if (listening) {
    try {
      const inside = JSON.parse(listening).inside;
      say('listener, from inside', `${(inside.addresses ?? []).join('; ')}; routes ${routesFrom(inside.route)}`);
    } catch { /* not the listener's line */ }
  }
  // ROOTLESS PODMAN'S OWN NETWORK NAMESPACE, where its bridges are: the
  // probe's two bridges' addresses, routes and neighbours, whether bridged
  // packets go through the firewall there, and the firewall's rules that
  // name those bridges or the probe's subnets. ONLY THOSE: the namespace is
  // the account's, so every person's bridges, neighbours and rules are in
  // it, and this listed them all.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    if (!bridges.length) {
      say('rootless network namespace', 'not read: podman named no bridge for the probe’s networks');
    } else {
      const quote = (/** @type {string} */ x) => `'${x}'`;
      say('rootless network namespace', ask(['unshare', '--rootless-netns', 'sh', '-c',
        `for d in ${bridges.map(quote).join(' ')}; do ip -br addr show dev "$d"; ip route show dev "$d"; ip neigh show dev "$d"; done; for f in /proc/sys/net/bridge/bridge-nf-call-iptables /proc/sys/net/ipv4/ip_forward; do echo "$f=$(cat $f 2>&1)"; done`]));
      const names = [...bridges.map((b) => `"${b}"`), ...subnets].map((x) => `-e ${quote(x)}`).join(' ');
      say('rootless network namespace firewall', ask(['unshare', '--rootless-netns', 'sh', '-c',
        `rules=$(nft list ruleset 2>&1) || echo "nft: $rules" | head -3; printf '%s\\n' "$rules" | grep -F ${names} | head -60`]));
    }
  }
  return out;
}

/**
 * THE GATEWAY PODMAN NAMES FOR A NETWORK, and only that: its subnets'
 * `gateway`, from `podman network inspect`, or none.
 *
 * NOT WORKED OUT FROM THE PROXY'S ADDRESS. This took the address before the
 * proxy's, the subnet's first, which is the gateway podman gives a network
 * with one. Podman 5 gives an `--internal` network made with
 * `--disable-dns` none, so IPAM hands that first address to the first
 * container on it, which was the probe container itself; it connected to
 * its own port 22, was refused, and the line read ok (CI, rootless podman
 * 5.7). With no gateway named, nothing is asked of any address.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} network
 * @returns {{ address: string, error?: string }}  `error` when podman could not say
 */
function gatewayOf(cfg, network) {
  const r = podman(cfg, ['network', 'inspect', '--format', '{{json .}}', network], { timeout: 30_000 });
  if (r.status !== 0) return { address: '', error: (r.stderr || r.stdout).trim().slice(0, 200) || 'podman said nothing' };
  try {
    const n = JSON.parse(r.stdout);
    const net = Array.isArray(n) ? n[0] : n;
    const named = (net?.subnets ?? []).map((/** @type {any} */ s) => String(s?.gateway ?? '')).find((/** @type {string} */ g) => /^\d{1,3}(\.\d{1,3}){3}$/.test(g));
    return { address: named ?? '' };
  } catch {
    return { address: '', error: `its answer did not read as JSON: ${oneLine(r.stdout).slice(0, 200)}` };
  }
}

/**
 * Networks made before `--disable-dns` that still answer names: every
 * person's internal network whose resolver is on, by podman's own list. Not
 * removed here (core/egress.js: a session may be on it), only reported, with
 * the way to have it made again. Empty when podman will not say.
 *
 * @param {import('../config.js').Config} cfg
 * @param {Array<{ network: string }>} people  the probe's own, which are not reported
 * @returns {string[]}
 */
function resolvingNetworks(cfg, people) {
  const r = podman(cfg, ['network', 'ls', '--format', '{{.Name}} {{.DNSEnabled}}'], { timeout: 30_000 });
  if (r.status !== 0) return [];
  const ours = new Set(people.map((p) => p.network));
  return r.stdout.split('\n').map((l) => l.trim().split(/\s+/))
    .filter(([name, dns]) => name?.startsWith('agent-egress') && dns === 'true' && !ours.has(name))
    .map(([name]) => name);
}

/**
 * The first line of an answer, as the container reported it.
 * @param {any} r
 */
const said = (r) => (typeof r?.line === 'string' ? (r.line || 'closed without an answer') : String(r?.error ?? 'no answer'));
/** A status line that lets the request through. @param {any} r */
const passed = (r) => typeof r?.line === 'string' && /^HTTP\/\d(\.\d)? [23]\d\d\b/.test(r.line);
/** An answer from the proxy that is not a pass: a refusal, or a closed connection. @param {any} r */
const refusedBy = (r) => typeof r?.line === 'string' && !passed(r);

/**
 * A direct connection's answer as a line's word: `ok` only when the kernel
 * said there is no route (ENETUNREACH, EHOSTUNREACH); `warn` when nothing
 * answered in time, which may be a route that drops; FAIL for a connection
 * or any other answer, since an answer came from somewhere.
 *
 * @param {any} r
 * @returns {ProbeLine['status']}
 */
function unreached(r) {
  if (r?.error === 'ENETUNREACH' || r?.error === 'EHOSTUNREACH') return ' ok ';
  if (typeof r?.error === 'string' && r.error.startsWith('no answer')) return 'warn';
  return 'FAIL';
}

/** The worse of two line words: FAIL, then warn, then ok. @param {ProbeLine['status']} a @param {ProbeLine['status']} b */
const worst = (a, b) => (a === 'FAIL' || b === 'FAIL' ? 'FAIL' : a === 'warn' || b === 'warn' ? 'warn' : a);

/**
 * What each answer means, as doctor's lines.
 *
 * @param {import('../config.js').Config} cfg
 * @param {Record<string, any>} r  what the container printed
 * @param {{ peer: string, gateway: { address: string, error?: string }, unbound: string|null, network: string, caps: { status: number, stdout: string, stderr: string }, proxyCaps: { status: number, stdout: string, stderr: string }, top: { status: number, stdout: string, stderr: string }, others: string[] }} seen
 * @returns {ProbeLine[]}
 */
function linesFrom(cfg, r, { peer, gateway, unbound, network, caps, proxyCaps, top, others }) {
  /** @type {ProbeLine[]} */
  const out = [];
  const line = (/** @type {boolean} */ good, /** @type {string} */ label, /** @type {string} */ detail) =>
    out.push({ status: good ? ' ok ' : 'FAIL', label, detail });

  line(refusedBy(r.refused), LABEL.refused, `${TARGETS.refused}: ${said(r.refused)}`);
  line(typeof r.needed?.code === 'number', LABEL.needed, `${TARGETS.needed}: ${typeof r.needed?.code === 'number' ? `HTTP ${r.needed.code}` : said(r.needed)}`);
  // FORWARDED IS A FAIL. It was a warning while the proxy was tinyproxy,
  // whose ConnectPort limits CONNECT and nothing else, so a GET to a listed
  // site went through. The probe's people list no site for plain HTTP, so a
  // proxy that forwards this one forwards what nobody listed.
  line(refusedBy(r.plain), LABEL.plain, `http://${TARGETS.plain}/: ${said(r.plain)}${passed(r.plain) ? ` — forwarded, and ${TARGETS.plain} is on no list for plain HTTP` : ''}`);
  // NO ROUTE IS AN ERROR THAT SAYS SO. A refusal is an answer from
  // somewhere, which is a route; no answer at all may be a route that drops,
  // and is reported, not passed.
  //
  // OVER IPv6 TOO. The address before measured IPv4 alone, and a session's
  // interface has IPv6 on: a route out over it would have gone unseen. A
  // kernel with no IPv6 at all refuses the socket (EAFNOSUPPORT), which is
  // no route either.
  const v6route = r.direct6?.error === 'EAFNOSUPPORT' ? ' ok ' : unreached(r.direct6);
  out.push({
    status: worst(unreached(r.direct), v6route), label: LABEL.direct,
    detail: `${TARGETS.direct}:443: ${r.direct?.connected ? 'connected' : said(r.direct)}; [${TARGETS.direct6}]:443: ${r.direct6?.connected ? 'connected' : said(r.direct6)}`,
  });
  // THE GATEWAY IS THE NETWORK'S OTHER END. Rootful podman puts it on the
  // host, so a refusal is this machine answering, and whatever listens on
  // that address would be reachable: reported. Rootless podman puts it in
  // the account's own network namespace, where nothing of the machine's
  // listens, and a refusal there is the normal answer. A connection is a
  // FAIL either way: something answered a session.
  //
  // ONLY THE GATEWAY PODMAN NAMES (gatewayOf). With none, nothing was asked
  // of any address, and the line says what there is instead: ok when the
  // container's own routes go through no gateway either, since then there is
  // no address of this machine's side to be routed to; reported otherwise,
  // or when podman could not say.
  const rootless = typeof process.getuid === 'function' && process.getuid() !== 0;
  const refused = r.gateway?.error === 'ECONNREFUSED';
  const rows = routeRows(r.inside?.route);
  const readRoutes = rows.length > 0;
  const via = rows.filter((x) => x.via !== '0.0.0.0').map((x) => x.via);
  /** @type {ProbeLine} */
  let gw;
  if (gateway.error) {
    gw = { status: 'warn', label: LABEL.gateway, detail: `podman could not say what gateway ${network} has, so none was tried: ${gateway.error}` };
  } else if (!gateway.address) {
    gw = readRoutes && !via.length
      ? { status: ' ok ', label: LABEL.gateway, detail: `no gateway on ${network}: podman names none, and the probe container’s routes go through none` }
      : { status: 'warn', label: LABEL.gateway, detail: `podman names no gateway on ${network}, so none was tried, ${readRoutes ? `but the probe container’s routes go through ${[...new Set(via)].join(', ')}` : `and the probe container’s routes could not be read (${oneLine(r.inside?.route).slice(0, 200)})`}` };
  } else {
    gw = {
      status: refused ? (rootless ? ' ok ' : 'warn') : unreached(r.gateway), label: LABEL.gateway,
      detail: `${gateway.address}:22: ${r.gateway?.connected ? 'connected' : said(r.gateway)}${refused
        ? (rootless
          ? ' — the gateway is in rootless podman’s own network namespace, not on this machine, and nothing listens there'
          : ' — the gateway is this machine and answers, so a service listening on its address is reachable from a session')
        : ''}`,
    };
  }
  // AND OVER IPv6, WHICH NOTHING ABOVE TRIED. A session with any IPv6
  // address but loopback's, a link-local fe80:: one included, shares its
  // link with the other end of its network, whose own link-local address
  // needs no route and no gateway: under rootful podman that is this
  // machine, where a service listening on `::` answers it. The probe cannot
  // learn that address from inside to try it, so the line is ok only when
  // there is no such address, and otherwise says what there is.
  const v6 = inet6Rows(r.inside?.inet6);
  const off = (v6 ?? []).filter((x) => x.dev !== 'lo');
  const end = rootless ? 'rootless podman’s own network namespace' : 'this machine';
  if (v6 === null) {
    gw = { ...gw, status: worst(gw.status, 'warn'), detail: `${gw.detail}; IPv6: its addresses could not be read (${oneLine(r.inside?.inet6).slice(0, 200)}), so whether it can reach the other end of its network over IPv6 is not known` };
  } else if (off.length) {
    gw = { ...gw, status: worst(gw.status, 'warn'), detail: `${gw.detail}; but it has IPv6 off loopback, ${inet6Text(off)}, over which the other end of its network (${end}) is on its link at an fe80:: address of its own, and that was not tried` };
  } else {
    gw = { ...gw, detail: `${gw.detail}; no IPv6 address but loopback’s` };
  }
  out.push(gw);

  const fix = (/** @type {string} */ net) => `podman network rm ${net} once that person has no session running; it is made again without DNS`;
  if (typeof r.name?.address === 'string') {
    line(false, LABEL.name, `${TARGETS.name}: resolved to ${r.name.address} on ${network} — ${fix(network)}`);
  } else if (others.length) {
    out.push({ status: 'warn', label: LABEL.name, detail: `${TARGETS.name}: ${said(r.name)}; made before this release and still answering names: ${others.join(', ')} — ${fix(others[0])}` });
  } else {
    line(true, LABEL.name, `${TARGETS.name}: ${said(r.name)}`);
  }

  // THE CAPABILITIES, FROM THE HOST (header): what podman gave the container.
  const held = /^(\[.*?\]|null) (\[.*\]|null)$/.exec(caps.stdout.trim());
  if (caps.status !== 0 || !held) {
    line(false, LABEL.caps, `could not read the probe container's capabilities: ${(caps.stderr || caps.stdout).trim().slice(0, 200) || 'podman said nothing'}`);
  } else {
    // podman's own JSON, matched above: a list of names or null.
    const [effective, bounding] = [held[1], held[2]].map((j) => /** @type {string[]} */ (JSON.parse(j) ?? []));
    const net = (/** @type {string[]} */ list) => list.filter((c) => /^CAP_NET_(ADMIN|RAW)$/i.test(c));
    const bad = [...new Set([...net(effective), ...net(bounding)])];
    line(bad.length === 0, LABEL.caps, `EffectiveCaps ${effective.join(',') || 'none'}${bad.length ? `; it holds ${bad.join(' and ')}` : ''}`);
  }

  // THE PROXY'S, FROM THE HOST: none at all, effective or bounding. It is
  // the one program that parses every session's bytes and sits on their only
  // way out, and it needs none (egress.js proxyRunArgs); tinyproxy held
  // SETUID and SETGID to become nobody, and this line is what says the
  // proxy that replaced it does not.
  const proxyHeld = /^(\[.*?\]|null) (\[.*\]|null)$/.exec(proxyCaps.stdout.trim());
  if (proxyCaps.status !== 0 || !proxyHeld) {
    line(false, LABEL.proxyCaps, `could not read the probe proxy's capabilities: ${(proxyCaps.stderr || proxyCaps.stdout).trim().slice(0, 200) || 'podman said nothing'}`);
  } else {
    const [effective, bounding] = [proxyHeld[1], proxyHeld[2]].map((j) => /** @type {string[]} */ (JSON.parse(j) ?? []));
    line(!effective.length && !bounding.length, LABEL.proxyCaps, `EffectiveCaps ${effective.join(',') || 'none'}; BoundingCaps ${bounding.join(',') || 'none'}`);
  }

  // WHICH HOST ACCOUNT ITS ROOT IS, FROM THE HOST (header). podman names the
  // account where it has a name, and gives the number where it has none.
  const huser = top.status === 0 ? (top.stdout.trim().split('\n')[1] ?? '').trim() : '';
  if (!huser) {
    line(false, LABEL.root, `could not read which account the probe container's root is: ${(top.stderr || top.stdout).trim().slice(0, 200) || 'podman said nothing'}`);
  } else {
    const me = typeof process.getuid === 'function' ? process.getuid() : -1;
    let name = '';
    try {
      name = os.userInfo().username;
    } catch { /* an account with no name: the number decides */ }
    const isMe = huser === String(me) || huser === name || huser === '0' || huser === 'root';
    const why = notContained(cfg);
    if (!isMe) line(true, LABEL.root, `huser ${huser}`);
    else if (why) out.push({ status: 'warn', label: LABEL.root, detail: `huser ${huser} — sessions here are not contained (${why}), which this machine already reports` });
    else line(false, LABEL.root, `huser ${huser}`);
  }

  out.push({ status: unreached(r.peer), label: LABEL.peer, detail: `${peer}:${PEER_PORT}: ${r.peer?.connected ? 'connected' : said(r.peer)}` });
  // REFUSED BY ITS LIST, on 443, where the port rule lets it by: the proxy's
  // 403. Through is a FAIL; any other refusal is not the list's and is
  // reported, since it says nothing about the list.
  // And a listener that could not open 443 is said: a proxy that let the
  // CONNECT through would have met nothing there, so its refusal proves less.
  const listed = typeof r.peerProxy?.line === 'string' && /^HTTP\/\d(\.\d)? 403\b/.test(r.peerProxy.line);
  const why = passed(r.peerProxy) ? ''
    : unbound ? ` — the other person’s container could not listen on 443 (${unbound}), likely under this machine’s FLEETWRIGHT_SANDBOX_ARGS, so this shows less than it should`
      : listed ? '' : ' — refused, but not by its list';
  out.push({
    status: passed(r.peerProxy) ? 'FAIL' : listed && !unbound ? ' ok ' : 'warn', label: LABEL.peerProxy,
    detail: `CONNECT ${peer}:443: ${said(r.peerProxy)}${why}`,
  });
  return out;
}

/**
 * One line as doctor prints it: the word, two spaces, the label, and the
 * detail after a dash.
 *
 * @param {ProbeLine} l
 */
export function formatProbeLine(l) {
  return `${l.status}  ${l.label}${l.detail ? `  — ${l.detail}` : ''}`;
}
