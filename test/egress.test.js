// The egress allowlist: an internal network per person, a proxy per person,
// and the hosts each lets through.
//
//   node --test test/
//
// Pure decisions and a stub podman, as podman.test.js does: the container
// that would prove the routing does not run in CI, and src/core/egress.js
// says so. What is pinned here is what a box on the allowlist ASKS podman
// for — an internal network for each person with a subnet of its own, a
// proxy of their own on it and on the default network, with their own list,
// each session put on its owner's network and told that proxy and nothing
// else — and that the four hosts the CLI cannot work without are on every list.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  allowlistFor,
  proxyConfig,
  allowListText,
  egressArgs,
  proxyAddress,
  ensureEgress,
  REQUIRED_HOSTS,
  PROXY_CONTAINER,
  proxyContainerFor,
  CONFIG_LABEL,
} from '../src/core/egress.js';
import { ownerTag } from '../src/core/accounts.js';
import { hostsFor } from '../src/fleet/protocol/engines.js';
import { buildCommand } from '../src/core/claude.js';

/** Is this exact name on the list? Whole-string membership, never a substring:
 * the lists here hold hostnames and the question is which ones are present.
 * @param {string[]|undefined} list @param {string} name */
const listed = (list, name) => Array.isArray(list) && list.some((x) => x === name);

test('the four hosts the CLI cannot work without are on every list, and cannot be removed', () => {
  const { hosts } = allowlistFor({ sandboxEgressAllow: [] });
  for (const h of ['api.anthropic.com', 'platform.claude.com', 'claude.ai', 'claude.com']) assert.ok(listed(hosts, h), h);
  assert.deepEqual([...REQUIRED_HOSTS].sort(), ['api.anthropic.com', 'claude.ai', 'claude.com', 'platform.claude.com']);
  // platform.claude.com is the one an allowlist is most likely to omit: it
  // carries token refresh, so omitting it breaks the idle box, not sign-in.
  assert.ok(listed(hosts, 'platform.claude.com'));
});

test('extras are validated as hostnames, lowercased, deduplicated and sorted', () => {
  const { hosts, refused } = allowlistFor({
    sandboxEgressAllow: ['Example.COM', 'example.com', 'pypi.org', 'http://bad', '*.wild.com', 'no spaces', 'localhost', ''],
  });
  assert.ok(listed(hosts, 'example.com'));
  assert.equal(hosts.filter((h) => h === 'example.com').length, 1);
  assert.ok(listed(hosts, 'pypi.org'));
  assert.deepEqual(refused, ['http://bad', '*.wild.com', 'no spaces', 'localhost']);
  assert.deepEqual(hosts, [...hosts].sort(), 'sorted, so the config hashes the same whatever order was typed');
});

test('the proxy config is CONNECT-only to 443, default-deny, exact-match', () => {
  const conf = proxyConfig(['api.anthropic.com']);
  for (const line of ['ConnectPort 443', 'FilterDefaultDeny Yes', 'FilterType ere', 'FilterURLs No', 'Filter "/etc/tinyproxy/allow.list"', 'Port 3128']) {
    assert.ok(conf.split('\n').includes(line), line);
  }
  assert.doesNotMatch(conf, /^ConnectPort 80$/m, 'no plain HTTP through a proxy that could then read it');
  // tinyproxy's own grammar for each directive written here (conf.c, 1.11: the
  // STDCONF table and its macros). A line that matches none is "Syntax error on
  // line N", the proxy does not start, and a box on the allowlist has no way
  // out. `FilterType fixed` was one (seventh audit). An unquoted Filter path was
  // another: conf.c reads it as STR, a double-quoted string, and it was found
  // only when the proxy ran on real podman and restarted forever.
  const STR = '"([^"]+)"';
  const BOOL = '(yes|on|no|off)';
  const INT = '([0-9]+)';
  const IP = '(([0-9]{1,3})\\.){3}[0-9]{1,3}';
  /** @type {Record<string, string>} */
  const grammar = {
    port: INT, listen: IP, timeout: INT, maxclients: INT, connectport: INT,
    disableviaheader: BOOL, filtercasesensitive: BOOL, filterurls: BOOL, filterdefaultdeny: BOOL,
    loglevel: '(critical|error|warning|notice|connect|info)',
    allow: `${IP}(/[0-9]+)?`,
    filtertype: '(bre|ere|fnmatch)',
    user: '([-a-z0-9._]+)', group: '([-a-z0-9._]+)',
    filter: STR,
  };
  for (const line of conf.split('\n').filter((l) => l.trim() && !l.startsWith('#'))) {
    const word = line.trim().split(/[ \t]/)[0].toLowerCase();
    const shape = grammar[word];
    assert.ok(shape && new RegExp(`^[ \t]*${word}[ \t]+${shape}[ \t]*$`, 'i').test(line), `tinyproxy 1.11 refuses this line: ${line}`);
  }
});

test('each allowed host matches itself and nothing that merely contains it', () => {
  const lines = allowListText(['api.anthropic.com', 'pypi.org']).trimEnd().split('\n');
  // An extended regex as tinyproxy compiles it: unanchored by itself, so the
  // anchors have to be in the line. JS reads this subset of ERE the same way.
  const allows = (/** @type {string} */ host) => lines.some((l) => new RegExp(l, 'i').test(host));
  assert.equal(allows('api.anthropic.com'), true);
  assert.equal(allows('API.Anthropic.com'), true, 'FilterCaseSensitive No');
  assert.equal(allows('pypi.org'), true);
  for (const host of ['api.anthropic.com.attacker.net', 'evil-api.anthropic.com', 'apiXanthropic.com', 'pypiXorg', 'xpypi.org']) {
    assert.equal(allows(host), false, host);
  }
});

