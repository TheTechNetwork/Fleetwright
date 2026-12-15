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
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  allowlistFor,
  egressArgs,
  proxyAddress,
  ensureEgress,
  REQUIRED_HOSTS,
  PROXY_CONTAINER,
  proxyContainerFor,
  CONFIG_LABEL,
  egressFact,
  listsDigest,
  notRecording,
  lanUnaware,
  onProxyRemoval,
  egressNetworkFor,
  proxyMac,
} from '../src/core/egress.js';
import { changeAllowed, changeLan, lanReport } from '../src/core/egress-allowed.js';
import { listsDigest as proxyListsDigest } from '../sandbox/egress/proxy.mjs';
import { tmux } from '../src/core/tmux.js';
import { ownerTag } from '../src/core/accounts.js';
import { hostsFor } from '../src/fleet/protocol/engines.js';
import { buildCommand } from '../src/core/claude.js';

/** Is this exact name on the list? Whole-string membership, never a substring:
 * the lists here hold hostnames and the question is which ones are present.
 * @param {string[]|undefined} list @param {string} name */
const listed = (list, name) => Array.isArray(list) && list.some((x) => x === name);
/** The hosts a list file holds, a line each, to be asked by exact name and never by substring. @param {string} text */
const hostsIn = (text) => new Set(text.split('\n').filter(Boolean));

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
 * the proxy does when it cannot listen. `heal()` lets the next one live.
 * AN IMAGE BUILT BEFORE carries `imageLabel` as the Containerfile it was
 * built from, and `buildFails` refuses a build as a box with no way to the
 * registry would.
 * WHAT THE PROXY SAYS (round 3): a start line with its mode and the digest of
 * the lists it read as it started, and on SIGHUP a reload line with the
 * digest of the lists on disk then, as sandbox/egress/proxy.mjs does. An
 * `oldProxy` is round 2's: it says only that it is listening, and as PID 1
 * with no handler it ignores SIGHUP.
 * AND WHETHER IT LETS THIS MACHINE'S OWN NETWORK THROUGH (protocol 33), as
 * `lan` in both lines, from the file beside the lists. A `lanBlind` proxy is
 * from before that rule: it says no `lan`.
 * @param {{ networks?: Record<string, string>, imageExists?: boolean, proxyDies?: boolean, imageLabel?: string, buildFails?: boolean, oldProxy?: boolean, lanBlind?: boolean }} [opts]
 */
function stubPodman(t, { networks = { podman: '10.88.0.0/16' }, imageExists = true, proxyDies = false, imageLabel = '', buildFails = false, oldProxy = false, lanBlind = false } = {}) {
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
  const state = path.join(dir, 'state');
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> ${log}
for last; do :; done
# The digest of a person's lists on disk, as the proxy says it (listsDigest),
# from the proxy container's name.
digest() { l="${state}/egress/\${1#agent-egress-proxy-}/lists"; { cat "$l/allow.list"; printf '\\n--\\n'; cat "$l/http.list"; } | sha256sum | cut -c1-16; }
# What the switch beside them says, as the proxy says it: a comma and
# "lan":true or false, or nothing at all from a proxy from before it.
lan() { ${lanBlind ? 'return 0' : `if [ "$(cat "${state}/egress/\${1#agent-egress-proxy-}/lists/lan" 2>/dev/null)" = allow ]; then printf ',"lan":true'; else printf ',"lan":false'; fi`}; }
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
      *) printf '%s|%s|%s|%s|%s\\n' $running "$(cat "${dir}/c-$last.label")" "$(cat "${dir}/c-$last.image")" "$(cat "${dir}/c-$last.id")" "$(cat "${dir}/c-$last.mode")" ;;
    esac
    exit 0 ;;
  "logs --tail"|"logs --since")
    [ -f "${dir}/id-$last" ] && last=$(cat "${dir}/id-$last")
    if [ -f "${dir}/c-$last.dead" ]; then echo 'agent-egress: cannot listen on 0.0.0.0:3128: EADDRINUSE' >&2; else cat "${dir}/c-$last.log" 2>/dev/null; fi
    exit 0 ;;
  "kill --signal")
    [ -f "${dir}/id-$last" ] && last=$(cat "${dir}/id-$last")
    ${oldProxy ? ':' : `[ -f "${dir}/c-$last.label" ] && printf '{"t":"reload","ok":true,"digest":"%s","allow":1,"http":0%s}\\n' "$(digest "$last")" "$(lan "$last")" >> "${dir}/c-$last.log"`}
    exit 0 ;;
  # A SESSION'S PANE LIVES A MOMENT, as a real one does: a pane whose command
  # ended at once took a tmux server that had just started with it, and the
  # launch read that as tmux failing (restore failed: tmux new-session failed).
  "run -it") sleep 1; exit 0 ;;
