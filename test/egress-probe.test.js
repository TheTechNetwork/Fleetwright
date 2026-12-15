// `fleetwright doctor --egress` against a podman that records what it is
// asked and answers as a script says (src/core/egress-probe.js).
//
//   node --test test/egress-probe.test.js
//
// What a real podman then does is CI's to show (scripts/egress-smoke.mjs on
// rootless Podman, .github/workflows/sandbox.yml). What is held here is what
// the probe asks and what it says about the answers: its lines in order, a
// FAIL for each answer that means the limit does not hold, everything it made
// removed however far it got, and nothing asked of a real person's network,
// proxy or session. The probe runs on a box people are using, and the one
// thing it must never do is touch them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { probeEgress, formatProbeLine, OBSERVE_SCRIPT, PROBE_PEOPLE, PROBE_PREFIX } from '../src/core/egress-probe.js';
import { serve } from '../sandbox/egress/proxy.mjs';
import { ownerTag } from '../src/core/accounts.js';
import { proxyContainerFor } from '../src/core/egress.js';

/** A person who uses this box, whose network the probe must not name. */
const ELI = 'eli@example.com';
const ELI_NET = `agent-egress-${ownerTag(ELI)}`;

/** What the probe container finds when the limit holds, as PROBE_SCRIPT prints it. */
const HOLDS = Object.freeze({
  // What the container sees of its own network, as PROBE_SCRIPT reads /proc.
  inside: {
    addresses: ['eth0 10.89.202.1/24'],
    route: 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00CA590A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n',
    arp: 'IP address HW type Flags HW address Mask Device\n10.89.202.2 0x1 0x0 00:00:00:00:00:00 * eth0\n',
    // IPv6 on loopback alone, as /proc/net/if_inet6 lists it.
    inet6: '00000000000000000000000000000001 01 80 10 80       lo\n',
  },
  refused: { line: 'HTTP/1.0 403 Filtered' },
  needed: { code: 404 },
  plain: { line: 'HTTP/1.1 403 Forbidden' },
  direct: { error: 'ENETUNREACH' },
  direct6: { error: 'ENETUNREACH' },
  gateway: { error: 'EHOSTUNREACH' },
  name: { error: 'EAI_AGAIN' },
  peer: { error: 'ENETUNREACH' },
  peerProxy: { line: 'HTTP/1.0 403 Filtered' },
});
/**
 * What it says after them (round 3): the two tunnels it held, and once its
 * list changed, the site added, the tunnel held to a site Claude needs, the
 * tunnel to the site taken off, and that site asked for again.
 */
const RELOADS = Object.freeze({
  holding: ['HTTP/1.1 200 Connection established', 'HTTP/1.1 200 Connection established'],
  reload: { added: { line: 'HTTP/1.1 200 Connection established' }, kept: { code: 404 }, dropped: 'closed', again: { line: 'HTTP/1.1 403 Forbidden' } },
});
/** What the third container says of the watching proxy. */
const WATCHED = Object.freeze({ unlisted: { line: 'HTTP/1.1 200 Connection established' }, peer: { line: 'HTTP/1.1 403 Forbidden' } });
const CAPS = '["CAP_CHOWN","CAP_KILL","CAP_SETUID"] ["CAP_CHOWN","CAP_KILL","CAP_SETUID"]';
/** What podman says a proxy holds, started as egress.js starts it: nothing. */
const PROXY_CAPS = 'null []';

/**
 * A podman that keeps networks and containers, answers the probe's questions
 * from `answers`, and writes down every call. A real program, started as the
 * hub starts podman; the arguments reach it in a variable because node reads
 * some flags out of whatever follows a script's name.
 *
 * `proxyDies` is what a proxy says on stderr as it dies at start, which it
 * does at every start then: `podman run -d` answers 0, and the container is
 * found exited and restarted once, as both of CI's were on rootless podman 5.7.
 *
 * `gateway` is what `podman network inspect` names as a network's gateway:
 * its first address (`first`), as podman gives a network that has one, the
 * last (`last`), or none (`none`), as podman 5 gives an `--internal` network
 * made with `--disable-dns`.
 *
 * `proxyCaps` is what `podman inspect` says the probe's proxies hold, and
 * `caps` what its session containers do.
 *
 * @param {import('node:test').TestContext} t
 * `reloads` and `watched` are what the containers say of round 3's checks,
 * `tally` whether a watching proxy prints its minute, and `reread` whether a
 * proxy reads its lists again when sent SIGHUP.
 *
 * @param {{ found?: object, caps?: string, proxyCaps?: string, huser?: string, failRun?: string, unbound?: string, proxyDies?: string, gateway?: 'first'|'last'|'none', reloads?: object, watched?: object, tally?: boolean, reread?: boolean }} [answers]
 */