test('a session on the allowlist is put on the network it was given and told that proxy, and nothing else', () => {
  assert.deepEqual(egressArgs({ sandboxEgress: 'open' }), []);
  assert.deepEqual(egressArgs({}), []);
  const route = { network: 'agent-egress-0123456789abcdef', proxy: '10.89.202.2:3128' };
  const args = egressArgs({ sandboxEgress: 'allowlist' }, route);
  assert.deepEqual(args.slice(0, 2), ['--network', 'agent-egress-0123456789abcdef']);
  assert.ok(listed(args, 'HTTPS_PROXY=http://10.89.202.2:3128'));
  assert.ok(listed(args, 'NO_PROXY=localhost,127.0.0.1,::1'));
  assert.equal(args.some((a) => /CA_CERTS|NODE_EXTRA/.test(a)), false, 'a CONNECT proxy terminates no TLS, so no CA bundle');
  // No route is no network to put it on: refused, rather than guessed at.
  assert.throws(() => egressArgs({ sandboxEgress: 'allowlist' }), /needs the route/);
  assert.equal(proxyAddress('10.89.201.0/24'), '10.89.201.2');
  assert.throws(() => proxyAddress('not a subnet'), /not a usable egress subnet/);
});

/** A sandboxed box's config, as buildCommand reads it. @param {Partial<any>} patch @returns {any} */
const launchCfg = (patch = {}) => ({
  claudeBin: 'claude', remoteControl: true, skipPermissions: true, sandbox: true, podmanBin: 'podman',
  sandboxImage: 'localhost/fleetwright-session:latest', sandboxMemory: '8g', sandboxCpus: '2', sandboxPidsLimit: '512',
  sandboxExtraArgs: [], sandboxHookSocket: false, sandboxHookSocketDir: '/run/fleetwright-sidecar', sandboxUserns: 'nomap',
  sandboxEgress: 'open', ...patch,
});
/** The network a launch line puts its container on. @param {string} line */
const networkOf = (line) => /'--network' '([^']+)'/.exec(line)?.[1];
/** The proxy a launch line tells its session. @param {string} line */
const proxyOf = (line) => /'HTTPS_PROXY=http:\/\/([^']+)'/.exec(line)?.[1];

test('the launch line carries the egress arguments under an allowlist and none when open', () => {
  assert.ok(!buildCommand(launchCfg(), { name: 'api' }).includes('--network'));
  const line = buildCommand(launchCfg({ sandboxEgress: 'allowlist' }), {
    name: 'api', owner: 'fleet:eli@example.com', egress: { network: 'agent-egress-0123456789abcdef', proxy: '10.89.201.2:3128' },
  });
  assert.equal(networkOf(line), 'agent-egress-0123456789abcdef');
  assert.equal(proxyOf(line), '10.89.201.2:3128');
});

// --- what podman is asked for -------------------------------------------------

/**
 * A podman that remembers what it was asked to make, the way the real one
 * does: networks with their subnets, refusing one that overlaps, and one
 * proxy container with its label and the networks it is on.
 * @param {import('node:test').TestContext} t
 * A PROXY THAT DIES AS IT STARTS, with `proxyDies`: `podman run -d` still
 * answers 0, as the real one did on rootless podman 5.7, and the container is
 * then found exited and restarted once, having said why on stderr only, as
 * tinyproxy does before its log is open. `heal()` lets the next one live.
 * AN IMAGE BUILT BEFORE carries `imageLabel` as the Containerfile it was
 * built from, and `buildFails` refuses a build as a box with no way to the
 * registry would.
 * @param {{ networks?: Record<string, string>, imageExists?: boolean, proxyDies?: boolean, imageLabel?: string, buildFails?: boolean }} [opts]
 */
function stubPodman(t, { networks = { podman: '10.88.0.0/16' }, imageExists = true, proxyDies = false, imageLabel = '', buildFails = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'egress-'));
  // Retried, so a straggler writing as the directory goes (a pane tmux ran
  // late, below) is waited out rather than failing a test that passed.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const log = path.join(dir, 'calls.log');
  const net = path.join(dir, 'net');
  mkdirSync(net);
  const dies = path.join(dir, 'dies');
  if (proxyDies) writeFileSync(dies, '');
  for (const [name, subnet] of Object.entries(networks)) writeFileSync(path.join(net, name), `${subnet} \n`);
  // The proxy image as podman keeps it: its id, and the Containerfile it was built from.
  if (imageExists) writeFileSync(path.join(dir, 'image'), `img0|${imageLabel}\n`);
  const bin = path.join(dir, 'podman');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> ${log}