esac
case "$1" in
  run)
    prev=""; name=""; label=""; mode=""; env=""
    for a; do
      case "$prev" in
        --name) name=$a ;;
        --label) case "$a" in agent-egress-mode=*) mode="\${a#*=}" ;; *) label="\${a#*=}" ;; esac ;;
        -e) case "$a" in AGENT_EGRESS_MODE=*) env="\${a#*=}" ;; esac ;;
      esac
      prev=$a
    done
    [ -f "${dir}/c-$name.label" ] && { echo "Error: creating container storage: the container name \"$name\" is already in use" >&2; exit 125; }
    echo "$label" > "${dir}/c-$name.label"
    echo "$mode" > "${dir}/c-$name.mode"
    cut -d'|' -f1 "${dir}/image" > "${dir}/c-$name.image"
    [ -f "${dies}" ] && : > "${dir}/c-$name.dead"
    # An id of its own, as podman prints one: a container made again under a name has a new one.
    id=$(printf 'c%063d' "$(ls ${dir} | grep -c '^id-')")
    echo "$name" > "${dir}/id-$id"
    echo "$id" > "${dir}/c-$name.id"
    ${oldProxy ? `: > "${dir}/c-$name.log"` : `printf '{"t":"start","boot":"0000000%s","mode":"%s","digest":"%s","allow":1,"http":0%s}\\n' "$(ls ${dir} | grep -c '^id-')" "$env" "$(digest "$name")" "$(lan "$name")" > "${dir}/c-$name.log"`}
    echo 'agent-egress: 10 sites by CONNECT to 443, 0 by plain HTTP. Accepting connections on 0.0.0.0:3128.' >> "${dir}/c-$name.log"
    echo "$id"
    exit 0 ;;
  rm) rm -f "${dir}/c-$last.label" "${dir}/c-$last.dead" "${dir}/c-$last.image" "${dir}/c-$last.mode" "${dir}/c-$last.log" "${dir}/c-$last.id"; exit 0 ;;
  build)
    ${buildFails ? 'echo "Error: initializing source docker://alpine:3.24: no route to host" >&2; exit 125' : `prev=""; for a; do [ "$prev" = "--label" ] && label="\${a#*=}"; prev=$a; done
    echo "img$(grep -c '^build' ${log})|$label" > "${dir}/image"; exit 0`} ;;