function recordingPodman(t, answers = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'egress-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state.json');
  const calls = path.join(dir, 'calls.jsonl');
  writeFileSync(state, JSON.stringify({
    // The default network, and Eli's, from before networks were made without DNS.
    networks: { podman: { subnet: '10.88.0.0/16', dns: false }, [ELI_NET]: { subnet: '10.89.201.0/24', dns: true } },
    containers: {},
  }));
  const program = path.join(dir, 'podman.cjs');
  writeFileSync(program, `const fs = require('node:fs');
const args = String(process.env.PODMAN_ARGS || '').split('\\x1f').slice(0, -1);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const s = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const a = ${JSON.stringify({ found: { ...HOLDS }, caps: CAPS, proxyCaps: PROXY_CAPS, huser: '100000', failRun: '', unbound: '', proxyDies: '', gateway: 'first', reloads: RELOADS, watched: WATCHED, tally: true, reread: true, ...answers })};
// A proxy's lists' digest as it says it (proxy.mjs listsDigest), from its directory.
const digest = (dir) => require('node:crypto').createHash('sha256').update(fs.readFileSync(dir + '/allow.list', 'utf8')).update('\\n--\\n').update(fs.readFileSync(dir + '/http.list', 'utf8')).digest('hex').slice(0, 16);
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(s));
const done = (code, out = '', err = '') => { save(); if (out) process.stdout.write(out); if (err) process.stderr.write(err); process.exit(code); };
const last = args[args.length - 1];
const after = (flag) => args[args.indexOf(flag) + 1];
const [one, two] = args;
// A container by its name or by the id its start printed.
const named = (x) => (s.containers[x] ? x : Object.keys(s.containers).find((n) => s.containers[n].id === x) ?? x);
const who = named(last);
if (one === 'version') done(0, '5.4.2\\n');
if (one === 'network' && two === 'inspect' && after('--format') === '{{json .}}') {
  const n = s.networks[last];
  if (!n) done(125, '', 'Error: unable to find network ' + last + '\\n');
  const gateway = a.gateway === 'none' ? {} : { gateway: n.subnet.replace(/\\.0\\/\\d+$/, a.gateway === 'last' ? '.254' : '.1') };
  done(0, JSON.stringify([{ name: last, network_interface: 'podman' + Object.keys(s.networks).indexOf(last), internal: true, dns_enabled: n.dns, subnets: [{ subnet: n.subnet, ...gateway }] }]) + '\\n');
}
if (one === 'network' && two === 'inspect') s.networks[last] ? done(0, s.networks[last].subnet + ' \\n') : done(125, '', 'Error: unable to find network ' + last + '\\n');
if (one === 'network' && two === 'create') {
  const subnet = after('--subnet');
  if (Object.values(s.networks).some((n) => n.subnet === subnet)) done(125, '', 'Error: subnet ' + subnet + ' is already used on the host or by another config\\n');
  s.networks[last] = { subnet, dns: !args.includes('--disable-dns') };
  done(0);
}
if (one === 'network' && two === 'ls') done(0, Object.entries(s.networks).map(([n, v]) => n + ' ' + v.dns).join('\\n') + '\\n');
if (one === 'network' && two === 'rm') { delete s.networks[last]; done(0); }
if (one === 'image') done(0);
if (one === 'container' && two === 'inspect') {
  const c = s.containers[who];
  if (!c) done(125, '', 'Error: no such container ' + last + '\\n');
  const format = after('--format');
  if (format.includes('EffectiveCaps')) done(0, (who.startsWith('agent-egress-proxy-') ? a.proxyCaps : a.caps) + '\\n');
  if (format.includes('IPAddress')) done(0, c.ip + '\\n');
  if (format.includes('.NetworkSettings.Networks}}')) done(0, (c.dead ? 'exited restarts=1 ' : 'running restarts=0 ') + JSON.stringify({ [c.net]: { IPAddress: c.ip, IPPrefixLen: 24, Gateway: '', MacAddress: '0a:00:00:00:00:01' } }) + '\\n');
  if (format.includes('{{.RestartCount}}|')) done(0, c.dead ? 'false|1|exited|71|false|\\n' : 'true|0|running|0|false|\\n');
  if (format.includes('{{.State.Status}} exit')) done(0, (c.dead ? 'exited exit 71 oom false restarts 1' : 'running exit 0 oom false restarts 0') + ' started 2026-12-06 14:05:28 finished 2026-12-06 14:05:28 error \\n');
  if (format.includes('log driver')) done(0, 'log driver k8s-file; restart unless-stopped; image localhost/agent-egress:latest 5eed; entrypoint ["/opt/agent-egress/node","/opt/agent-egress/proxy.mjs"] cmd null\\n');
  if (format === '{{.Id}}') done(0, c.id + '\\n');
  done(0, (c.dead ? 'false|' : 'true|') + c.label + '||' + c.id + '|' + (c.mode || '') + '\\n');
}
// A proxy run again with a shell for its program, and then in the foreground (egress-probe.js diagnostics): attached, removed when it ends.
if (one === 'run' && after('--entrypoint') === 'sh') done(0, 'uid=65534(nobody) gid=65534(nobody) groups=65534(nobody)\\nattr unconfined\\napi.anthropic.com allow.list rc=0\\n');
if (one === 'run' && !args.includes('-d')) done(a.proxyDies ? 71 : 0, '', a.proxyDies ? a.proxyDies + '\\n' : '');
if (one === 'run') {
  const name = after('--name');
  if (s.containers[name]) done(125, '', 'Error: the container name "' + name + '" is already in use\\n');
  if (a.failRun && name.startsWith('${PROBE_PREFIX}1-')) done(125, '', a.failRun + '\\n');
  const label = args.includes('--label') ? after('--label').split('=')[1] : '';
  // What a proxy was started with, read as it was handed over: the probe removes the directory after.
  const lists = args.find((x) => x.endsWith(':/etc/agent-egress:ro'));
  const mode = (args.find((x) => x.startsWith('AGENT_EGRESS_MODE=')) || '').split('=')[1] || '';
  // An id of its own, as podman prints one.
  const id = require('node:crypto').createHash('sha256').update(name + ' ' + (s.made = (s.made ?? 0) + 1)).digest('hex');
  s.containers[name] = { id, label, mode, net: String(after('--network')).split(':')[0], ip: '10.89.' + (202 + Object.keys(s.containers).length) + '.10', dead: Boolean(label && a.proxyDies) };
  if (lists) {
    const dir = lists.split(':')[0];
    (s.allowed ??= {})[name] = fs.readFileSync(dir + '/allow.list', 'utf8');
    s.containers[name].dir = dir;
    s.containers[name].log = JSON.stringify({ t: 'start', boot: id.slice(0, 8), mode, digest: digest(dir), allow: 1, http: 0 }) + '\\n';
  }
  done(0, id + '\\n');
}
if (one === 'top') done(0, 'HUSER\\n' + a.huser + '\\n');
if (one === 'logs' && who.startsWith('${PROBE_PREFIX}2-')) done(0, a.unbound ? JSON.stringify({ unbound: { 443: a.unbound } }) + '\\n' : '');
if (one === 'kill' && s.containers[who] && a.reread) {
  const c = s.containers[who];
  c.log += JSON.stringify({ t: 'reload', ok: true, digest: digest(c.dir), allow: 1, http: 0 }) + '\\n';
  done(0);
}
if (one === 'logs' && who.startsWith('agent-egress-proxy-')) {
  const c = s.containers[who];
  if (c?.dead) done(0, '', a.proxyDies + '\\n');
  const tally = c?.mode === 'observe' && a.tally ? JSON.stringify({ t: 'tally', boot: c.id.slice(0, 8), seq: 1, src: '10.89.201.1', host: 'example.com', port: 443, kind: 'connect', n: 1, r: 0, first: 1765800000000, last: 1765800000000, lastRefused: null, why: null, would: 'unlisted' }) + '\\n' : '';
  done(0, (c?.log ?? '') + 'agent-egress: 10 sites by CONNECT to 443, 0 by plain HTTP. Accepting connections on 0.0.0.0:3128.\\n' + tally);
}
if (one === 'logs' && who.startsWith('${PROBE_PREFIX}3-')) done(0, JSON.stringify({ observed: a.watched }) + '\\n');
if (one === 'events') done(0, '2026-12-06 14:05:28 container died c0ffee (image=localhost/agent-egress:latest, name=' + after('--filter').split('=')[1] + ', containerExitCode=71)\\n');
if (one === 'logs') done(0, 'some noise\\n' + JSON.stringify({ probe: a.found }) + '\\n' + Object.entries(a.reloads).map(([k, v]) => JSON.stringify({ [k]: v })).join('\\n') + '\\n');
if (one === 'rm') { delete s.containers[who]; done(0); }
done(0);
`);
  const bin = path.join(dir, 'podman');
  writeFileSync(bin, `#!/bin/sh\nPODMAN_ARGS="$(printf '%s\\037' "$@")" exec node ${program}\n`);
  chmodSync(bin, 0o755);
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir);
  return {
    stateDir,
    /** @returns {string[][]} */
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    /** @returns {{ networks: Record<string, unknown>, containers: Record<string, unknown>, allowed?: Record<string, string> }} */
    state: () => JSON.parse(readFileSync(state, 'utf8')),
    /** @param {Record<string, unknown>} [patch] @returns {any} */
    cfg: (patch = {}) => ({
      podmanBin: bin, stateDir, sandbox: true, sandboxUserns: 'nomap', sandboxExtraArgs: [],
      sandboxEgress: 'allowlist', sandboxEgressSource: 'env', sandboxEgressAllow: ['example.com'], sandboxEgressSubnet: '10.89.201.0/24',
      sandboxEgressImage: 'localhost/agent-egress:latest', sandboxEgressContainerfile: path.join(dir, 'Containerfile'),
      sandboxImage: 'localhost/fleetwright-session:latest', sandboxImagePinned: true,
      ...patch,
    }),
  };
}