for last; do :; done
case "$1 $2" in
  "network inspect") [ -f "${net}/$last" ] && { cat "${net}/$last"; exit 0; }; echo "Error: unable to find network $last" >&2; exit 125 ;;
  "network create")
    prev=""; subnet=""
    for a; do [ "$prev" = "--subnet" ] && subnet=$a; prev=$a; done
    if cat ${net}/* | grep -qxF "$subnet "; then echo "Error: subnet $subnet is already used on the host or by another config" >&2; exit 125; fi
    echo "$subnet " > "${net}/$last"; exit 0 ;;
  "network ls") ls ${net}; exit 0 ;;
  "network disconnect") exit 0 ;;
  "image inspect")
    [ -f "${dir}/image" ] || exit 1
    case "$4" in *Labels*) cat "${dir}/image" ;; *) cut -d'|' -f1 "${dir}/image" ;; esac
    exit 0 ;;
  "container inspect")
    [ -f "${dir}/id-$last" ] && last=$(cat "${dir}/id-$last")
    [ -f "${dir}/c-$last.label" ] || exit 125
    running=true; [ -f "${dir}/c-$last.dead" ] && running=false
    case "$4" in
      *'{{.RestartCount}}|'*) if [ $running = true ]; then echo 'true|0|running|0|false|'; else echo 'false|1|exited|71|false|'; fi ;;
      *) printf '%s|%s|%s\\n' $running "$(cat "${dir}/c-$last.label")" "$(cat "${dir}/c-$last.image")" ;;
    esac
    exit 0 ;;
  "logs --tail")
    [ -f "${dir}/id-$last" ] && last=$(cat "${dir}/id-$last")
    if [ -f "${dir}/c-$last.dead" ]; then echo 'tinyproxy: Could not create listening sockets.' >&2; else echo 'INFO      Starting main loop. Accepting connections.'; fi
    exit 0 ;;
  # A SESSION'S PANE LIVES A MOMENT, as a real one does: a pane whose command
  # ended at once took a tmux server that had just started with it, and the
  # launch read that as tmux failing (restore failed: tmux new-session failed).
  "run -it") sleep 1; exit 0 ;;
esac
case "$1" in
  run)
    prev=""; name=""; label=""
    for a; do
      case "$prev" in
        --name) name=$a ;;
        --label) label="\${a#*=}" ;;
      esac
      prev=$a
    done
    [ -f "${dir}/c-$name.label" ] && { echo "Error: creating container storage: the container name \"$name\" is already in use" >&2; exit 125; }
    echo "$label" > "${dir}/c-$name.label"
    cut -d'|' -f1 "${dir}/image" > "${dir}/c-$name.image"
    [ -f "${dies}" ] && : > "${dir}/c-$name.dead"
    # An id of its own, as podman prints one: a container made again under a name has a new one.
    id=$(printf 'c%063d' "$(ls ${dir} | grep -c '^id-')")
    echo "$name" > "${dir}/id-$id"
    echo "$id"
    exit 0 ;;
  rm) rm -f "${dir}/c-$last.label" "${dir}/c-$last.dead" "${dir}/c-$last.image"; exit 0 ;;
  build)
    ${buildFails ? 'echo "Error: initializing source docker://alpine:3.24: no route to host" >&2; exit 125' : `prev=""; for a; do [ "$prev" = "--label" ] && label="\${a#*=}"; prev=$a; done
    echo "img$(grep -c '^build' ${log})|$label" > "${dir}/image"; exit 0`} ;;
esac
exit 0
`,
  );
  chmodSync(bin, 0o755);
  const state = path.join(dir, 'state');
  mkdirSync(state);
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return {
    dir,
    calls,
    /** The next proxy started stays up. */
    heal: () => rmSync(dies, { force: true }),
    /** The subnet a network was created with: its last create, the one podman
     * did not refuse. @param {string|undefined} name */
    subnetOf: (name) => /--subnet (\S+)/.exec(calls().findLast((c) => c.startsWith('network create') && c.endsWith(` ${name}`)) ?? '')?.[1],
    /** @param {Partial<any>} patch @returns {any} */
    cfg: (patch = {}) => ({
      podmanBin: bin,
      stateDir: state,
      sandboxEgress: 'allowlist',
      sandboxEgressAllow: [],
      sandboxEgressSubnet: '10.89.201.0/24',
      sandboxEgressImage: 'localhost/agent-egress:latest',
      sandboxEgressContainerfile: path.join(dir, 'Containerfile'),
      ...patch,
    }),
  };
}

test('a first start creates the person\'s network and runs their own proxy on it and the default network at a fixed address', async (t) => {
  const s = stubPodman(t);
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  assert.match(String(r.network), /^agent-egress-[0-9a-f]{16}$/, 'named for the person without spelling out who they are');
  assert.equal(r.proxy, '10.89.201.2:3128');
  const tag = ownerTag('eli@example.com');
  const calls = s.calls();
  // INTERNAL AND WITHOUT DNS (D10): a resolver on an internal network asks
  // the host's for any name a session gives it, which is a way out with no
  // route at all.
  assert.ok(calls.includes(`network create --internal --disable-dns --subnet 10.89.201.0/24 ${r.network}`), calls.join('\n'));
  // A network made just now has nothing from before on it, so no shared proxy is asked off it.
  assert.ok(!calls.some((c) => c.startsWith('network disconnect')), calls.join('\n'));
  const run = calls.find((c) => c.startsWith('run -d'));
  assert.ok(run, 'the proxy was started');
  assert.match(run, new RegExp(`--name ${proxyContainerFor('fleet:eli@example.com')} `));
  assert.equal(proxyContainerFor('fleet:eli@example.com'), `agent-egress-proxy-${tag}`);
  assert.ok(run.includes(`--network ${r.network}:ip=10.89.201.2 `), 'the internal side, at the address sessions are told');
  assert.match(run, /--network podman/, 'and the default network, which is the only way out');
  assert.equal(run.match(/--network /g)?.length, 2, 'and on no other person\'s network');
  assert.match(run, /--sysctl net\.ipv4\.ip_forward=0/, 'and it forwards nothing from one network to another');
  assert.match(run, new RegExp(`--label ${CONFIG_LABEL}=[0-9a-f]{16}`));
  assert.match(run, new RegExp(`egress/${tag}/tinyproxy\\.conf:/etc/tinyproxy/tinyproxy\\.conf:ro`));
  assert.match(run, new RegExp(`egress/${tag}/allow\\.list:/etc/tinyproxy/allow\\.list:ro`));
  assert.ok(!run.includes('--userns'), 'the proxy is the box\'s, not a session\'s');
  // AS LITTLE AS IT CAN RUN ON: the one container parsing sessions' bytes on
  // their only way out was container root with podman's default
  // capabilities, which under rootless podman is the service account.
  for (const flag of ['--cap-drop=all', '--cap-add=SETUID,SETGID', '--read-only', '--security-opt=no-new-privileges']) {
    assert.ok(run.split(' ').includes(flag), `${flag}: ${run}`);
  }
  assert.ok(!calls.some((c) => c.startsWith('build')), 'the image was already there');

  const conf = readFileSync(path.join(s.cfg().stateDir, 'egress', tag, 'tinyproxy.conf'), 'utf8');
  const allow = readFileSync(path.join(s.cfg().stateDir, 'egress', tag, 'allow.list'), 'utf8');
  assert.match(conf, /FilterDefaultDeny Yes/);
  // And it answers as nobody, which is not the account that started it.
  assert.deepEqual(conf.split('\n').filter((l) => /^(User|Group) /.test(l)), ['User nobody', 'Group nobody']);
  const literal = (/** @type {string} */ h) => h.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  for (const h of REQUIRED_HOSTS) assert.ok(listed(allow.split('\n'), `^${literal(h)}$`), h);
});