esac
exit 0
`,
  );
  chmodSync(bin, 0o755);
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
  assert.ok(run.includes(`--network ${r.network}:ip=10.89.201.2,mac=02:46:0a:59:c9:02 `), 'the internal side, at the address sessions are told, on a MAC of its own');
  assert.match(run, /--network podman/, 'and the default network, which is the only way out');
  assert.equal(run.match(/--network /g)?.length, 2, 'and on no other person\'s network');
  assert.match(run, /--sysctl net\.ipv4\.ip_forward=0/, 'and it forwards nothing from one network to another');
  assert.match(run, new RegExp(`--label ${CONFIG_LABEL}=[0-9a-f]{16}`));
  // ITS LISTS' DIRECTORY, where the proxy reads them, and not each file: a
  // file mount keeps the inode it was made with, so a list renamed into
  // place would never reach a running proxy (round 3).
  const dir = path.join(s.cfg().stateDir, 'egress', tag);
  assert.ok(run.includes(` -v ${dir}/lists:/etc/agent-egress:ro `), run);
  assert.equal(run.match(/ -v /g)?.length, 1, `nothing else mounted: ${run}`);
  // Limiting, not watching; and its log in a file of its own, small, and out
  // of the journal, since it names the sites sessions asked for.
  assert.ok(run.includes(' -e AGENT_EGRESS_MODE=allowlist '), run);
  for (const flag of ['--log-driver=k8s-file', '--log-opt=max-size=4mb']) assert.ok(run.split(' ').includes(flag), `${flag}: ${run}`);
  // And every person's subnet, counted up from the first, as addresses it never connects to.
  assert.ok(run.includes(' -e AGENT_EGRESS_REFUSE=10.89.201.0-10.90.8.255 '), run);
  assert.ok(!run.includes('--userns'), 'the proxy is the box\'s, not a session\'s');
  // NOTHING IT DOES NOT USE: the one container parsing sessions' bytes on
  // their only way out was container root with podman's default
  // capabilities, which under rootless podman is the service account, and
  // then tinyproxy with SETUID and SETGID to become nobody. Now it is
  // nobody from the start, and holds no capability at all.
  const flags = run.split(' ');
  for (const flag of ['--cap-drop=all', '--user=65534:65534', '--read-only', '--security-opt=no-new-privileges']) {
    assert.ok(flags.includes(flag), `${flag}: ${run}`);
  }
  assert.ok(!flags.some((f) => f.startsWith('--cap-add')), `no capability added back: ${run}`);
  assert.ok(!calls.some((c) => c.startsWith('build')), 'the image was already there');

  // A host a line, the four required among them, and none for plain HTTP.
  const allow = readFileSync(path.join(dir, 'lists', 'allow.list'), 'utf8').split('\n');
  for (const h of REQUIRED_HOSTS) assert.ok(listed(allow, h), h);
  assert.equal(readFileSync(path.join(dir, 'lists', 'http.list'), 'utf8'), '');
});

// PLAIN HTTP ONLY WHERE A BOX LISTS IT (owner decision Q1 of the proxy
// round): a box whose sessions fetch Debian's packages over http:// names
// the mirror, a word that is not a hostname is left out with a warning, and
// a list changed is read again by the running proxy (round 3). tinyproxy's
// config, from before, is not left behind for anything to read.
test('the plain-HTTP list is the box’s own, validated, and a change to it is a reload, not a new proxy', async (t) => {
  const s = stubPodman(t);
  const dir = path.join(s.cfg().stateDir, 'egress', ownerTag('eli@example.com'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'tinyproxy.conf'), 'Port 3128\n');
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  assert.equal(existsSync(path.join(dir, 'tinyproxy.conf')), false, 'tinyproxy\'s config is gone');
  const before = s.calls().length;
  const r = await ensureEgress(s.cfg({ sandboxEgressAllowHttp: ['Deb.Debian.org', 'http://nope'] }), 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  assert.equal(readFileSync(path.join(dir, 'lists', 'http.list'), 'utf8'), 'deb.debian.org\n');
  assert.equal(hostsIn(readFileSync(path.join(dir, 'lists', 'allow.list'), 'utf8')).has('deb.debian.org'), false, 'plain HTTP to a site lists it for nothing else');
  const after = s.calls().slice(before);
  assert.ok(after.some((c) => /^kill --signal HUP c\d{63}$/.test(c)), `told to read its lists again: ${after.join('\n')}`);
  assert.ok(!after.some((c) => /^(rm|run|stop) /.test(c)), `and not replaced: ${after.join('\n')}`);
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
  assert.match(String(r.message), /^the egress proxy for agent-egress-[0-9a-f]{16} did not stay up: exited, exit code 71, restarted 1 time; it printed stderr: agent-egress: cannot listen on 0\.0\.0\.0:3128: EADDRINUSE$/);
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
  assert.ok(runs[0].includes(`--name ${proxyContainerFor('eli@example.com')} `) && runs[0].includes(`--network ${eliNet}:ip=${proxyAddress(eliSubnet)},mac=${proxyMac(proxyAddress(eliSubnet))} `) && !runs[0].includes(String(samNet)));
  assert.ok(runs[1].includes(`--name ${proxyContainerFor('sam@example.com')} `) && runs[1].includes(`--network ${samNet}:ip=${proxyAddress(samSubnet)},mac=${proxyMac(proxyAddress(samSubnet))} `) && !runs[1].includes(String(eliNet)));
  assert.ok(!s.calls().some((c) => c.startsWith('network connect') || c.startsWith('rm ')), s.calls().join('\n'));
});

// PER-OWNER LISTS (protocol 25, decision 4). The regressions: an engine's
// hosts opened to everybody's sessions on the box; replacing one person's
// proxy for their new list dropping another person's tunnels; and a sign-in
// that knows nothing of running sessions taking their provider off the list.
test('the hosts an owner\'s engines reach go on their own proxy\'s list, and changing it reloads their proxy alone', async (t) => {
  const s = stubPodman(t);
  const tag = (/** @type {string} */ who) => ownerTag(who);
  const allow = (/** @type {string} */ who) => readFileSync(path.join(s.cfg().stateDir, 'egress', tag(who), 'lists', 'allow.list'), 'utf8');
  // A host per line, whole, as the proxy reads its list.
  const has = (/** @type {string} */ text, /** @type {string} */ host) => text.split('\n').includes(host);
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
  // READ AGAIN, NOT REPLACED (round 3): replacing it dropped every tunnel Eli
  // had open, Remote Control's among them, each time an engine was added.
  const eliId = readFileSync(path.join(s.dir, `c-${proxyContainerFor('eli@example.com')}.id`), 'utf8').trim();
  assert.ok(changed.includes(`kill --signal HUP ${eliId}`), `Eli's proxy reads its list again: ${changed.join('\n')}`);
  assert.ok(!changed.some((c) => /^(rm|run|stop) /.test(c)), 'and is not replaced');
  const samId = readFileSync(path.join(s.dir, `c-${proxyContainerFor('sam@example.com')}.id`), 'utf8').trim();
  assert.ok(!changed.some((c) => c.includes(proxyContainerFor('sam@example.com')) || c.includes(samId)), 'Sam\'s is not touched');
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
  writeFileSync(path.join(s.dir, 'proxy.mjs'), '// the proxy\n');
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

  // THE PROXY'S PROGRAM ALONE CHANGED, which the Containerfile copies in: a
  // digest of the Containerfile alone never built it on a box that had an
  // image, and its proxies ran the program from before.
  const mid = s.calls().length;
  writeFileSync(path.join(s.dir, 'proxy.mjs'), '// the proxy, changed\n');
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  const rebuilt = s.calls().slice(mid);
  assert.ok(rebuilt.some((c) => c.startsWith('build -t localhost/agent-egress:latest')), `built again: ${rebuilt.join('\n')}`);
  assert.ok(rebuilt.includes(`rm -f ${proxyContainerFor('eli@example.com')}`), 'and its proxy replaced');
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
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'lists', 'allow.list'), 'utf8');
  for (const host of ['chatgpt.com', 'openrouter.ai']) assert.ok(allow.split('\n').includes(host), host);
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
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'lists', 'allow.list'), 'utf8');
  assert.equal(hostsIn(allow).has('chatgpt.com'), true, allow);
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
  const allow = readFileSync(path.join(cfg.stateDir, 'egress', ownerTag('eli@example.com'), 'lists', 'allow.list'), 'utf8');
  assert.equal(hostsIn(allow).has('chatgpt.com'), true, allow);
  assert.equal(hostsIn(allow).has('openrouter.ai'), false, allow);
});