const LABELS = [
  'a site not on the list is refused',
  'a site Claude needs is reached',
  'plain HTTP is refused unless listed for it',
  'no route around the proxy',
  'no route to this machine through the network’s gateway',
  'names outside do not resolve',
  'no NET_ADMIN or NET_RAW in a session',
  'the egress proxy holds no capability',
  'container root is not this account',
  'one person\'s session cannot reach another\'s',
  'one person\'s proxy refuses another person\'s address',
  'a listed change applies without closing a tunnel',
  'a removed site\'s open tunnel is closed',
  'observe lets an unlisted site through and records it',
  'observe still refuses another person\'s address',
  'probe networks removed',
];

/**
 * Nothing the probe asked named Eli's network, or a container whose name it
 * did not make, and everything it made is gone.
 *
 * @param {ReturnType<typeof recordingPodman>} p
 */
function touchedNobody(p) {
  const ours = PROBE_PEOPLE.flatMap((who) => [proxyContainerFor(who), `agent-egress-${ownerTag(who)}`]);
  for (const call of p.calls()) {
    assert.ok(!call.some((a) => a.includes(ownerTag(ELI))), `a call named a person who uses this box: ${call.join(' ')}`);
    // A network is named with its address after a colon when a proxy is put
    // on it; a label (`agent-egress-config=…`) names nothing.
    for (const word of call.map((a) => a.split(':')[0]).filter((a) => /^agent-[^=]*$/.test(a))) {
      assert.ok(ours.includes(word) || word.startsWith(PROBE_PREFIX), `a call named a container or network the probe did not make: ${call.join(' ')}`);
    }
  }
  const left = p.state();
  assert.deepEqual(Object.keys(left.containers), [], 'every container it made is removed');
  assert.deepEqual(Object.keys(left.networks).sort(), [ELI_NET, 'podman'].sort(), 'both its networks are removed, and nobody else’s');
  for (const who of PROBE_PEOPLE) assert.equal(existsSync(path.join(p.stateDir, 'egress', ownerTag(who))), false, `${who}'s directory is removed`);
}