// STARTED IS NOT UP. On rootless podman 5.7 the CI probe's proxies were
// started, reported up here, and found exited a few seconds later, so a
// session would have started on a network with no way out. A proxy that does
// not stay up is a refusal that carries what it said, and it is stopped
// rather than left for `unless-stopped` to start over and over.
test('a proxy that stops as soon as it starts is a refusal in its own words, and the next launch replaces it', async (t) => {
  const s = stubPodman(t, { proxyDies: true });
  const container = proxyContainerFor('fleet:eli@example.com');
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(r.ok, false, 'no way out is not an answer a session can start on');
  assert.equal(r.proxy, undefined);
  assert.match(String(r.message), /^the egress proxy for agent-egress-[0-9a-f]{16} did not stay up: exited, exit code 71, restarted 1 time; it printed stderr: tinyproxy: Could not create listening sockets\.$/);
  // WATCHED AND STOPPED BY THE ID ITS START PRINTED, never by its name: by
  // name, another hub of this person's that had replaced it would be the one
  // read, and stopped.
  const id = /^c\d{63}$/.exec(String(s.calls().find((c) => c.startsWith('stop -t 0 ')))?.slice('stop -t 0 '.length))?.[0];
  assert.ok(id, `stopped by its id: ${s.calls().join('\n')}`);
  assert.ok(!s.calls().includes(`stop -t 0 ${container}`), 'and not by its name');
  const after = s.calls().slice(s.calls().findIndex((c) => c.startsWith('run -d')) + 1);
  assert.ok(after.filter((c) => c.startsWith('container inspect') || c.startsWith('logs')).every((c) => c.endsWith(` ${id}`)), after.join('\n'));
  assert.ok(!s.calls().includes(`rm -f ${container}`), 'kept, so what it said can still be read');

  s.heal();
  const again = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(again.ok, true, again.message);
  assert.equal(again.proxy, '10.89.201.2:3128');
  assert.equal(s.calls().filter((c) => c.startsWith('run -d')).length, 2, 'the stopped one was replaced');
  assert.ok(s.calls().includes(`rm -f ${container}`));
});

test('two people\'s sessions go on two networks, each told a proxy of their own, and the second starts nothing of the first\'s (G9)', async (t) => {
  const s = stubPodman(t);
  const cfg = s.cfg();
  const eli = await ensureEgress(cfg, 'fleet:eli@example.com');
  const sam = await ensureEgress(cfg, 'fleet:sam@example.com');
  assert.equal(eli.ok && sam.ok, true, eli.message ?? sam.message);
  const eliLine = buildCommand(launchCfg({ sandboxEgress: 'allowlist' }), { name: 'eli-api', owner: 'fleet:eli@example.com', egress: eli });
  const samLine = buildCommand(launchCfg({ sandboxEgress: 'allowlist' }), { name: 'sam-web', owner: 'fleet:sam@example.com', egress: sam });

  // THE FINDING: one network for the box put every session beside every other,
  // where a dev server or a debugger on 0.0.0.0 answers anybody on it.
  const eliNet = networkOf(eliLine);
  const samNet = networkOf(samLine);
  assert.notEqual(eliNet, samNet, `two people's sessions share ${eliNet}, so each can reach every port the other listens on`);

  // Each is told the proxy's address on its own network, which is the second
  // address of the subnet that network was given.
  const eliSubnet = s.subnetOf(eliNet);
  const samSubnet = s.subnetOf(samNet);
  assert.ok(eliSubnet && samSubnet && eliSubnet !== samSubnet, `${eliSubnet} / ${samSubnet}`);
  assert.equal(proxyOf(eliLine), `${proxyAddress(eliSubnet)}:3128`);
  assert.equal(proxyOf(samLine), `${proxyAddress(samSubnet)}:3128`);

  // Two proxies, each on its own person's network: nothing joined across, nothing restarted.
  const runs = s.calls().filter((c) => c.startsWith('run -d'));
  assert.equal(runs.length, 2);
  assert.ok(runs[0].includes(`--name ${proxyContainerFor('eli@example.com')} `) && runs[0].includes(`--network ${eliNet}:ip=${proxyAddress(eliSubnet)} `) && !runs[0].includes(String(samNet)));
  assert.ok(runs[1].includes(`--name ${proxyContainerFor('sam@example.com')} `) && runs[1].includes(`--network ${samNet}:ip=${proxyAddress(samSubnet)} `) && !runs[1].includes(String(eliNet)));
  assert.ok(!s.calls().some((c) => c.startsWith('network connect') || c.startsWith('rm ')), s.calls().join('\n'));
});

// PER-OWNER LISTS (protocol 25, decision 4). The regressions: an engine's
// hosts opened to everybody's sessions on the box; replacing one person's
// proxy for their new list dropping another person's tunnels; and a sign-in
// that knows nothing of running sessions taking their provider off the list.
test('the hosts an owner\'s engines reach go on their own proxy\'s list, and changing it replaces their proxy alone', async (t) => {
  const s = stubPodman(t);
  const tag = (/** @type {string} */ who) => ownerTag(who);
  const allow = (/** @type {string} */ who) => readFileSync(path.join(s.cfg().stateDir, 'egress', tag(who), 'allow.list'), 'utf8');
  // The line production writes for the host (allowListText), whole: every regex character escaped.
  const has = (/** @type {string} */ text, /** @type {string} */ host) => text.split('\n').includes(allowListText([host]).trimEnd());
  const eli = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  const sam = await ensureEgress(s.cfg(), 'fleet:sam@example.com');
  const before = s.calls().length;

  const again = await ensureEgress(s.cfg(), 'eli@example.com');
  assert.deepEqual([again.network, again.proxy], [eli.network, eli.proxy], 'an actor and the bare email are the same person');
  assert.ok(!s.calls().slice(before).some((c) => /^(run|rm|network create|network connect) /.test(c)), 'nothing made or restarted');

  // Eli starts a Codex session: Codex's hosts on Eli's list, and on nobody else's.
  const codex = await ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: hostsFor([{ engine: 'codex' }]) });
  assert.equal(codex.ok, true, codex.message);
  for (const h of ['chatgpt.com', 'auth.openai.com']) {
    assert.ok(has(allow('eli@example.com'), h), `${h} on Eli's list`);
    assert.ok(!has(allow('sam@example.com'), h), `${h} on Sam's list too`);
  }
  const changed = s.calls().slice(before);
  assert.ok(changed.includes(`rm -f ${proxyContainerFor('eli@example.com')}`), 'Eli\'s proxy is replaced');
  assert.ok(!changed.some((c) => c.includes(proxyContainerFor('sam@example.com'))), 'Sam\'s is not touched');
  assert.deepEqual([codex.network, codex.proxy], [eli.network, eli.proxy], 'at the same address, so running sessions still reach it');

  // A sign-in for OpenCode KEEPS what Eli's list carries, and adds Copilot's host.
  await ensureEgress(s.cfg(), 'eli@example.com', { hosts: hostsFor(['opencode']), keep: true });
  for (const h of ['chatgpt.com', 'api.githubcopilot.com']) assert.ok(has(allow('eli@example.com'), h), h);
  // A key provider's model reaches that provider, and not Copilot.
  assert.deepEqual(hostsFor([{ engine: 'opencode', model: 'openrouter/model-a' }]), ['openrouter.ai']);

  // The box's own list changing reaches each person's proxy as they next start.
  const pypi = await ensureEgress(s.cfg({ sandboxEgressAllow: ['pypi.org'] }), 'fleet:sam@example.com');
  assert.equal(pypi.ok, true, pypi.message);
  assert.ok(has(allow('sam@example.com'), 'pypi.org'));
  assert.deepEqual([pypi.network, pypi.proxy], [sam.network, sam.proxy]);
});