// A FUNCTION FOR THE HOSTS THAT THROWS is a refusal like every other here,
// with the reason, and never a rejection a caller did not expect.
test('hosts worked out at a person’s turn that throw are an answer with the reason, not a rejection', async (t) => {
  const s = stubPodman(t);
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: () => { throw new Error('the registry could not be read'); } });
  assert.deepEqual(r, { ok: false, message: 'could not work out which hosts this person\'s sessions reach: the registry could not be read' });
});

// ── Round 3: observe, the lists' directory, the reload ──────────────────────

test('the hub and the proxy work out the lists’ digest the same way, so a reload is known by it', () => {
  for (const [a, h] of [['api.anthropic.com\n', ''], ['a.example\nb.example\n', 'deb.debian.org\n'], ['', '']]) {
    assert.equal(listsDigest(a, h), proxyListsDigest(a, h));
  }
});

test('under observe a session goes through its person’s proxy as under the allowlist, told to watch, and is recorded as observe', async (t) => {
  const s = stubPodman(t);
  const cfg = s.cfg({ sandboxEgress: 'observe', sandbox: true });
  const r = await ensureEgress(cfg, 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  assert.equal(r.proxy, '10.89.201.2:3128');
  const run = String(s.calls().find((c) => c.startsWith('run -d')));
  assert.ok(run.includes(' -e AGENT_EGRESS_MODE=observe '), run);
  assert.ok(run.includes(' --label agent-egress-mode=observe '), run);
  assert.deepEqual(egressArgs(cfg, r).slice(0, 2), ['--network', r.network], 'on the person’s network, told the proxy');
  assert.equal(egressFact(cfg, 'linux'), 'observe');
});

test('the container’s label is of its subnets, mode and layout: a list change keeps it, a change of mode replaces the proxy', async (t) => {
  const s = stubPodman(t);
  const label = () => /--label agent-egress-config=([0-9a-f]{16})/.exec(String(s.calls().findLast((c) => c.startsWith('run -d'))))?.[1];
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  const first = label();
  assert.equal((await ensureEgress(s.cfg({ sandboxEgressAllow: ['pypi.org'] }), 'fleet:eli@example.com')).ok, true);
  assert.equal(s.calls().filter((c) => c.startsWith('run -d')).length, 1, 'a list is not a new container');

  // STOPPED, READ, THEN REMOVED: stopping lets it print the minute it had
  // tallied, and what keeps the record reads it before it goes.
  /** @type {string[]} */
  const order = [];
  onProxyRemoval(s.cfg(), async (tag) => { order.push(`read ${tag}`); });
  const before = s.calls().length;
  const watching = await ensureEgress(s.cfg({ sandboxEgress: 'observe', sandboxEgressAllow: ['pypi.org'] }), 'fleet:eli@example.com');
  assert.equal(watching.ok, true, watching.message);
  assert.equal(watching.modeChanged, true, 'its person’s running sessions now go through a watching proxy');
  assert.notEqual(label(), first);
  const changed = s.calls().slice(before);
  const container = proxyContainerFor('eli@example.com');
  const stop = changed.indexOf(`stop -t 5 ${container}`);
  const rm = changed.indexOf(`rm -f ${container}`);
  assert.ok(stop >= 0 && rm > stop, changed.join('\n'));
  assert.deepEqual(order, [`read ${ownerTag('eli@example.com')}`]);
  // And back: a second change the other way says so too; an unchanged one does not.
  assert.equal((await ensureEgress(s.cfg({ sandboxEgressAllow: ['pypi.org'] }), 'fleet:eli@example.com')).modeChanged, true);
  assert.equal((await ensureEgress(s.cfg({ sandboxEgressAllow: ['pypi.org'] }), 'fleet:eli@example.com')).modeChanged, undefined);
});

// A REPLACED PROXY IS ON THE SAME MAC, so a running session, which keeps the
// old one in its neighbour table, reaches the new proxy at once (proxyMac).
// On podman's random MAC it sent to a proxy that no longer existed until its
// entry aged out: 40 s of nothing, measured on podman 4.9.3.
test('a proxy started again in another mode is on the same address and the same MAC, a locally administered one', async (t) => {
  const s = stubPodman(t);
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  assert.equal((await ensureEgress(s.cfg({ sandboxEgress: 'observe' }), 'fleet:eli@example.com')).ok, true);
  const net = egressNetworkFor('eli@example.com');
  const on = s.calls().filter((c) => c.startsWith('run -d')).map((c) => c.split(' ').find((a) => a.startsWith(`${net}:`)));
  assert.equal(on.length, 2, 'started, then started again watching');
  assert.equal(on[0], on[1]);
  const mac = /,mac=([0-9a-f]{2}(?::[0-9a-f]{2}){5})$/.exec(String(on[0]))?.[1];
  assert.ok(mac, String(on[0]));
  const first = parseInt(mac.slice(0, 2), 16);
  assert.equal(first & 0b11, 0b10, 'locally administered, and unicast');
});

test('a proxy that does not read its lists again when told is replaced, as every list change was before', async (t) => {
  const s = stubPodman(t, { oldProxy: true });
  assert.equal((await ensureEgress(s.cfg(), 'fleet:eli@example.com')).ok, true);
  const before = s.calls().length;
  const r = await ensureEgress(s.cfg({ sandboxEgressAllow: ['pypi.org'] }), 'fleet:eli@example.com');
  assert.equal(r.ok, true, r.message);
  const changed = s.calls().slice(before);
  const hup = changed.findIndex((c) => c.startsWith('kill --signal HUP '));
  const rm = changed.indexOf(`rm -f ${proxyContainerFor('eli@example.com')}`);
  const run = changed.findIndex((c) => c.startsWith('run -d'));
  assert.ok(hup >= 0 && rm > hup && run > rm, `asked, then replaced: ${changed.join('\n')}`);
});

test('lists are written beside themselves and renamed into their directory, the old files go, and a sign-in reads the old list once', async (t) => {
  const s = stubPodman(t);
  const dir = path.join(s.cfg().stateDir, 'egress', ownerTag('eli@example.com'));
  mkdirSync(dir, { recursive: true });
  // A box upgraded from round 2: the list where it was, with Codex's site on it.
  writeFileSync(path.join(dir, 'allow.list'), 'api.anthropic.com\nchatgpt.com\n');
  writeFileSync(path.join(dir, 'http.list'), '');
  const r = await ensureEgress(s.cfg(), 'fleet:eli@example.com', { hosts: [], keep: true });
  assert.equal(r.ok, true, r.message);
  assert.equal(hostsIn(readFileSync(path.join(dir, 'lists', 'allow.list'), 'utf8')).has('chatgpt.com'), true, 'kept from where it was');
  for (const old of ['allow.list', 'http.list']) assert.equal(existsSync(path.join(dir, old)), false, `${old} from before is gone`);
  assert.deepEqual(readdirSync(path.join(dir, 'lists')).sort(), ['allow.list', 'http.list', 'lan'], 'nothing half-written left beside them');
  // And the switch for this machine's own network beside them, off as a box starts.
  assert.equal(readFileSync(path.join(dir, 'lists', 'lan'), 'utf8'), 'refuse\n');
  assert.equal(statSync(path.join(dir, 'lists')).mode & 0o777, 0o755);
  assert.equal(statSync(path.join(dir, 'lists', 'allow.list')).mode & 0o777, 0o644, 'the proxy reads them as nobody');
});

test('a machine that kept round 2’s proxy image limits as before and says it does not record; asked to watch, it refuses the launch', async (t) => {
  const s = stubPodman(t, { oldProxy: true, imageLabel: '0123456789abcdef', buildFails: true });
  writeFileSync(path.join(s.dir, 'Containerfile'), 'FROM docker.io/library/alpine:3.25\n');
  const limited = await ensureEgress(s.cfg(), 'fleet:eli@example.com');
  assert.equal(limited.ok, true, limited.message);
  assert.equal(notRecording(s.cfg()).has(ownerTag('eli@example.com')), true);

  const watched = await ensureEgress(s.cfg({ sandboxEgress: 'observe' }), 'fleet:sam@example.com');
  assert.equal(watched.ok, false);
  assert.match(String(watched.message), /^the egress proxy on this machine is from an earlier release and cannot watch: .*no route to host/);
  assert.ok(s.calls().some((c) => /^stop -t 0 c\d{63}$/.test(c)), 'and the proxy that could not watch is stopped');
});

test('a person’s running sessions say the mode their proxy now runs in when it was started again in the other one', async (t) => {
  const { Registry } = await import('../src/core/registry.js');
  const { SessionManager } = await import('../src/core/sessions.js');
  const s = stubPodman(t);
  const base = {
    sandbox: true, sandboxHookSocket: false, claudeBin: 'claude', remoteControl: false, skipPermissions: true,
    sandboxImage: 'localhost/fleetwright-session:latest', sandboxMemory: '1g', sandboxCpus: '1', sandboxPidsLimit: '64', sandboxExtraArgs: [], sandboxUserns: 'nomap',
    workdir: s.dir, maxSessions: 8,
  };
  // Eli's proxy, limiting, as the machine ran before its operator asked for a watch.
  assert.equal((await ensureEgress(s.cfg(base), 'fleet:eli@example.com')).ok, true);
  const registry = new Registry({ stateFile: path.join(s.dir, 'state.json'), spoolFile: path.join(s.dir, 'spool') });
  const live = `r3m${process.pid}-live`;
  const sams = `r3m${process.pid}-sam`;
  // One of Eli's sessions still running (its pane is live, so it is not
  // restored), one of Sam's, and one of Eli's to restore.
  assert.equal(tmux(['new-session', '-d', '-s', live, 'sleep 60']).status, 0);
  assert.equal(tmux(['new-session', '-d', '-s', sams, 'sleep 60']).status, 0);
  t.after(() => { tmux(['kill-session', '-t', live]); tmux(['kill-session', '-t', sams]); });
  registry.upsert(live, { status: 'running', cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000041', createdBy: 'fleet:eli@example.com', egress: 'allowlist', createdAt: 1 });
  registry.upsert(sams, { status: 'running', cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000042', createdBy: 'fleet:sam@example.com', egress: 'allowlist', createdAt: 2 });
  registry.upsert(`r3m${process.pid}-back`, { status: 'stopped', resumeOnBoot: true, cwd: s.dir, uuid: '00000000-0000-4000-8000-000000000043', createdBy: 'fleet:eli@example.com', createdAt: 3 });
  const sm = new SessionManager(/** @type {any} */ (s.cfg({ ...base, sandboxEgress: 'observe' })), registry, null);
  sm.capacity = /** @type {any} */ (() => ({ free: 8, why: null, bound: null, limit: 8, ceiling: 8 }));
  await sm.restore();
  await launched(s, `r3m${process.pid}-back`);
  assert.equal(registry.get(live)?.egress, 'observe', 'its way out is the watching proxy now');
  assert.equal(registry.get(sams)?.egress, 'allowlist', 'nobody else’s record is touched');
});

// WHAT A PHONE ALLOWED (protocol 31, src/core/egress-allowed.js) goes on the
// lists as the engines' hosts do: everybody's on every person's list, a
// person's on theirs alone, plain HTTP on the plain list, and a change is a
// reload of the running proxy, never a new one, so a session keeps every
// tunnel it holds (its Remote Control's among them). A site taken off stays
// off when a sign-in, which keeps an engine's hosts from what the list held,
// writes the list next.
test('sites a phone allowed reach the lists by scope and kind, each change is a reload, and a sign-in does not bring one back', async (t) => {
  const s = stubPodman(t);
  const cfg = s.cfg();
  const lines = (/** @type {string} */ who, /** @type {string} */ list) => readFileSync(path.join(cfg.stateDir, 'egress', ownerTag(who), 'lists', list), 'utf8').split('\n').filter(Boolean);
  /** Whether a person's list holds a site, whole: a line each, never a substring. @param {string} who @param {string} list @param {string} site */
  const onList = (who, list, site) => new Set(lines(who, list)).has(site);
  for (const who of ['eli@example.com', 'sam@example.com']) assert.equal((await ensureEgress(cfg, `fleet:${who}`)).ok, true);
  const asks = [
    { site: 'pypi.org', kind: 'https', scope: 'machine', email: 'eli@example.com' },
    { site: 'eli-only.example.com', kind: 'https', scope: 'me', email: 'eli@example.com' },
    { site: 'deb.debian.org', kind: 'http', scope: 'me', email: 'eli@example.com' },
  ];
  for (const a of asks) assert.equal((await changeAllowed(cfg, { ...a, op: 'add' })).ok, true);
  const before = s.calls().length;
  for (const who of ['eli@example.com', 'sam@example.com']) assert.equal((await ensureEgress(cfg, `fleet:${who}`)).ok, true);
  assert.ok(onList('eli@example.com', 'allow.list', 'pypi.org') && onList('sam@example.com', 'allow.list', 'pypi.org'), 'everybody’s is on every list');
  assert.ok(onList('eli@example.com', 'allow.list', 'eli-only.example.com'));
  assert.ok(!onList('sam@example.com', 'allow.list', 'eli-only.example.com'), 'a person’s own is on nobody else’s');
  assert.deepEqual(lines('eli@example.com', 'http.list'), ['deb.debian.org']);
  assert.deepEqual(lines('sam@example.com', 'http.list'), []);
  const changed = s.calls().slice(before);
  assert.equal(changed.filter((c) => c.startsWith('kill --signal HUP ')).length, 2, changed.join('\n'));
  assert.ok(!changed.some((c) => /^(rm|run|stop) /.test(c)), 'read again, never replaced');

  // Taken off: off the list at the next write, and a sign-in that keeps what
  // the list held (engine-signin.js) does not put it back.
  assert.equal((await changeAllowed(cfg, { ...asks[1], op: 'remove' })).ok, true);
  assert.equal((await ensureEgress(cfg, 'eli@example.com', { hosts: [], keep: true })).ok, true);
  assert.ok(!onList('eli@example.com', 'allow.list', 'eli-only.example.com'), lines('eli@example.com', 'allow.list').join(' '));
  assert.ok(onList('eli@example.com', 'allow.list', 'pypi.org'));
});

// THE MACHINE'S OWN NETWORK (protocol 33): one switch, a file beside every
// person's lists, read again in place; and a proxy from before the rule,
// kept where its image could not be built again, said as cannot tell.

test('the switch for this machine’s own network reaches every person’s proxy beside their lists, each change read again in place, never the probe’s', async (t) => {
  const s = stubPodman(t);
  const cfg = s.cfg();
  const said = (/** @type {string} */ who) => readFileSync(path.join(cfg.stateDir, 'egress', ownerTag(who), 'lists', 'lan'), 'utf8');
  for (const who of ['eli@example.com', 'sam@example.com']) assert.equal((await ensureEgress(cfg, `fleet:${who}`)).ok, true);
  assert.deepEqual([said('eli@example.com'), said('sam@example.com'), lanReport(cfg)], ['refuse\n', 'refuse\n', false]);
  assert.equal((await changeLan(cfg, { to: 'on' })).ok, true);
  const before = s.calls().length;
  for (const who of ['eli@example.com', 'sam@example.com']) assert.equal((await ensureEgress(cfg, `fleet:${who}`)).ok, true);
  assert.deepEqual([said('eli@example.com'), said('sam@example.com'), lanReport(cfg)], ['allow\n', 'allow\n', true]);
  const changed = s.calls().slice(before);
  assert.equal(changed.filter((c) => c.startsWith('kill --signal HUP ')).length, 2, changed.join('\n'));
  assert.ok(!changed.some((c) => /^(rm|run|stop) /.test(c)), 'read again, never replaced');
  // Nothing changed, nothing asked: the proxy said it holds the switch as written.
  const quiet = s.calls().length;
  assert.equal((await ensureEgress(cfg, 'fleet:eli@example.com')).ok, true);
  assert.deepEqual(s.calls().slice(quiet).filter((c) => c.startsWith('kill ')), []);
  // The probe's own people (machineAllowed: false) are refused it whatever the box says.
  assert.equal((await ensureEgress(cfg, 'fleet:probe@example.com', { machineAllowed: false })).ok, true);
  assert.equal(said('probe@example.com'), 'refuse\n');
  // Off again: written, and read again in place.
  assert.equal((await changeLan(cfg, { to: 'off' })).ok, true);
  const off = s.calls().length;
  assert.equal((await ensureEgress(cfg, 'fleet:eli@example.com')).ok, true);
  assert.equal(said('eli@example.com'), 'refuse\n');
  assert.deepEqual(s.calls().slice(off).filter((c) => /^(kill|rm|run) /.test(c)).map((c) => c.split(' ').slice(0, 3).join(' ')), ['kill --signal HUP']);
});

test('a proxy from before the rule, kept where its image could not be built again, is not replaced at every start and the machine says it cannot tell', async (t) => {
  const s = stubPodman(t, { lanBlind: true });
  const cfg = s.cfg();
  assert.equal((await ensureEgress(cfg, 'fleet:eli@example.com')).ok, true);
  assert.equal(lanUnaware(cfg).has(ownerTag('eli@example.com')), true);
  // Off is a claim it cannot keep while that proxy lets the network through.
  assert.equal(lanReport(cfg), null);
  const before = s.calls().length;
  assert.equal((await ensureEgress(cfg, 'fleet:eli@example.com')).ok, true);
  assert.deepEqual(s.calls().slice(before).filter((c) => /^(kill|rm|run) /.test(c)), [], 'its lists are what it holds: nothing to ask, nothing to replace');
  // Turned on, it is what that proxy does anyway, and is said.
  assert.equal((await changeLan(cfg, { to: 'on' })).ok, true);
  assert.equal(lanReport(cfg), true);
});