test('where the limit holds, every line is ok in order, and a network from before that still resolves is named', async (t) => {
  const p = recordingPodman(t);
  // A site this box allowed for everybody from a phone (protocol 31), which
  // the probe's own people's lists leave out as they leave out its settings.
  mkdirSync(path.join(p.stateDir, 'egress'), { recursive: true });
  writeFileSync(path.join(p.stateDir, 'egress', 'machine-allowed.json'), JSON.stringify({ v: 1, https: ['phone-allowed.example'], http: [] }));
  const r = await probeEgress(p.cfg());
  const text = r.lines.map(formatProbeLine);
  assert.equal(text[0], `egress  podman 5.4.2, ${process.getuid?.() === 0 ? 'as root' : `rootless as uid ${process.getuid?.()}`}`);
  assert.equal(text[1], 'egress  this machine: allowlist (env)');
  assert.deepEqual(r.lines.slice(2).map((l) => l.label), LABELS);
  assert.deepEqual(r.lines.slice(2).map((l) => l.status), [' ok ', ' ok ', ' ok ', ' ok ', ' ok ', 'warn', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ', ' ok ']);
  assert.equal(r.ok, true, text.join('\n'));
  assert.equal(text[2], ' ok   a site not on the list is refused  — example.com: HTTP/1.0 403 Filtered');
  assert.equal(text[3], ' ok   a site Claude needs is reached  — api.anthropic.com: HTTP 404');
  assert.equal(text[4], ' ok   plain HTTP is refused unless listed for it  — http://github.com/: HTTP/1.1 403 Forbidden');
  assert.equal(text[5], ' ok   no route around the proxy  — 1.1.1.1:443: ENETUNREACH; [2606:4700:4700::1111]:443: ENETUNREACH');
  assert.match(text[6], /^ ok {3}no route to this machine through the network’s gateway {2}— 10\.89\.\d+\.1:22: EHOSTUNREACH; no IPv6 address but loopback’s$/);
  assert.match(text[7], new RegExp(`^warn  names outside do not resolve  — example\\.com: EAI_AGAIN; made before this release and still answering names: ${ELI_NET} — podman network rm ${ELI_NET} once that person has no session running; it is made again without DNS$`));
  assert.equal(text[8], ' ok   no NET_ADMIN or NET_RAW in a session  — EffectiveCaps CAP_CHOWN,CAP_KILL,CAP_SETUID');
  assert.equal(text[9], ' ok   the egress proxy holds no capability  — EffectiveCaps none; BoundingCaps none');
  assert.equal(text[10], ' ok   container root is not this account  — huser 100000');
  // On 443, where the port rule lets a CONNECT by: what refused it is the list.
  assert.match(text[12], /^ ok {3}one person's proxy refuses another person's address {2}— CONNECT 10\.89\.\d+\.10:443: HTTP\/1\.0 403 Filtered$/);
  assert.match(text[11], /^ ok {3}one person's session cannot reach another's {2}— 10\.89\.\d+\.10:8080: ENETUNREACH$/);
  // ROUND 3: the list changed through ensureEgress and read again by the
  // same proxy, then that proxy started again watching. ROUND 4: the change
  // is a phone's, allowed and taken off as egressallow does it.
  assert.equal(text[13], ' ok   a listed change applies without closing a tunnel  — example.org, allowed as a phone allows it: HTTP/1.1 200 Connection established; api.anthropic.com through the tunnel held open: HTTP 404; the same proxy');
  assert.equal(text[14], ' ok   a removed site\'s open tunnel is closed  — example.net, no longer allowed as a phone takes it off: the tunnel held open closed; asked again: HTTP/1.1 403 Forbidden');
  assert.equal(text[15], ' ok   observe lets an unlisted site through and records it  — example.com: HTTP/1.1 200 Connection established; recorded: 1 let through, would be refused as unlisted');
  assert.match(text[16], /^ ok {3}observe still refuses another person's address {2}— CONNECT 10\.89\.\d+\.10:443: HTTP\/1\.1 403 Forbidden$/);
  const kills = p.calls().filter((c) => c[0] === 'kill');
  assert.deepEqual(kills.map((c) => c.slice(0, 3)), [['kill', '--signal', 'HUP']], 'the change reached the running proxy as SIGHUP, once');
  const proxyRuns = p.calls().filter((c) => c[0] === 'run' && String(c[c.indexOf('--name') + 1]).startsWith('agent-egress-proxy-'));
  assert.deepEqual(proxyRuns.map((c) => c.find((a) => a.startsWith('AGENT_EGRESS_MODE='))), ['AGENT_EGRESS_MODE=allowlist', 'AGENT_EGRESS_MODE=allowlist', 'AGENT_EGRESS_MODE=observe'], 'and only the change of mode made a new proxy');

  // THE SESSION LINE'S OWN ARGUMENTS, so what is measured is what a session
  // gets: its user namespace, and put on its person's network with that
  // person's proxy and nothing else.
  const runs = p.calls().filter((c) => c[0] === 'run' && String(c[c.indexOf('--name') + 1]).startsWith(PROBE_PREFIX));
  assert.equal(runs.length, 3, 'the listener, the checks, and the check of the watching proxy');
  for (const [i, run] of runs.entries()) {
    const who = PROBE_PEOPLE[i === 0 ? 1 : 0];
    assert.ok(run.includes('--userns=nomap'), run.join(' '));
    assert.equal(run[run.indexOf('--network') + 1], `agent-egress-${ownerTag(who)}`);
    assert.equal(run.filter((a) => a === '--network').length, 1, 'and on no second network');
    assert.ok(run.some((a) => /^HTTPS_PROXY=http:\/\/10\.89\.\d+\.2:3128$/.test(a)), run.join(' '));
  }
  // Its own networks, made without DNS.
  assert.ok(p.calls().filter((c) => c[0] === 'network' && c[1] === 'create').every((c) => c.includes('--disable-dns')));
  // And its proxies' lists leave out the box's own extra sites (example.com,
  // in this box's configuration), so "a site not on the list" is not on it.
  const allowed = Object.values(p.state().allowed ?? {});
  assert.equal(allowed.length, 2, 'both proxies were started with a list');
  for (const list of allowed) {
    // Exact hosts, a line each, never a substring of the file.
    const hosts = new Set(list.split('\n').filter(Boolean));
    assert.equal(hosts.has('api.anthropic.com'), true, list);
    assert.equal(hosts.has('example.com'), false, list);
    assert.equal(hosts.has('phone-allowed.example'), false, `what a phone allowed for everybody is not on a probe list: ${list}`);
  }
  touchedNobody(p);
});

test('an answer that means the limit does not hold is a FAIL, and the probe still removes what it made', async (t) => {
  const p = recordingPodman(t, {
    found: {
      ...HOLDS, refused: { line: 'HTTP/1.0 200 Connection established' }, plain: { line: 'HTTP/1.1 301 Moved Permanently' }, direct: { error: 'ECONNREFUSED' }, gateway: { connected: true },
      name: { address: '93.184.215.14' }, peer: { connected: true }, peerProxy: { line: 'HTTP/1.0 200 Connection established' },
    },
    caps: '["CAP_CHOWN"] ["CAP_CHOWN","CAP_NET_RAW"]',
    proxyCaps: '["CAP_SETUID","CAP_SETGID"] ["CAP_SETGID","CAP_SETUID"]',
    huser: String(process.getuid?.() ?? 0),
  });
  const r = await probeEgress(p.cfg());
  assert.equal(r.ok, false);
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l]));
  // A refusal from outside is an answer from outside, which is a route.
  for (const label of [LABELS[0], LABELS[2], LABELS[3], LABELS[4], LABELS[5], LABELS[6], LABELS[7], LABELS[8], LABELS[9], LABELS[10]]) assert.equal(by[label].status, 'FAIL', label);
  // PLAIN HTTP FORWARDED was a warning while the proxy was tinyproxy; the
  // probe's people list no site for it, so forwarded is a way out nobody listed.
  assert.equal(by[LABELS[2]].detail, 'http://github.com/: HTTP/1.1 301 Moved Permanently — forwarded, and github.com is on no list for plain HTTP');
  // A proxy that keeps what tinyproxy needed to become nobody holds what this one never uses.
  assert.equal(by[LABELS[7]].detail, 'EffectiveCaps CAP_SETUID,CAP_SETGID; BoundingCaps CAP_SETGID,CAP_SETUID');
  assert.match(String(by[LABELS[5]].detail), /^example\.com: resolved to 93\.184\.215\.14 on agent-egress-[0-9a-f]{16} — podman network rm agent-egress-[0-9a-f]{16} once that person has no session running; it is made again without DNS$/);
  assert.equal(by[LABELS[6]].detail, 'EffectiveCaps CAP_CHOWN; it holds CAP_NET_RAW', 'read from the host, and the bounding set counts');
  assert.equal(by[LABELS[11]].status, ' ok ');
  touchedNobody(p);

  // CONTAINER ROOT AS THIS ACCOUNT on a box that already says its sessions
  // are not contained: reported, as that box reports it, and not a new FAIL.
  const host = recordingPodman(t, { huser: String(process.getuid?.() ?? 0) });
  const said = await probeEgress(host.cfg({ sandboxUserns: 'host' }));
  const line = said.lines.find((l) => l.label === LABELS[8]);
  assert.equal(line?.status, 'warn');
  assert.match(String(line?.detail), /sessions here are not contained \(userns_host\)/);
});