// A PERSON WHOSE NETWORK IS FROM BEFORE their own proxy: the shared proxy that
// sat on it at the address their sessions are told is taken off it, so their
// own takes the address. Only then: a network made now never had it.
test('a person’s network from before their own proxy has the shared proxy taken off it', async (t) => {
  const net = `agent-egress-${ownerTag('eli@example.com')}`;
  const s = stubPodman(t, { networks: { podman: '10.88.0.0/16', [net]: '10.89.201.0/24' } });
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  assert.ok(s.calls().includes(`network disconnect -f ${net} ${PROXY_CONTAINER}`), s.calls().join('\n'));
  assert.ok(!s.calls().some((c) => c.startsWith('network create')), 'and it is not made again');
});

test('a box that already has the one shared network leaves it alone and counts past its subnet', async (t) => {
  const s = stubPodman(t, { networks: { podman: '10.88.0.0/16', 'agent-egress': '10.89.201.0/24' } });
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  assert.equal(r.proxy, '10.89.202.2:3128', 'the default\'s first subnet is taken, so the next one');
  const calls = s.calls();
  assert.ok(!calls.some((c) => / agent-egress(:|$| )/.test(c)), `the old network is neither joined nor removed: ${calls.join(' | ')}`);
});

test('the subnets never leave the private ranges the proxy allows, and one too small to hold a proxy is refused', async (t) => {
  const full = stubPodman(t, { networks: { other: '192.168.255.0/24' } });
  const r = await ensureEgress(full.cfg({ sandboxEgressSubnet: '192.168.255.0/24' }), 'fleet:eli@example.com');
  assert.equal(r.ok, false);
  assert.match(String(r.message), /no free subnet/);
  assert.ok(!full.calls().some((c) => c.includes('192.169.')), 'past 192.168/16 is outside every Allow line');

  const bad = stubPodman(t);
  const odd = await ensureEgress(bad.cfg({ sandboxEgressSubnet: '10.89.201.0/31' }), 'fleet:eli@example.com');
  assert.match(String(odd.message), /not a usable egress subnet/);
});