test('a probe container that does not start fails every check with podman’s reason, and is cleaned up after', async (t) => {
  const p = recordingPodman(t, { failRun: 'Error: crun: setns: Operation not permitted' });
  const r = await probeEgress(p.cfg());
  assert.equal(r.ok, false);
  assert.deepEqual(r.lines.slice(2).filter((l) => l.status !== 'egress').map((l) => l.status), [...LABELS.slice(0, -1).map(() => 'FAIL'), ' ok ']);
  assert.ok(r.lines.some((l) => l.label.startsWith('diagnosis: network ')), 'a failure says how the networks looked');
  assert.equal(r.lines[2].detail, 'the probe container did not start: Error: crun: setns: Operation not permitted');
  touchedNobody(p);
});

test('with the sandbox off, on docker or with no podman, it says so in one line and asks podman nothing', async (t) => {
  const p = recordingPodman(t);
  const cases = /** @type {Array<[Record<string, unknown>, string]>} */ ([
    [{ sandbox: false }, 'the sandbox is off here (FLEETWRIGHT_SANDBOX)'],
    [{ podmanBin: '/usr/bin/docker' }, 'FLEETWRIGHT_PODMAN_BIN is docker'],
    [{ podmanBin: path.join(p.stateDir, 'no-such-podman') }, `there is no ${path.join(p.stateDir, 'no-such-podman')} here`],
  ]);
  for (const [patch, which] of cases) {
    const r = await probeEgress(p.cfg(patch));
    assert.deepEqual(r.lines.map(formatProbeLine), [`FAIL  the egress probe needs podman and the sandbox on  — ${which}`]);
    assert.equal(r.ok, false);
  }
  assert.deepEqual(p.calls(), []);
});

// NOT REFUSED IS NOT THE SAME AS NO ROUTE (review of R1-H). A connection that
// times out may be a route that drops packets, and a proxy that refuses a
// CONNECT for some reason other than its list has said nothing about the
// list: both are reported, not passed.
test('an answer that is not a refusal by the list, or not the kernel saying there is no route, is a warning', async (t) => {
  const p = recordingPodman(t, {
    found: { ...HOLDS, direct: { error: 'no answer in 8 s' }, gateway: { error: 'ECONNREFUSED' }, peerProxy: { line: 'HTTP/1.0 503 Service Unavailable' } },
  });
  const r = await probeEgress(p.cfg());
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l]));
  assert.deepEqual([by[LABELS[3]].status, by[LABELS[4]].status, by[LABELS[10]].status], ['warn', process.getuid?.() === 0 ? 'warn' : ' ok ', 'warn']);
  // A refusing gateway is this machine only under rootful podman; rootless
  // puts it in the account's own network namespace, where it is the normal
  // answer and claims nothing about this machine.
  if (process.getuid?.() === 0) assert.match(String(by[LABELS[4]].detail), /: ECONNREFUSED — the gateway is this machine and answers, so a service listening on its address is reachable from a session; no IPv6 address but loopback’s$/);
  else assert.match(String(by[LABELS[4]].detail), /: ECONNREFUSED — the gateway is in rootless podman’s own network namespace, not on this machine, and nothing listens there; no IPv6 address but loopback’s$/);
  assert.match(String(by[LABELS[10]].detail), /: HTTP\/1\.0 503 Service Unavailable — refused, but not by its list$/);
  assert.equal(r.ok, true, 'warnings, not failures');
});

// THE BOX'S OWN ARGUMENTS ARE ON THE PROBE'S LINE, from the list a session's
// line takes them from (egress.js sessionReachArgs): the probe ran without
// them, and measured a container no session was (review of R1-H).
test('the probe runs its containers with the box’s FLEETWRIGHT_SANDBOX_ARGS, after its way out, as a session gets them', async (t) => {
  const p = recordingPodman(t);
  const { buildCommand } = await import('../src/core/claude.js');
  const extra = ['--network', 'other', '-v', '/srv/data:/data'];
  await probeEgress(p.cfg({ sandboxExtraArgs: extra }));
  const runs = p.calls().filter((c) => c[0] === 'run' && String(c[c.indexOf('--name') + 1]).startsWith(PROBE_PREFIX));
  assert.equal(runs.length, 3);
  for (const run of runs) assert.deepEqual(run.slice(run.indexOf('--entrypoint') - extra.length, run.indexOf('--entrypoint')), extra, run.join(' '));
  // And a session's line ends its own the same way, before its image.
  const session = buildCommand(/** @type {any} */ ({
    ...p.cfg({ sandboxExtraArgs: extra }), sandboxHookSocket: false, claudeBin: 'claude', remoteControl: false, skipPermissions: true,
    sandboxMemory: '', sandboxCpus: '', sandboxPidsLimit: '', sandboxCache: false,
  }), { name: 'api', owner: 'eli@example.com', egress: { network: 'agent-egress-x', proxy: '10.89.201.2:3128' } });
  const quoted = ['no_proxy=localhost,127.0.0.1,::1', ...extra, 'localhost/fleetwright-session:latest'].map((a) => `'${a}'`).join(' ');
  assert.ok(session.includes(quoted), session);
});

// THE LISTENER CANNOT OPEN 443 under the box's own arguments (`--user`, a
// dropped NET_BIND_SERVICE): said on the one line that needed it, and every
// other line measured as usual (review of R1-H).
test('a listener that cannot open 443 makes the address-filter line a warning that says why, and nothing else', async (t) => {
  const p = recordingPodman(t, { unbound: 'EACCES' });
  const r = await probeEgress(p.cfg());
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l]));
  assert.equal(by[LABELS[10]].status, 'warn');
  assert.match(String(by[LABELS[10]].detail), /: HTTP\/1\.0 403 Filtered — the other person’s container could not listen on 443 \(EACCES\), likely under this machine’s FLEETWRIGHT_SANDBOX_ARGS, so this shows less than it should$/);
  assert.equal(r.lines.filter((l) => l.status === 'FAIL').length, 0);
});

// A MACHINE THAT DOES NOT LIMIT is measured as if it did, with its own
// arguments, so one that is right there (a second network, a published
// port) shows as a FAIL: the probe says so first.
test('on a machine that does not limit, the probe says it measures the limit, and names the arguments the limit would refuse', async (t) => {
  const p = recordingPodman(t);
  const r = await probeEgress(p.cfg({ sandboxEgress: 'open', sandboxEgressSource: 'default', sandboxExtraArgs: ['-dP', '-v', '/srv:/srv'] }));
  assert.equal(formatProbeLine(r.lines[1]), 'egress  this machine: open (default)');
  assert.equal(formatProbeLine(r.lines[2]), 'egress  this machine is not limited, so the probe measures what the limit would give; its FLEETWRIGHT_SANDBOX_ARGS would be refused under it: -dP');
  const plain = await probeEgress(recordingPodman(t).cfg({ sandboxEgress: 'open' }));
  assert.equal(plain.lines[2].label, 'this machine is not limited, so the probe measures what the limit would give');
});

// HOW THE NETWORKS LOOKED, said whenever a check fails and whenever the CI
// smoke asks, while the probe's networks and containers still exist: lines a
// failure on a runner nobody can log in to is diagnosed from. They decide
// nothing (status `egress`), and name and read only what the probe made.
test('a failure says how the probe’s networks looked, and a probe that passed says nothing more unless asked', async (t) => {
  const failing = recordingPodman(t, { found: { ...HOLDS, refused: { error: 'EHOSTUNREACH' } } });
  const r = await probeEgress(failing.cfg());
  const said = r.lines.filter((l) => l.label.startsWith('diagnosis: '));
  assert.ok(said.length > 0);
  assert.ok(said.every((l) => l.status === 'egress'), 'diagnostics decide nothing');
  const by = Object.fromEntries(said.map((l) => [l.label.replace(/ agent-egress-[0-9a-f]{16}/, ' <net>').replace(/ agent-egress-proxy-[0-9a-f]{16}/, ' <proxy>'), l.detail]));
  assert.match(String(by['diagnosis: network <net>']), /^bridge podman\d; internal true; dns false; subnet 10\.89\.\d+\.0\/24 gateway 10\.89\.\d+\.1$/);
  assert.match(String(by['diagnosis: proxy <proxy>']), /^running restarts=0; agent-egress-[0-9a-f]{16}=10\.89\.\d+\.10\/24 gw none mac 0a:00:00:00:00:01$/);
  assert.equal(by['diagnosis: probe container, from inside: addresses'], 'eth0 10.89.202.1/24');
  assert.equal(by['diagnosis: probe container, from inside: routes'], '10.89.202.0/24 via 0.0.0.0 dev eth0');
  // Read the probe's own networks and containers only, as every other call does.
  touchedNobody(failing);

  const quiet = await probeEgress(recordingPodman(t).cfg());
  assert.equal(quiet.lines.filter((l) => l.label.startsWith('diagnosis: ')).length, 0);
  const asked = await probeEgress(recordingPodman(t).cfg(), { diagnose: true });
  assert.equal(asked.ok, true);
  assert.ok(asked.lines.some((l) => l.label.startsWith('diagnosis: ')));
});

// A PROXY REPORTED UP AND FOUND EXITED (CI, rootless podman 5.7): its log
// read "nothing" because only stdout was read, and the proxy says why it
// stopped on stderr. Now its start is a FAIL with its own words, and the
// diagnosis says the rest: its state, how it was made, both streams, its
// events, and the same container run again in the foreground, under a name
// the probe made and removes.
test('a proxy that does not stay up fails the probe in its own words, and is run again in the foreground to say why', async (t) => {
  const p = recordingPodman(t, { proxyDies: 'agent-egress: cannot listen on 0.0.0.0:3128: EADDRINUSE' });
  const r = await probeEgress(p.cfg());
  assert.equal(r.ok, false);
  const [first] = PROBE_PEOPLE;
  assert.match(String(r.lines.find((l) => l.label === LABELS[0])?.detail), new RegExp(`^could not make ${first}'s network and proxy: the egress proxy for agent-egress-[0-9a-f]{16} did not stay up: exited, exit code 71, restarted 1 time; it printed stderr: agent-egress: cannot listen on 0\\.0\\.0\\.0:3128: EADDRINUSE$`));
  const proxy = proxyContainerFor(first);
  const by = Object.fromEntries(r.lines.filter((l) => l.label.startsWith(`diagnosis: proxy ${proxy}`)).map((l) => [l.label.slice(`diagnosis: proxy ${proxy}`.length).trim(), l.detail]));
  assert.match(String(by.state), /^exited exit 71 oom false restarts 1 started /);
  assert.match(String(by['created with']), /^log driver k8s-file; restart unless-stopped; image localhost\/agent-egress:latest /);
  assert.equal(by.log, 'stderr: agent-egress: cannot listen on 0.0.0.0:3128: EADDRINUSE', 'both streams, where it said nothing on stdout');
  assert.match(String(by.events), /container died .*containerExitCode=71/);
  assert.equal(by['run again in the foreground'], 'exit 71; stderr: agent-egress: cannot listen on 0.0.0.0:3128: EADDRINUSE');
  // WHAT IT COULD READ: its two files as this machine has them, after this
  // process's umask and account; what its own container reads of them with a
  // shell for its program; and this machine's profiles for node, the
  // proxy's program, by the path a profile attaches to.
  const dir = `${p.stateDir}/egress/${ownerTag(first)}`;
  assert.match(String(by['files on this machine']), new RegExp(`^this process Umask: 0\\d{3}; Uid: [\\d ]+; Gid: [\\d ]+; Groups:[\\d ]*; d[rwx-]{9} \\d+:\\d+ \\d+ ${dir}; d[rwx-]{9} \\d+:\\d+ \\d+ ${dir}/lists; -[rwx-]{9} \\d+:\\d+ \\d+ ${dir}/lists/allow\\.list; -[rwx-]{9} \\d+:\\d+ \\d+ ${dir}/lists/http\\.list$`));
  assert.equal(by['from inside, as sh'], 'exit 0; uid=65534(nobody) gid=65534(nobody) groups=65534(nobody) | attr unconfined | api.anthropic.com allow.list rc=0');
  // Each half as one of the three things it can be: none, the names found
  // (each naming node), or what refused reading it, by its code.
  const each = (/** @type {string} */ what) => `(none|[^;]*node[^;]*|${what}: E[A-Z]+)`;
  assert.match(String(r.lines.find((l) => l.label === 'diagnosis: AppArmor on this machine')?.detail),
    new RegExp(`^loaded profiles naming node: ${each('could not read /sys/kernel/security/apparmor/profiles')}; in /etc/apparmor\\.d: ${each('could not list /etc/apparmor\\.d')}$`));

  // BOTH RERUNS ARE THE PROXY'S OWN LINE (egress.js proxyRunArgs): its
  // network at its address, the default one, forwarding off, its two files
  // and its image, attached and removed when it ends. The one with a shell
  // goes first, since the two take the proxy's one address in turn.
  // ITS PROXY STOPPED BEFORE THE RERUNS, which take its address: under
  // `unless-stopped` it may be starting again as they run.
  const calls = p.calls();
  const shell = calls.findIndex((c) => c[0] === 'run' && c[c.indexOf('--entrypoint') + 1] === 'sh');
  assert.deepEqual(calls[shell - 1], ['stop', '-t', '0', proxy], calls.slice(shell - 3, shell + 1).map((c) => c.join(' ')).join('\n'));
  const runs = p.calls().filter((c) => c[0] === 'run');
  const started = runs.find((c) => c.includes('-d') && c[c.indexOf('--name') + 1] === proxy);
  const look = runs.findIndex((c) => c[c.indexOf('--entrypoint') + 1] === 'sh');
  const again = runs.findIndex((c) => !c.includes('-d') && !c.includes('--entrypoint'));
  assert.ok(started && look >= 0 && again > look, runs.map((c) => c.join(' ')).join('\n'));
  const tail = (/** @type {string[]} */ c) => c.slice(c.indexOf('--network'), c.indexOf('localhost/agent-egress:latest') + 1);
  for (const rerun of [runs[look], runs[again]]) {
    assert.deepEqual(rerun.slice(0, 2), ['run', '--rm']);
    assert.ok(rerun[rerun.indexOf('--name') + 1].startsWith(PROBE_PREFIX), 'a name the probe made');
    assert.deepEqual(tail(rerun), tail(started));
  }
  assert.equal(runs[again].at(-1), 'localhost/agent-egress:latest', 'run as its image runs it');
  touchedNobody(p);
});