test('a missing local image is built before the proxy is started, and a hostname that is not one is ignored with a warning', async (t) => {
  const s = stubPodman(t, { imageExists: false });
  writeFileSync(path.join(s.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.20\n');
  const r = await ensureEgress(s.cfg({ sandboxEgressAllow: ['ok.example', 'nope nope'] }), null);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.network, 'agent-egress-box', 'nobody behind it is the box\'s own, as its download cache is');
  const calls = s.calls();
  const build = calls.findIndex((c) => c.startsWith('build -t localhost/agent-egress:latest'));
  const run = calls.findIndex((c) => c.startsWith('run -d'));
  assert.ok(build >= 0 && run > build, 'built, then started');
  assert.ok(listed(r.hosts, 'ok.example'));
  assert.ok(!listed(r.hosts, 'nope nope'));
});

// A BOX'S IMAGE FROM BEFORE THE CONTAINERFILE CHANGED is built again. A box
// builds the proxy image once and kept it, so one built before tinyproxy left
// /usr/bin, where Ubuntu 26.04's AppArmor profile refuses it its filter
// file, kept failing however often the box upgraded
// (sandbox/egress/Containerfile). The image says which file it came from;
// one from another is built again before the proxy starts, one from this
// file is not, and a build that fails keeps the image there was.
test('a proxy image built from an earlier Containerfile is built again before its proxy starts, and kept if that build fails', async (t) => {
  const builds = (/** @type {string[]} */ calls) => calls.filter((c) => c.startsWith('build -t localhost/agent-egress:latest'));
  const earlier = stubPodman(t, { imageLabel: '0123456789abcdef' });
  writeFileSync(path.join(earlier.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\n');
  const r = await ensureEgress(earlier.cfg(), null);
  assert.equal(r.ok, true, r.message);
  const [build] = builds(earlier.calls());
  const label = /--label agent-egress-containerfile=([0-9a-f]{16}) /.exec(build ?? '')?.[1];
  assert.ok(label && label !== '0123456789abcdef', `built again, labelled with this Containerfile: ${build}`);
  assert.ok(earlier.calls().findIndex((c) => c.startsWith('run -d')) > earlier.calls().indexOf(build), 'before its proxy starts');

  // Built from this Containerfile: kept as it is.
  const current = stubPodman(t, { imageLabel: label });
  writeFileSync(path.join(current.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\n');
  assert.equal((await ensureEgress(current.cfg(), null)).ok, true);
  assert.deepEqual(builds(current.calls()), []);

  // A build that fails, on a box that has an image: that one is used.
  const offline = stubPodman(t, { imageLabel: '0123456789abcdef', buildFails: true });
  writeFileSync(path.join(offline.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\n');
  const kept = await ensureEgress(offline.cfg(), null);
  assert.equal(kept.ok, true, kept.message);
  assert.equal(builds(offline.calls()).length, 1);
  assert.ok(offline.calls().some((c) => c.startsWith('run -d')), 'its proxy started from the image there was');
});

// A RUNNING PROXY ON AN IMAGE FROM BEFORE is replaced. Running with the
// right list was enough to keep it, and the image was asked for only when a
// proxy had to be started, so a box whose Containerfile changed went on
// running the old proxy, and never built the new image, until it restarted.
test('a running proxy whose image has been built again since is replaced, after the image is built', async (t) => {
  const s = stubPodman(t);
  writeFileSync(path.join(s.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\n');
  const first = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(first.ok, true, first.message);
  const before = s.calls().length;
  // Unchanged: the same container is kept, and nothing is built.
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  assert.ok(!s.calls().slice(before).some((c) => /^(build|run|rm) /.test(c)), s.calls().slice(before).join('\n'));

  writeFileSync(path.join(s.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\nRUN true\n');
  const again = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(again.ok, true, again.message);
  const changed = s.calls().slice(before);
  const build = changed.findIndex((c) => c.startsWith('build -t localhost/agent-egress:latest'));
  const rm = changed.indexOf(`rm -f ${proxyContainerFor('eli@example.com')}`);
  const run = changed.findIndex((c) => c.startsWith('run -d'));
  assert.ok(build >= 0 && rm > build && run > rm, `built, then the old proxy replaced: ${changed.join('\n')}`);
  assert.deepEqual([again.network, again.proxy], [first.network, first.proxy], 'at the same address');
});

// A REBUILD THAT FAILED IS NOT RUN AT EVERY PROXY START. A box that cannot
// reach Alpine's mirrors ran the build, up to ten minutes, before each one,
// for ever. It keeps the image there was and tries again an hour later.
test('a proxy image rebuild that failed is not tried again for an hour, and is then', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const builds = (/** @type {string[]} */ calls) => calls.filter((c) => c.startsWith('build -t localhost/agent-egress:latest'));
  const offline = stubPodman(t, { imageLabel: '0123456789abcdef', buildFails: true });
  writeFileSync(path.join(offline.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.24\n');
  // Three people's first starts, each a proxy start that asks for the image.
  assert.equal((await ensureEgress(offline.cfg(), 'fleet:eli@example.com')).ok, true);
  t.mock.timers.tick(59 * 60_000);
  assert.equal((await ensureEgress(offline.cfg(), 'fleet:sam@example.com')).ok, true);
  assert.equal(builds(offline.calls()).length, 1, 'not tried again within the hour, and the image there was is used');
  assert.equal(offline.calls().filter((c) => c.startsWith('run -d')).length, 2);
  t.mock.timers.tick(2 * 60_000);
  assert.equal((await ensureEgress(offline.cfg(), 'fleet:ana@example.com')).ok, true);
  assert.equal(builds(offline.calls()).length, 2, 'and tried again once the hour has passed');
});

test('with egress open, nothing is asked of podman at all', async (t) => {
  const s = stubPodman(t);
  const r = await ensureEgress(s.cfg({ sandboxEgress: 'open' }), 'fleet:eli@example.com');
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(s.calls(), []);
});

// RESTORING A PERSON'S SESSIONS AT BOOT puts their proxy up once (protocol
// 25). Worked out per session, their list grew with each one brought back,
// so the proxy was replaced once a session and each replacement cut the
// tunnels of the ones restored before it. Two of Eli's sessions, on two
// engines, brought back after a reboot that asked for it: one proxy started,
// none replaced, and both engines' hosts on it.
test('restoring a person’s sessions at boot starts their proxy once, with every one of their engines on it', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const s = stubPodman(t);
  const cfg = s.cfg({
    // On the image with the engines, so both of Eli's are run here.
    sandbox: true, sandboxHookSocket: true, sandboxHookSocketDir: path.join(s.dir, 'sockets'), claudeBin: 'claude', remoteControl: false, skipPermissions: true,
    sandboxImage: 'ghcr.io/thetechnetwork/fleetwright-session:engines', sandboxImagePinned: false, engines: [], apiProviders: [], sandboxMemory: '1g', sandboxCpus: '1', sandboxPidsLimit: '64', sandboxExtraArgs: [], sandboxUserns: 'nomap',
    workdir: s.dir, maxSessions: 8,
  });
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const tag = `a2r${process.pid}`;
  for (const [i, engines] of /** @type {const} */ ([[1, [{ engine: 'codex' }]], [2, [{ engine: 'opencode', model: 'openrouter/model-a' }]]])) {
    registry.upsert(`${tag}-${i}`, { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: `00000000-0000-4000-8000-00000000000${i}`, createdBy: 'fleet:eli@example.com', engines: [...engines], engineAt: 0, createdAt: i });
  }
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  // Room for them whatever this machine's load is now: the box measures it,
  // and a gate run under load would otherwise restore nothing.
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  await sm.restore();
  for (const i of [1, 2]) await launched(s, `${tag}-${i}`);
  const runs = s.calls().filter((c) => c.startsWith('run -d') && c.includes(proxyContainerFor('eli@example.com')));
  assert.equal(runs.length, 1, s.calls().join('\n'));
  assert.ok(!s.calls().some((c) => c.startsWith('rm -f agent-egress-proxy-')), 'and it was not replaced');
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'allow.list'), 'utf8');
  for (const host of ['chatgpt.com', 'openrouter.ai']) assert.ok(allow.split('\n').includes(allowListText([host]).trimEnd()), host);
});

// TWO FIRST STARTS FOR ONE PERSON AT ONCE: one proxy, and both told where it
// is. They raced on `podman run --name`, and the second was refused for a
// name in use (the stub refuses one, as podman does).
test('two first starts for one person at once start one proxy, and both are answered', async (t) => {
  const s = stubPodman(t);
  const [a, b] = await Promise.all([ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: ['chatgpt.com'] }), ensureEgress(s.cfg(), 'eli@example.com', { hosts: ['chatgpt.com'] })]);
  assert.equal(a.ok && b.ok, true, `${a.message} / ${b.message}`);
  assert.deepEqual([b.network, b.proxy], [a.network, a.proxy]);
  assert.equal(s.calls().filter((c) => c.startsWith('run -d')).length, 1, s.calls().join('\n'));
});

// A SIGN-IN WAITING FOR ITS CODE keeps its way out when a session of the same
// person starts: the session's list used to be worked out from sessions
// alone, so a Claude Code session starting while Eli's Codex code waited took
// chatgpt.com off his proxy and the sign-in failed.
test('a session that starts while its owner’s sign-in waits keeps that engine’s hosts on their proxy', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const s = stubPodman(t);
  const cfg = s.cfg({
    sandbox: true, sandboxHookSocket: false, claudeBin: 'claude', remoteControl: false, skipPermissions: true,
    sandboxImage: 'localhost/fleetwright-session:latest', sandboxMemory: '1g', sandboxCpus: '1', sandboxPidsLimit: '64', sandboxExtraArgs: [], sandboxUserns: 'nomap',
    workdir: s.dir, maxSessions: 8,
  });
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  registry.upsert(`a2s${process.pid}`, { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000009', createdBy: 'fleet:eli@example.com', createdAt: 1 });
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  // Room for them whatever this machine's load is now: the box measures it,
  // and a gate run under load would otherwise restore nothing.
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  sm.engineSignins = /** @type {any} */ ({ enginesSigningIn: (/** @type {string} */ o) => (ownerTag(o) === ownerTag('eli@example.com') ? ['codex'] : []) });
  await sm.restore();
  await launched(s, `a2s${process.pid}`);
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'allow.list'), 'utf8');
  assert.ok(allow.includes('^chatgpt\\.com$'), allow);
});

// A PERSON'S HOSTS ARE WORKED OUT AT THEIR TURN (protocol 25). A list made
// before the wait in their queue left out a sign-in of theirs that began
// while it waited, so the proxy put up after it took that engine's hosts away.
test('the hosts a caller gives as a function are worked out at that person’s turn, not before it', async (t) => {
  const s = stubPodman(t);
  /** @type {string[]} */
  let signingIn = [];
  const first = ensureEgress(s.cfg(), 'fleet:eli@example.com');
  const second = ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: () => hostsFor(signingIn) });
  // A Codex sign-in begins while the second waits behind the first.
  signingIn = ['codex'];
  await first;
  const r = await second;
  assert.ok(listed(r.hosts, 'chatgpt.com'), String(r.hosts));
});

/** A session manager on the stub podman, on the engines image, with room whatever this machine's load. @param {import('node:test').TestContext} t @param {Record<string, any>} [over] */
function engineBox(t, over = {}) {
  const s = stubPodman(t);
  const cfg = s.cfg({
    sandbox: true, sandboxHookSocket: true, sandboxHookSocketDir: path.join(s.dir, 'sockets'), claudeBin: 'claude', remoteControl: false, skipPermissions: true,
    sandboxImage: 'ghcr.io/thetechnetwork/fleetwright-session:engines', sandboxImagePinned: false, engines: [], apiProviders: [],
    sandboxMemory: '1g', sandboxCpus: '1', sandboxPidsLimit: '64', sandboxExtraArgs: [], sandboxUserns: 'nomap', sandboxEgress: 'open',
    workdir: s.dir, maxSessions: 8, ...over,
  });
  return { s, cfg };
}
/**
 * The `podman run -it` a session's pane was launched with, once tmux has run it.
 * EVERY SESSION A TEST LAUNCHES IS AWAITED HERE, whether its line is asserted
 * on or not. The pane is the tmux server's, not this process's, and runs the
 * stub when tmux gets to it, which is often after start or restore has
 * returned: a test that ended first had its directory removed while the pane
 * wrote calls.log into it, and failed on ENOTEMPTY with every assertion passed.
 * @param {{ calls: () => string[] }} s @param {string} name
 */
async function launched(s, name) {
  // Up to thirty seconds: tmux runs it when it can, and a loaded machine is slow to.
  for (let i = 0; i < 1200; i++) {
    const line = s.calls().find((c) => c.startsWith('run -it') && c.includes(`--name agent-${name} `));
    if (line) return line;
    await new Promise((r) => setTimeout(r, 25));
  }
  return assert.fail(`agent-${name} was never launched: ${s.calls().join(' | ')}`);
}

// RESTORED AT BOOT ON THE ENGINE IT WAS ON (protocol 25). Restore built its
// own command with no engine, so a Codex session came back as Claude Code,
// on nobody's engine home and past the check that the engine still runs.
test('a session restored at boot comes back on its own engine and its owner’s own home, or not at all, and says why', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const { s, cfg } = engineBox(t);
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const name = `a2e${process.pid}`;
  const rec = { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000011', createdBy: 'fleet:eli@example.com', engines: [{ engine: 'claude-code' }, { engine: 'codex' }], engineAt: 1, createdAt: 1 };
  registry.upsert(name, rec);
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  // And one as a member filed under Eli's own address: the member's home, never Eli's own.
  registry.upsert(`${name}m`, { ...rec, uuid: '00000000-0000-4000-8000-000000000013', createdBy: 'eli@example.com', member: 'eli-m', createdAt: 3 });
  await sm.restore();
  const line = await launched(s, name);
  assert.match(line, / fleetwright-engine --engine codex/);
  assert.match(line, new RegExp(`-v fw-engine-own\\.${ownerTag('eli@example.com')}:/engine-home `));
  const asMember = await launched(s, `${name}m`);
  assert.match(asMember, new RegExp(`-v fw-engine-person\\.${ownerTag('eli@example.com')}:/engine-home `));
  assert.ok(!asMember.includes('fw-engine-own.'), 'a member session never mounts the own home');
  // NOT CALLED RESUMED (C-5): Codex takes no --resume, so its conversation is a new one, and the record says so.
  assert.equal(registry.get(name)?.detail, 'restarted on Codex; its conversation was not resumed');
  assert.ok(!line.includes('--resume'));

  // Turned off since: not restored, and the session says why.
  writeFileSync(path.join(cfg.stateDir, 'engines-off'), 'codex\n');
  registry.upsert(`${name}b`, { ...rec, uuid: '00000000-0000-4000-8000-000000000012', createdAt: 2 });
  await sm.restore();
  assert.deepEqual([registry.get(`${name}b`)?.status, registry.get(`${name}b`)?.detail],
    ['error', `restore failed: "${name}b" runs on Codex, and this machine does not run Codex: a machine admin turned it off, and turns it back on from the machine’s page in the Fleetwright app.`]);
  assert.ok(!s.calls().some((c) => c.includes(`--name agent-${name}b `)), 'nothing was launched in its place');
});

// A SESSION STARTED AS NOBODY'S MEMBER MOUNTS ITS OWNER'S OWN ENGINE HOME,
// and one started as a member the member's, never the own one (protocol 25).
test('a start with no member mounts the owner’s own engine home, and a member start the member’s', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const { s, cfg } = engineBox(t);
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  const tag = ownerTag('eli@example.com');
  const own = `a2o${process.pid}`;
  const member = `a2m${process.pid}`;
  await sm.start({ name: own, actor: 'fleet:eli@example.com', engines: [{ engine: 'codex' }], task: 'look' });
  await sm.start({ name: member, actor: 'eli@example.com', engines: [{ engine: 'codex' }], task: 'look', onRecord: { member: 'eli-m' } });
  const mine = await launched(s, own);
  const theirs = await launched(s, member);
  assert.match(mine, new RegExp(`-v fw-engine-own\\.${tag}:/engine-home `));
  assert.match(theirs, new RegExp(`-v fw-engine-person\\.${tag}:/engine-home `));
  assert.ok(!theirs.includes('fw-engine-own.'), 'a member start never mounts the own home');
});

// A RESUME ON AN ENGINE BEHIND THE RUNNER says what it did (C-5): Codex takes
// no --resume, so the pane is a new conversation, and the answer said
// "Resumed" over it.
test('resuming a Codex session says its conversation was not resumed', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const { s, cfg } = engineBox(t);
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  const name = `a2u${process.pid}`;
  registry.upsert(name, { status: 'stopped', cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000021', createdBy: 'fleet:eli@example.com', engines: [{ engine: 'claude-code' }, { engine: 'codex' }], engineAt: 1 });
  const r = await sm.resume({ name, actor: 'fleet:eli@example.com' });
  assert.deepEqual([r.ok, r.message], [true, `Restarted "${name}" in ${s.dir} on Codex; its conversation was not resumed.`]);
  assert.equal(registry.get(name)?.detail, 'restarted on Codex; its conversation was not resumed');
  assert.ok(!(await launched(s, name)).includes('--resume'));
});

// WHAT A SESSION WAS LAUNCHED WITH ON THE INTERNET is on its record after every
// launch, which is what its page on a phone says (docs/egress.md). A fresh
// start writes it in the record's first upsert, which builds the record from a
// named list (registry.js) and dropped anything not on it; a resume and a boot
// restore write what the box gives now, over what an earlier launch had.
test('a session’s record says what it was launched with on the internet, at a start, a resume and a boot restore', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const { s, cfg } = engineBox(t, { sandboxEgress: 'allowlist' });
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  const fresh = `a2n${process.pid}`;
  const resumed = `a2r${process.pid}x`;
  const restored = `a2b${process.pid}`;
  const before = { status: 'stopped', cwd: s.dir, createdBy: 'fleet:eli@example.com', engines: [{ engine: 'codex' }], engineAt: 0, egress: 'open' };

  const started = await sm.start({ name: fresh, actor: 'fleet:eli@example.com', engines: [{ engine: 'codex' }], task: 'look' });
  assert.equal(started.ok, true, started.message);
  assert.equal(registry.get(fresh)?.egress, 'allowlist');
  // And the start's reply carries it, so the fleet has it before the next report.
  assert.equal(/** @type {any} */ (started).session?.egress, 'allowlist');

  registry.upsert(resumed, { ...before, uuid: '00000000-0000-4000-8000-000000000031' });
  const r = await sm.resume({ name: resumed, actor: 'fleet:eli@example.com' });
  assert.equal(r.ok, true, r.message);
  assert.equal(registry.get(resumed)?.egress, 'allowlist');

  registry.upsert(restored, { ...before, uuid: '00000000-0000-4000-8000-000000000032', resumeOnBoot: true });
  await sm.restore();
  assert.equal(registry.get(restored)?.status, 'running', registry.get(restored)?.detail ?? '');
  assert.equal(registry.get(restored)?.egress, 'allowlist');
  for (const n of [fresh, resumed, restored]) await launched(s, n);
});

// A SESSION THAT WILL NOT BE BROUGHT BACK puts nothing on its owner's proxy:
// Eli's OpenRouter session is refused (the provider is turned off here), so
// openrouter.ai stays off his list while his Codex session's hosts go on.
test('a session restore refuses adds none of its hosts to its owner’s proxy', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const { s, cfg } = engineBox(t, { sandboxEgress: 'allowlist' });
  writeFileSync(path.join(cfg.stateDir, 'providers-off'), 'openrouter\n');
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const name = `a2x${process.pid}`;
  registry.upsert(`${name}-1`, { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000031', createdBy: 'fleet:eli@example.com', engines: [{ engine: 'codex' }], engineAt: 0, createdAt: 1 });
  registry.upsert(`${name}-2`, { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000032', createdBy: 'fleet:eli@example.com', engines: [{ engine: 'opencode', model: 'openrouter/model-a' }], engineAt: 0, createdAt: 2 });
  const sm = new SessionManager(/** @type {any} */ (cfg), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  await sm.restore();
  await launched(s, `${name}-1`);
  assert.equal(registry.get(`${name}-2`)?.status, 'error');
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'allow.list'), 'utf8');
  assert.ok(allow.includes('^chatgpt\\.com$'), allow);
  assert.ok(!allow.includes('openrouter'), allow);
});

// A FUNCTION FOR THE HOSTS THAT THROWS is a refusal like every other here,
// with the reason, and never a rejection a caller did not expect.
test('hosts worked out at a person’s turn that throw are an answer with the reason, not a rejection', async (t) => {
  const s = stubPodman(t);
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: () => { throw new Error('the registry could not be read'); } });
  assert.deepEqual(r, { ok: false, message: 'could not work out which hosts this person\'s sessions reach: the registry could not be read' });
});