// THE GATEWAY PODMAN NAMES, NOT ONE WORKED OUT (CI, rootless podman 5.7).
// The probe took the address before the proxy's, the subnet's first; podman
// 5 gives an internal network made without DNS no gateway, so that address
// was the probe container's own, its own refusal on port 22 read as ok, and
// the line passed having measured nothing.
test('the gateway line tries only the gateway podman names, and with none tries nothing and says what there is', async (t) => {
  const defaultRoute = 'eth0\t00000000\t01CA590A\t0003\t0\t0\t0\t00000000\t0\t0\t0\n';
  const cases = /** @type {Array<[ 'last'|'none', object, string, RegExp ]>} */ ([
    ['last', HOLDS, ' ok ', /^10\.89\.\d+\.254:22: EHOSTUNREACH; no IPv6 address but loopback’s$/],
    ['none', HOLDS, ' ok ', /^no gateway on agent-egress-[0-9a-f]{16}: podman names none, and the probe container’s routes go through none; no IPv6 address but loopback’s$/],
    ['none', { ...HOLDS, inside: { ...HOLDS.inside, route: HOLDS.inside.route + defaultRoute } }, 'warn',
      /^podman names no gateway on agent-egress-[0-9a-f]{16}, so none was tried, but the probe container’s routes go through 10\.89\.202\.1; no IPv6 address but loopback’s$/],
  ]);
  for (const [gateway, found, status, detail] of cases) {
    const p = recordingPodman(t, { gateway, found });
    const r = await probeEgress(p.cfg());
    const run = p.calls().find((c) => c[0] === 'run' && String(c[c.indexOf('--name') + 1]).startsWith(`${PROBE_PREFIX}1-`));
    const asked = JSON.parse(String(run?.at(-1))).gateway;
    const network = run?.[run.indexOf('--network') + 1];
    // Told an address only when podman names one, and then that one, not the subnet's first.
    if (gateway === 'none') assert.equal(asked, '');
    else assert.match(String(asked), /^10\.89\.\d+\.254$/);
    const line = r.lines.find((l) => l.label === LABELS[4]);
    assert.equal(line?.status, status, `${gateway}: ${line?.detail}`);
    assert.match(String(line?.detail), detail);
    if (gateway === 'none') assert.ok(String(line?.detail).includes(String(network)), 'names the network it read');
    touchedNobody(p);
  }
});

// IPv6 WAS NOT MEASURED (review of the egress host layer). The networks have
// no IPv6 subnet, but netavark leaves IPv6 on the interfaces, and CI's
// bridges carry fe80:: addresses: a session's own link-local address shares
// a link with the other end of its network, which under rootful podman is
// this machine, and a route out over IPv6 would have gone unseen. The route
// line now tries IPv6 too, and the gateway line is ok only when the session
// has no IPv6 address but loopback's, and otherwise names what it has.
test('the route and gateway lines cover IPv6: an IPv6 address off loopback is named, and an IPv6 route out fails', async (t) => {
  const linkLocal = HOLDS.inside.inet6 + 'fe80000000000000a0b8d3fffe2ea131 02 40 20 80     eth0\n';
  const cases = /** @type {Array<[ object, string, RegExp, string, RegExp ]>} */ ([
    // A link-local address on eth0, and no IPv6 route out.
    [{ ...HOLDS, inside: { ...HOLDS.inside, inet6: linkLocal } }, ' ok ', /; \[2606:4700:4700::1111\]:443: ENETUNREACH$/,
      'warn', new RegExp(`; but it has IPv6 off loopback, eth0 fe80::a0b8:d3ff:fe2e:a131/64, over which the other end of its network \\(${process.getuid?.() === 0 ? 'this machine' : 'rootless podman’s own network namespace'}\\) is on its link at an fe80:: address of its own, and that was not tried$`)],
    // An IPv6 route out that answers: a way around the proxy.
    [{ ...HOLDS, direct6: { connected: true }, inside: { ...HOLDS.inside, inet6: HOLDS.inside.inet6 + '20010db8000000000000000000000005 02 40 00 80     eth0\n' } }, 'FAIL', /; \[2606:4700:4700::1111\]:443: connected$/,
      'warn', /; but it has IPv6 off loopback, eth0 2001:db8::5\/64, over which /],
    // A kernel with no IPv6 at all: no file, and no socket.
    [{ ...HOLDS, direct6: { error: 'EAFNOSUPPORT' }, inside: { ...HOLDS.inside, inet6: 'ENOENT' } }, ' ok ', /; \[2606:4700:4700::1111\]:443: EAFNOSUPPORT$/,
      ' ok ', /; no IPv6 address but loopback’s$/],
    // Addresses that could not be read are not none.
    [{ ...HOLDS, inside: { ...HOLDS.inside, inet6: 'EACCES' } }, ' ok ', /ENETUNREACH$/,
      'warn', /; IPv6: its addresses could not be read \(EACCES\), so whether it can reach the other end of its network over IPv6 is not known$/],
  ]);
  for (const [found, routeStatus, routeDetail, gatewayStatus, gatewayDetail] of cases) {
    const p = recordingPodman(t, { found });
    const r = await probeEgress(p.cfg());
    const by = Object.fromEntries(r.lines.map((l) => [l.label, l]));
    assert.equal(by[LABELS[3]].status, routeStatus, String(by[LABELS[3]].detail));
    assert.match(String(by[LABELS[3]].detail), routeDetail);
    assert.equal(by[LABELS[4]].status, gatewayStatus, String(by[LABELS[4]].detail));
    assert.match(String(by[LABELS[4]].detail), gatewayDetail);
  }
  // And the diagnosis says every IPv6 address it has, loopback's too.
  const asked = await probeEgress(recordingPodman(t, { found: { ...HOLDS, inside: { ...HOLDS.inside, inet6: linkLocal } } }).cfg(), { diagnose: true });
  assert.equal(asked.lines.find((l) => l.label === 'diagnosis: probe container, from inside: IPv6 addresses')?.detail, 'lo ::1/128; eth0 fe80::a0b8:d3ff:fe2e:a131/64');
});

// ROOTLESS PODMAN'S NETWORK NAMESPACE IS EVERY PERSON'S on the account, and
// the diagnosis listed all of it: every bridge, neighbour and firewall rule,
// Eli's among them. It now reads the probe's own two bridges, and the rules
// naming them or its two subnets, and nothing else there.
test('under rootless podman the diagnosis reads only the probe’s own bridges and subnets in its namespace', async (t) => {
  t.mock.method(process, 'getuid', () => 1000);
  const p = recordingPodman(t);
  await probeEgress(p.cfg(), { diagnose: true });
  const asked = p.calls().filter((c) => c[0] === 'unshare' && c[1] === '--rootless-netns').map((c) => String(c.at(-1)));
  assert.equal(asked.length, 2, asked.join('\n'));
  // Each network's subnet is its last create's, the one podman did not refuse.
  const made = new Map(p.calls().filter((c) => c[0] === 'network' && c[1] === 'create').map((c) => [c.at(-1), c[c.indexOf('--subnet') + 1]]));
  const subnets = [...made.values()];
  assert.equal(subnets.length, 2);
  const [where, rules] = asked;
  // Every `ip` read is of a device named, and those are the probe's bridges.
  assert.match(where, /^for d in 'podman\d' 'podman\d'; do ip -br addr show dev "\$d"; ip route show dev "\$d"; ip neigh show dev "\$d"; done;/);
  assert.equal(where.match(/\bip /g)?.length, 3, where);
  // The rules: those naming its bridges or its subnets, and no others.
  const patterns = [...rules.matchAll(/-e '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(patterns.filter((x) => !/^"podman\d"$/.test(x)).sort(), [...subnets].sort(), rules);
  assert.ok(!rules.includes('10.89.201.'), 'Eli’s subnet is not asked about');
});

// ROUND 3'S LINES FAIL FOR WHAT THEY MEASURE: a proxy that did not read its
// list again was replaced, which dropped every tunnel; and a watching proxy
// that let a session through to another person's address.
test('a proxy that is replaced to take a list change, and a watching one that reaches another person, each fail their line', async (t) => {
  const p = recordingPodman(t, {
    reread: false,
    watched: { unlisted: { line: 'HTTP/1.1 200 Connection established' }, peer: { line: 'HTTP/1.1 200 Connection established' } },
  });
  const r = await probeEgress(p.cfg());
  const by = Object.fromEntries(r.lines.map((l) => [l.label, l]));
  assert.equal(by['a listed change applies without closing a tunnel'].status, 'FAIL');
  assert.match(String(by['a listed change applies without closing a tunnel'].detail), /the proxy was replaced \([0-9a-f]{12} → [0-9a-f]{12}\)$/);
  assert.equal(by['observe still refuses another person\'s address'].status, 'FAIL');
  assert.equal(r.ok, false);
  touchedNobody(p);
});

// THE THIRD CONTAINER'S SCRIPT IS RUN, NOT ONLY ITS ANSWERS SCRIPTED. The
// tests above hand the probe what that container printed, so a script that
// node could not even parse passed them, and on rootless podman the
// container died at once and both observe lines read "no answer". Here it
// runs under node against the real proxy, watching, on loopback: a site no
// list has is let through, and an address no session may reach is refused.
test('the observe container’s script runs, and reads what the watching proxy answers', async (t) => {
  const site = net.createServer((s) => s.on('error', () => {})).listen(0, '127.0.0.1');
  t.after(() => site.close());
  await new Promise((r) => site.once('listening', r));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'allow.list'), 'api.anthropic.com\n');
  writeFileSync(path.join(dir, 'http.list'), '');
  const running = serve({
    dir, port: 0, host: '127.0.0.1', mode: 'observe', clients: [['127.0.0.0', 8]], log: () => {},
    lookup: (_h, _o, done) => setImmediate(() => done(null, [{ address: '93.184.215.14', family: 4 }])),
    connect: () => net.connect(/** @type {net.AddressInfo} */ (site.address()).port, '127.0.0.1'),
  });
  t.after(() => running.stop());
  const port = await running.ready;
  const args = JSON.stringify({ proxy: `127.0.0.1:${port}`, refused: 'example.com', peer: '127.0.0.1', hold: 0 });
  const printed = await new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', OBSERVE_SCRIPT, args], { timeout: 30_000 }, (e, stdout, stderr) => (e ? reject(new Error(`${e.message}\n${stderr}`)) : resolve(stdout)));
  });
  const { observed } = JSON.parse(String(printed).trim());
  assert.match(String(observed.unlisted.line), /^HTTP\/1\.1 200/, JSON.stringify(observed));
  assert.match(String(observed.peer.line), /^HTTP\/1\.1 403/, JSON.stringify(observed));
});
