// Where a session may reach, when the box says so.
//
// docs/security.md SEC-SESSION-4: egress from a session is OPEN by design
// today, and SEC-INJECT-2 says the fix is a default-deny egress through a
// named allowlist — and that it is not built. This is it, opt-in:
//
//   FLEETWRIGHT_SANDBOX_EGRESS=allowlist
//
// THE SHAPE, from docs/recommendations-review.md §3, and the precision it
// insists on: podman's `--internal` network is a ROUTING control, not a
// firewall. "IP forwarding is disabled on the bridge interface instead of
// setting up a firewall. No default route will be added to the container."
// A session on that network can reach exactly the other containers on it and
// nothing else. One of those is a proxy container that also sits on the
// default network, so it is the only path out — and the allowlist lives in
// the proxy, because the network cannot express one.
//
// ONE INTERNAL NETWORK PER PERSON, not one per box (docs/security.md G9).
// "Exactly the other containers on it" was the problem: every allowlisted
// session on a box joined one `agent-egress`, so anybody's session could open
// a connection to any port anybody else's was listening on — a dev server, a
// debugger, an MCP server bound to 0.0.0.0 — which the open default never
// allowed, because there each container has a network namespace of its own.
// Now a session joins `agent-egress-<ownerTag>`, keyed exactly as the
// person's download cache is (accounts.js ownerTag), and the only other
// container on it is that person's own proxy (below), which also sits on the
// default network. Sessions of the same person share theirs, which is no more
// than their own /work already allows.
//
// ONE PROXY PER PERSON TOO (protocol 25, docs/security.md G entry for
// per-owner proxies). A person who runs Codex needs chatgpt.com and
// auth.openai.com allowed, and one who runs OpenCode on a key needs that
// provider's host (protocol/engines.js hostsFor). One proxy for the box
// would have opened those to everybody's sessions the moment anybody used
// an engine. So each person has `agent-egress-proxy-<ownerTag>`, on their own
// network and the default one, reading its own list under
// `egress/<ownerTag>/`: the required hosts, the working set, the box's
// FLEETWRIGHT_SANDBOX_EGRESS_ALLOW, and the hosts of the engines that
// person's sessions here run. Replacing one person's proxy, because their
// list changed, touches nobody else's tunnels. A proxy per person rather than
// per session, because a session's own proxy would need a network of its own
// too (DECISIONS.md, decision 4).
//
// THE PROXY DOES NOT JOIN THEM UP. A session's only route is its own subnet,
// and it holds no CAP_NET_ADMIN to add one through the proxy; the other side
// has no route back either. The proxy is started with forwarding off in its
// own namespace, said explicitly because a new namespace can inherit the
// host's setting and a podman host has it on. And it lets through hostnames
// on its list and never an address, so a CONNECT to another network's address
// is refused like any other name that is not on the list; and a listed name
// that answers an address on any egress network, podman's own or loopback is
// refused as well (sandbox/egress/proxy.mjs, egressSpan below).
//
// IPv6 IS LEFT ON, AND MEASURED, NOT TURNED OFF. The networks have no IPv6
// subnet, but netavark turns off only autoconf on a container's interface
// (netavark src/network/sysctl.rs, disable_ipv6_autoconf), so it keeps a
// link-local fe80:: address, over which the other end of the network is on
// its link with no route and no gateway: under rootful podman, this machine.
// Turning IPv6 off with a `--sysctl` here was weighed and not done, because
// no one setting is right on every box: `net.ipv6.conf.all.disable_ipv6`
// turns off every interface there is, loopback included (the kernel's
// addrconf_disable_change), so `::1`, which dev servers bind, goes with it;
// `default` reaches only interfaces made after it is set; and `eth0` exists
// at that moment only when podman sets up the network before the runtime
// applies the sysctls, which podman 5.7 does only in the host user
// namespace (needPostConfigureNetNS), and a session runs with
// `--userns=nomap`. A kernel booted without IPv6 has none of those paths,
// and the runtime refuses a container that names one. So the probe reads a
// session's IPv6 addresses and tries a route out over IPv6
// (egress-probe.js), and says what it found rather than this file claiming it.
//
// THE SHARED PROXY FROM BEFORE, `agent-egress-proxy`, sat on every person's
// network at the address their sessions were told, which is the address a
// person's own proxy now takes. So when a person's own proxy is first
// started, the shared one is taken off that person's network (`podman
// network disconnect`), which touches no other person's tunnels, and their
// own one takes the address. Nothing here removes the shared container: once
// it is on no person's network it carries nothing, and `podman rm -f
// agent-egress-proxy` clears it.
//
// THE SUBNETS. FLEETWRIGHT_SANDBOX_EGRESS_SUBNET used to be the one network's
// subnet. It is now the FIRST person's: each network gets a subnet that size,
// counted upward from it, and the first that podman agrees is free — podman
// refuses one that overlaps any network it knows or any route on the host, so
// a refusal is the collision check and the next candidate is tried. The
// choice is recorded nowhere but podman: a person's network, once it exists,
// is read back with `podman network inspect`, and their proxy is always the
// second address of whatever subnet it has. Every candidate is kept inside
// the private ranges, which are the only clients the proxy answers.
//
// A BOX THAT ALREADY HAS `agent-egress` keeps it and stops using it: no new
// session joins it, and nothing here removes it, because sessions started
// before this change may still be on it. Its subnet is the default's first
// candidate, so podman refuses that one and the first person gets the next.
// The shared proxy from before keeps its leg on the old network, so those
// sessions keep their way out until they restart onto their own.
// `podman network rm agent-egress` once nothing is on it.
//
// THE PROXY IS FLEETWRIGHT'S OWN, sandbox/egress/proxy.mjs, on Alpine's Node
// with nothing else in its image. It answers CONNECT to port 443 for a host on
// the person's allow.list, matched exactly, and plain HTTP only for a host on
// their http.list, which FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP fills and is
// empty unless a box sets it; everything else is a 403 and a JSON line on its
// stdout. It replaced tinyproxy, whose `ConnectPort 443` limited CONNECT and
// nothing else, so a plain GET to any listed site went through, and which had
// to start as root and keep SETUID and SETGID to become nobody; this one
// starts as 65534 and holds no capability at all (proxyRunArgs). A CONNECT
// proxy does not terminate TLS, so no CA bundle enters the container; the
// session needs HTTPS_PROXY and nothing else — Claude Code "respects standard
// proxy environment variables" and needs NODE_EXTRA_CA_CERTS only for
// TLS-inspection proxies, which this is not. SOCKS is unsupported by the CLI,
// which is why the proxy is HTTP.
//
// WHAT THE LIST CANNOT OMIT, from Claude Code's network page: api.anthropic.com
// for every request, and platform.claude.com for "OAuth token exchange,
// refresh, and revocation" — an allowlist without it breaks the idle-box
// renewal keepalive.js exists for, not sign-in. claude.ai and claude.com are
// the sign-in itself. Those four are REQUIRED and cannot be configured away.
//
// WHAT IS ADDED BY DEFAULT is a coding agent's working set — GitHub and the
// npm registry — because a session that cannot clone or install is a session
// that cannot do the work it was started for, and refusing those by default
// would make the feature one nobody turns on. FLEETWRIGHT_SANDBOX_EGRESS_ALLOW
// extends it; nothing removes the required four.
//
// MEASURED BY THE PROBE, IN CI AND ON A BOX THAT ASKS (egress-probe.js).
// `fleetwright doctor --egress` makes two throwaway people through this file,
// with their networks and proxies, and checks from a container on each what
// the paragraphs above claim: a site off the list refused, one on it reached,
// plain HTTP refused, no route around the proxy, no names resolved, no
// network capability in a session and none at all in the proxy, one person
// unable to reach the other's session or to be let through to it by their
// own proxy. CI runs the same probe on rootless Podman on every pull
// request that changes it or what it runs on: these files, config.js and the
// argument, user-namespace, podman and account code they call
// (scripts/egress-smoke.mjs, .github/workflows/sandbox.yml).
// What it cannot show is a real person's session: `claude` signing in and
// answering through the proxy, and Remote Control opening, are seen on a box
// (docs/egress.md); security.md SEC-INJECT-2 stays marked until they have
// been. For the per-person lists, one person's Codex session reaching
// chatgpt.com while the other's proxy refuses it is seen there too.
//
// OBSERVE IS THE SAME PROXY, WATCHING (round 3, docs/egress.md). Under
// `FLEETWRIGHT_SANDBOX_EGRESS=observe` every session goes through its
// person's proxy exactly as under the allowlist (proxied), on the same
// network with the same lists, and the proxy is told AGENT_EGRESS_MODE=observe:
// it refuses nothing for a list and writes down what a list would have
// refused. The addresses it never connects to stay refused, so a watched
// session reaches less than an open one. Switching a machine from observe to
// allowlist applies the same lists unchanged. The proxy writes down what both
// modes are asked for, and egress-seen.js reads it.
//
// THE LISTS ARE A DIRECTORY, AND A CHANGE IS A RELOAD (round 3). Each
// person's two lists live in `egress/<tag>/lists/`, written to a new file and
// renamed over the old, and the directory, not each file, is mounted into
// the proxy: a file mount keeps pointing at the inode it was made with, so a
// renamed list would never reach it. A changed list is no longer a new proxy.
// The hub sends the running proxy SIGHUP, and it reads both lists again and
// says so with the lists' digest; tunnels that are still allowed keep going,
// where before every one of the person's tunnels dropped (Remote Control's
// among them) whenever an engine's sites were added. A proxy from before,
// which has no handler and as PID 1 ignores the signal, says nothing, and is
// replaced as it was before. The container's label is a digest of what only
// a new container can change: the egress subnets, the mode and the lists'
// layout.
//
// AND THE MACHINE'S OWN NETWORK IS A THIRD FILE THERE (protocol 33). The
// proxy refuses the box's LAN, carrier-grade NAT and IPv6 unique local
// addresses unless the file `lan` says `allow`, which it does only when the
// box's admin turned "Sessions may reach this network" on from their phone
// (egress-allowed.js readLan). Written with the lists, read again on the
// same SIGHUP, and said back in the proxy's start and reload lines as `lan`
// beside the lists' digest, which is how this file knows a proxy has it. A
// proxy that says no `lan` is from before the rule, and lets that network
// through whatever the switch says: it is replaced like any proxy on an old
// image, and where the image could not be built again it is kept, its lists
// still reloaded, and the machine reports the switch as cannot tell
// (lanUnaware) rather than as off.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { ownerTag } from './accounts.js';
import { podman, podmanAsync } from './podman.js';
import { hostOs } from './platform.js';
import { allowedFor, readLan } from './egress-allowed.js';
import { API_PROVIDERS, ENGINE_HOSTS } from '../fleet/protocol/engines.js';

/**
 * Every host any engine or API provider reaches (protocol/engines.js), which
 * is all a sign-in keeps of a person's list (ensureEgressNow, `keep`).
 */
const ENGINE_REACH = new Set([
  ...Object.values(ENGINE_HOSTS).flat(),
  ...Object.values(API_PROVIDERS).flatMap((p) => p.hosts),
]);

/** Every person's internal network is this and their ownerTag. Each is created
 * once and never removed by this code. */
const NETWORK_PREFIX = 'agent-egress-';
/** The one shared proxy of a box from before protocol 25 (THE SHARED PROXY FROM BEFORE, above). Each person's is this, a hyphen and their tag. */
export const PROXY_CONTAINER = 'agent-egress-proxy';

/** One person's proxy: on their internal network and the default one. @param {string|null} owner */
export function proxyContainerFor(owner) {
  return `${PROXY_CONTAINER}-${ownerTag(owner)}`;
}
/** Where the proxy listens, inside the internal networks. */
export const PROXY_PORT = 3128;
/** The first person's subnet, and the size of everybody's: the proxy's address
 * on each network is fixed by it, so no session depends on name resolution to
 * find its only way out. */
export const DEFAULT_SUBNET = '10.89.201.0/24';
/** How many subnets are tried, counting up, before a box says it has none
 * free: enough for every person a box serves and the networks it already has. */
const SUBNET_TRIES = 64;
/** The ranges every person's subnet is kept inside, and whose clients the proxy answers. */
const PRIVATE_RANGES = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]];
/** The label the proxy container carries, naming what only a new container
 * can change: the egress subnets, the mode and the lists' layout (round 3).
 * The lists themselves are reloaded in place (ensureEgressNow). */
export const CONFIG_LABEL = 'agent-egress-config';
/** The label naming the mode a proxy was started in, so a change of mode is
 * known as one (ensureEgressNow `modeChanged`). */
export const MODE_LABEL = 'agent-egress-mode';
/** Where a person's lists are mounted from, under egress/<tag>/, and where the
 * proxy reads them (sandbox/egress/proxy.mjs LISTS). Round 3's layout: a
 * directory, so a list renamed into it reaches a running proxy. */
export const LISTS_DIR = 'lists';
/** The layout, in the label, so a proxy from before the directory is replaced once. */
const LISTS_LAYOUT = 2;

/** Hosts the CLI cannot work without. Never configurable away. */
export const REQUIRED_HOSTS = Object.freeze([
  'api.anthropic.com',
  'platform.claude.com',
  'claude.ai',
  'claude.com',
]);

/** A coding agent's working set. Extended by FLEETWRIGHT_SANDBOX_EGRESS_ALLOW. */
export const DEFAULT_HOSTS = Object.freeze([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'registry.npmjs.org',
]);

const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/**
 * @typedef {{ network?: string, proxy?: string }} EgressRoute
 *   the internal network a session joins, and its proxy's `address:port`
 *   there: both set by ensureEgress under an allowlist, neither when open
 */

/** @param {string} ip */
const ipToInt = (ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
/** @param {number} n */
const intToIp = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

/**
 * A subnet as its first address and its size, aligned to that size.
 * @param {string} subnet
 */
function parseSubnet(subnet) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(String(subnet).trim());
  const prefix = Number(m?.[5]);
  if (!m || m.slice(1, 5).some((o) => Number(o) > 255) || prefix < 8 || prefix > 30) {
    throw new Error(`not a usable egress subnet: ${subnet}`);
  }
  const size = 2 ** (32 - prefix);
  return { start: Math.floor(ipToInt(`${m[1]}.${m[2]}.${m[3]}.${m[4]}`) / size) * size, size, prefix };
}

/**
 * The proxy's address on an internal network: the second host of the subnet,
 * because netavark keeps the first for the gateway.
 * @param {string} subnet
 */
export function proxyAddress(subnet) {
  return intToIp(parseSubnet(subnet).start + 2);
}

/**
 * THE PROXY'S HARDWARE ADDRESS ON A PERSON'S NETWORK, the same every time it
 * is started there: `02:46:` and the four bytes of its address, a locally
 * administered unicast address (the second bit of the first byte set, the
 * first clear), as Docker once derived one from an IP for the same reason.
 * A running session keeps the proxy's MAC in its neighbour table, and
 * nothing tells it when the proxy is replaced (a change of mode, a new
 * image, a proxy that did not answer a reload). With podman's random MAC
 * the new proxy answered on the same address and the session went on
 * sending to the old one, which no longer exists, until its entry aged out:
 * measured on podman 4.9.3, every connection from a running container timed
 * out for 40 s after a replacement, and a container started afterwards was
 * fine. On the same MAC the replacement is invisible to it.
 * @param {string} ip  an IPv4 address
 */
export function proxyMac(ip) {
  return ['02', '46', ...ip.split('.').map((o) => Number(o).toString(16).padStart(2, '0'))].join(':');
}

/**
 * The internal network one person's sessions join.
 * @param {string|null} owner  an actor (`fleet:<email>`) or an email
 */
export function egressNetworkFor(owner) {
  return `${NETWORK_PREFIX}${ownerTag(owner)}`;
}

/**
 * The i-th candidate subnet counted up from the configured one, or null once
 * the count leaves the private ranges the proxy answers.
 * @param {string} first @param {number} i
 */
function candidateSubnet(first, i) {
  const { start, size, prefix } = parseSubnet(first);
  const at = start + i * size;
  const inside = PRIVATE_RANGES.some(([base, bits]) => {
    const lo = ipToInt(String(base));
    return at >= lo && at + size <= lo + 2 ** (32 - Number(bits));
  });
  return inside ? `${intToIp(at)}/${prefix}` : null;
}

/**
 * Every host a session may reach: the required four, the working set,
 * whatever the box added, and `more`, the hosts of the engines its owner's
 * sessions run — validated as hostnames, deduplicated, sorted so the config
 * hashes the same whatever order somebody typed them in.
 *
 * @param {{ sandboxEgressAllow?: string[] }} cfg
 * @param {readonly string[]} [more]
 * @returns {{ hosts: string[], refused: string[] }}
 */
export function allowlistFor(cfg, more = []) {
  return hostnames([...REQUIRED_HOSTS, ...DEFAULT_HOSTS, ...(cfg.sandboxEgressAllow ?? []), ...more]);
}

/**
 * The sites a session may reach over plain HTTP as well:
 * FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP, and nothing by default, validated as
 * allowlistFor validates. Owner decision Q2 of the proxy round: a box whose
 * sessions fetch Debian's packages from `http://deb.debian.org`, as
 * `debian:13-slim` does, lists it here; every other box refuses plain HTTP.
 *
 * @param {{ sandboxEgressAllowHttp?: string[] }} cfg
 * @returns {{ hosts: string[], refused: string[] }}
 */
export function plainHttpFor(cfg) {
  return hostnames(cfg.sandboxEgressAllowHttp ?? []);
}

/**
 * Names as the proxy's lists hold them: lowercased, validated as hostnames,
 * deduplicated and sorted, so a list hashes the same whatever order
 * somebody typed it in; and the ones that are not hostnames, to be warned of.
 * @param {readonly unknown[]} names
 */
function hostnames(names) {
  /** @type {string[]} */
  const refused = [];
  const set = new Set();
  for (const raw of names) {
    const host = String(raw).trim().toLowerCase();
    if (!host) continue;
    if (!HOST_RE.test(host)) {
      refused.push(host);
      continue;
    }
    set.add(host);
  }
  return { hosts: [...set].sort(), refused };
}

/**
 * One of the proxy's lists as it reads it (sandbox/egress/proxy.mjs
 * readList): a host per line, and nothing else. EXACT NAMES, matched whole by
 * the proxy, where tinyproxy's filter was a file of regexes that had to be
 * anchored and escaped by hand to mean the same.
 *
 * @param {string[]} hosts
 */
export function listText(hosts) {
  return hosts.map((h) => `${h}\n`).join('');
}

/**
 * The addresses every person's subnet is taken from, as the proxy is told
 * them (AGENT_EGRESS_REFUSE): from the first candidate subnet to the end of
 * the last one candidateSubnet allows, counted up from the configured first
 * subnet, DEFAULT_SUBNET unless the box sets another. A listed name that
 * answers one of these is refused, so no list reaches a session of anybody's
 * (owner decision Q2 of the proxy round). '' when the setting is not a subnet,
 * which ensureOwnerNetwork has already refused.
 *
 * @param {{ sandboxEgressSubnet?: string }} cfg
 */
export function egressSpan(cfg) {
  const first = cfg.sandboxEgressSubnet || DEFAULT_SUBNET;
  let last = '';
  try {
    for (let i = 0; i < SUBNET_TRIES; i++) {
      const subnet = candidateSubnet(first, i);
      if (!subnet) break;
      last = subnet;
    }
  } catch {
    return '';
  }
  if (!last) return '';
  const end = parseSubnet(last);
  return `${intToIp(parseSubnet(first).start)}-${intToIp(end.start + end.size - 1)}`;
}

/**
 * Whether this box's sessions go through their person's proxy: under the
 * allowlist, and under observe, which is the same proxy watching (header).
 * Everything that puts a session on its person's network and proxy asks
 * this, never `=== 'allowlist'`, so the two modes cannot drift apart.
 *
 * @param {{ sandboxEgress?: string }} cfg
 */
export function proxied(cfg) {
  return cfg.sandboxEgress === 'allowlist' || cfg.sandboxEgress === 'observe';
}

/**
 * What this box says its sessions start with on the internet, in the words
 * of protocol/egress.js: the mode config.js resolveEgress applied, or `none`
 * where there is no container to limit, which is the sandbox off or a Mac
 * (the same test http.js uncontained makes for `platform`). The machine's
 * health and every session's record say it from here, so the two cannot
 * disagree about a session started now.
 *
 * @param {{ sandbox?: boolean, sandboxEgress?: string }} cfg
 * @param {'linux'|'darwin'} [os]
 * @returns {'allowlist'|'observe'|'open'|'none'}
 */
export function egressFact(cfg, os = hostOs()) {
  if (os === 'darwin' || cfg.sandbox !== true) return 'none';
  return cfg.sandboxEgress === 'allowlist' || cfg.sandboxEgress === 'observe' ? cfg.sandboxEgress : 'open';
}

/**
 * The network a session joins and the environment it gets, so every HTTPS
 * client in it goes through its owner's proxy. `NO_PROXY` keeps loopback
 * direct, which is where nothing listens in a session anyway; the CLI never
 * sends loopback through a proxy on its own account (its network page says
 * so), and other tools in the session should not either.
 *
 * The route is what ensureEgress returned for the session's owner, because
 * only podman knows which subnet that person's network got. Without one an
 * allowlisted launch THROWS: there is no network a session could be put on
 * that would not be either nobody's way out or somebody else's.
 *
 * @param {{ sandboxEgress?: string }} cfg
 * @param {EgressRoute|null} [route]
 * @returns {string[]}  `podman run` arguments, empty when egress is open
 */
export function egressArgs(cfg, route = null) {
  if (!proxied(cfg)) return [];
  if (!route?.network || !route.proxy) throw new Error('a session behind the proxy needs the route ensureEgress gave its owner');
  const proxy = `http://${route.proxy}`;
  return [
    '--network', route.network,
    '-e', `HTTPS_PROXY=${proxy}`,
    '-e', `HTTP_PROXY=${proxy}`,
    '-e', `https_proxy=${proxy}`,
    '-e', `http_proxy=${proxy}`,
    '-e', 'NO_PROXY=localhost,127.0.0.1,::1',
    '-e', 'no_proxy=localhost,127.0.0.1,::1',
  ];
}

/**
 * EVERYTHING ON A SESSION'S LINE THAT DECIDES WHERE IT CAN REACH: its way out
 * (egressArgs) and the box's FLEETWRIGHT_SANDBOX_ARGS, which come after it and
 * can add a network, an address, a capability or a published port. One list,
 * built here for the session's line (claude.js sandboxArgv) and for the
 * egress probe's (egress-probe.js probeRunArgs), so what the probe measures
 * is what a session gets: it ran without the box's arguments, and measured a
 * container no session was (review of R1-H).
 *
 * @param {{ sandboxEgress?: string, sandboxExtraArgs?: readonly string[] }} cfg
 * @param {EgressRoute|null} [route]
 * @returns {string[]}
 */
export function sessionReachArgs(cfg, route = null) {
  return [...egressArgs(cfg, route), ...(cfg.sandboxExtraArgs ?? [])];
}

/**
 * Make the owner's network and their proxy exist, with their list, before a
 * session is put on them, and say where that session's way out is.
 *
 * THE OWNER'S LIST is the box's (allowlistFor) and `hosts`: what the caller
 * says that owner's sessions here run (protocol/engines.js hostsFor, over
 * the engines of their sessions on the box and the one about to start).
 * With `keep`, the hosts their proxy already lets through are kept as well,
 * for a caller that knows what it needs and not what the owner's running
 * sessions do: an engine's sign-in, which must not take a running session's
 * provider off the list it was started with.
 *
 * Idempotent and cheap when nothing changed: an existing network is read
 * back as it is, and a running proxy whose config label matches is left
 * running. A changed list replaces that one person's proxy, which drops
 * their live CONNECT tunnels for a second and nobody else's, and is the
 * honest cost of changing what they may reach.
 *
 * NEVER TOUCHES A SESSION VOLUME, so it carries no --userns: the proxy is the
 * box's, not a session's, and it reads a config file the service user wrote.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string|null} [owner]  whose session this is: an actor or an email
 * @param {{ hosts?: readonly string[]|(() => readonly string[]), keep?: boolean, machineAllowed?: boolean }} [also]
 *   `hosts` may be a function, called when this person's turn comes (ensureEgressNow);
 *   `machineAllowed: false` leaves out the sites a phone allowed for everybody
 *   here, and the machine's own network with them (refused, whatever its
 *   switch), for the probe's own people, whose lists are the same on every box
 * @returns {Promise<EgressRoute & { ok: boolean, message?: string, hosts?: string[], modeChanged?: boolean }>}
 *   `modeChanged` when this replaced a proxy started in the other mode, whose
 *   person's running sessions now go through this one (sessions.js says so on
 *   their records)
 */
export async function ensureEgress(cfg, owner = null, also = {}) {
  if (!proxied(cfg)) return { ok: true };
  // ONE AT A TIME FOR ONE PERSON. Two first starts of theirs at once both
  // found no proxy and both ran `podman run --name` for it, and the second
  // was refused for a name in use; two with different lists would replace
  // each other's. Each waits for the one before it, and then finds its work
  // done or does what is left. Other people's go on beside it.
  const key = `${cfg.stateDir}\n${ownerTag(owner)}`;
  const before = ensuring.get(key) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(() => ensureEgressNow(cfg, owner, also));
  ensuring.set(key, mine);
  try {
    return await mine;
  } finally {
    if (ensuring.get(key) === mine) ensuring.delete(key);
  }
}

/** Each person's ensureEgress under way, by state directory and tag (ensureEgress). @type {Map<string, Promise<unknown>>} */
const ensuring = new Map();

/**
 * ensureEgress's work for one person, once nothing else is doing it for them.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string|null} owner
 * @param {{ hosts?: readonly string[]|(() => readonly string[]), keep?: boolean, machineAllowed?: boolean }} also
 * @returns {Promise<EgressRoute & { ok: boolean, message?: string, hosts?: string[] }>}
 */
async function ensureEgressNow(cfg, owner, { hosts: given = [], keep = false, machineAllowed = true }) {
  // WORKED OUT NOW, AT THIS PERSON'S TURN, when the caller gave a way to
  // work it out: a list made before the wait would leave out a sign-in or a
  // session of theirs that began while this one queued.
  /** @type {readonly string[]} */
  let more;
  try {
    more = typeof given === 'function' ? given() : given;
  } catch (e) {
    // Answered as every other failure here is, never thrown into the caller.
    return { ok: false, message: `could not work out which hosts this person's sessions reach: ${/** @type {Error} */ (e).message}` };
  }
  const tag = ownerTag(owner);
  const dir = path.join(cfg.stateDir, 'egress', tag);
  const listsDir = path.join(dir, LISTS_DIR);
  // A SIGN-IN KEEPS ONLY AN ENGINE'S HOSTS from what the list held: it knows
  // nothing of the person's running sessions, and must not take a provider
  // off; but a site a phone stopped allowing (egress-allowed.js) must not
  // come back because a sign-in read the old list.
  const kept = keep ? hostsIn(dir).filter((h) => ENGINE_REACH.has(h)) : [];
  // AND WHAT A PHONE ALLOWED (protocol 31): for everybody here, and for this
  // person, by kind. A record that cannot be read adds nothing.
  const phone = allowedFor(cfg, tag, { machine: machineAllowed });
  const { hosts, refused } = allowlistFor(cfg, [...more, ...kept, ...phone.https]);
  for (const r of refused) log.warn(`egress: ignoring "${r}" in FLEETWRIGHT_SANDBOX_EGRESS_ALLOW — not a hostname`);
  const plain = plainHttpFor(cfg);
  for (const r of plain.refused) log.warn(`egress: ignoring "${r}" in FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP — not a hostname`);
  const http = { hosts: [...new Set([...plain.hosts, ...phone.http])].sort() };
  // AND WHETHER IT MAY REACH THIS MACHINE'S OWN NETWORK (protocol 33): only
  // where the box's admin said so. A record that cannot be read refuses it.
  const lan = machineAllowed && readLan(cfg) === true;
  const mode = /** @type {'allowlist'|'observe'} */ (cfg.sandboxEgress);

  // This person's network, once.
  const own = ensureOwnerNetwork(cfg, egressNetworkFor(owner));
  if (!own.ok) return own;
  const leg = { network: own.network, ip: proxyAddress(own.subnet) };
  const route = { network: leg.network, proxy: `${leg.ip}:${PROXY_PORT}` };
  const container = proxyContainerFor(owner);

  // Their lists on disk, the digest of the two as the proxy says it
  // (listsDigest), and the label their container carries: what only a new
  // container changes, the subnets it refuses, its mode and the lists'
  // layout. A change of label is a new proxy; a change of lists is a reload.
  const allowText = listText(hosts);
  const httpText = listText(http.hosts);
  const lists = listsDigest(allowText, httpText);
  const span = egressSpan(cfg);
  const digest = createHash('sha256').update(span).update('\n--\n').update(mode).update('\n--\n').update(`LISTS_LAYOUT=${LISTS_LAYOUT}`).digest('hex').slice(0, 16);
  try {
    // Readable by anybody: the proxy reads them as 65534, which owns
    // nothing, and under rootless podman the service account that wrote
    // them is container root. Nothing here is secret: it is a list of
    // public hostnames.
    mkdirSync(listsDir, { recursive: true, mode: 0o755 });
    writeList(path.join(listsDir, 'allow.list'), allowText);
    writeList(path.join(listsDir, 'http.list'), httpText);
    writeList(path.join(listsDir, 'lan'), lan ? 'allow\n' : 'refuse\n');
    // The lists' place before round 3, and tinyproxy's config from before
    // the proxy was Fleetwright's own: nothing reads either now, and nothing
    // should find them and think so. hostsIn has already read the old list.
    for (const old of ['allow.list', 'http.list', 'tinyproxy.conf']) rmSync(path.join(dir, old), { force: true });
  } catch (e) {
    return { ok: false, message: `could not write the egress config under ${dir}: ${/** @type {Error} */ (e).message}` };
  }

  // Their proxy, if it is already the one this config describes, on the
  // image this box would start it from now.
  //
  // THE IMAGE TOO, NOT ONLY RUNNING AND THE LABEL. A proxy started from an
  // image that has since been built again (sandbox/egress/Containerfile
  // changed, ensureProxyImage) was kept for as long as it ran, which under
  // `unless-stopped` is until the box restarts, and the rebuild never
  // happened at all, because it was asked for only when a proxy had to be
  // started. So the image is made current first, and a running proxy on
  // another image is replaced. One that is running while the image cannot be
  // had or its id cannot be read is kept, as it was before.
  const seen = podman(cfg, ['container', 'inspect', '--format', PROXY_NOW, container]);
  const [running = '', label = '', ranImage = '', ranId = '', ranMode = ''] = seen.stdout.trim().split('|');
  const listed = seen.status === 0 && running === 'true' && label === digest;
  const image = await ensureProxyImage(cfg);
  if (listed && (!image.ok || !image.id || image.id === ranImage)) {
    // THE SAME PROXY; ARE ITS LISTS? Read from what it last said, or asked
    // with SIGHUP and answered within RELOAD_MS; a proxy that does not
    // answer is from before the reload, and is replaced as it always was.
    const id = ranId || container;
    if (holds(cfg, tag, heldLists(cfg, id, tag), lists, lan)) return { ok: true, ...route, hosts };
    if (await reloadLists(cfg, id, tag, lists, lan)) {
      log.info(`egress: the list for ${leg.network} changed — its proxy read it again, and kept its tunnels`);
      return { ok: true, ...route, hosts };
    }
    log.info(`egress: the list for ${leg.network} changed and its proxy did not read it again — replacing it`);
  }
  if (!image.ok) return image;
  if (seen.status === 0) {
    if (!listed || image.id === ranImage) {
      // (the case where the lists alone changed was logged above)
      log.info(listed
        ? `egress: the proxy for ${leg.network} is being replaced`
        : label === digest
          ? `egress: the proxy for ${leg.network} is not running — starting it again`
          : `egress: the proxy for ${leg.network} was started for another mode, subnets or layout (${label || 'none'} → ${digest}) — replacing it`);
    } else {
      log.info(`egress: the proxy for ${leg.network} runs an image from before (${ranImage.slice(0, 12) || 'none'} → ${image.id.slice(0, 12)}) — replacing it`);
    }
    await removeProxy(cfg, tag, container);
  } else if (!own.made) {
    // THE SHARED PROXY OFF THIS PERSON'S NETWORK, so their own takes the
    // address (header). It says so when it was not on it, or is not there.
    // Not asked of a network this call has just made, which nothing from
    // before can be on: the probe's people are made that way, and the probe
    // names no container it did not create (egress-probe.js).
    podman(cfg, ['network', 'disconnect', '-f', leg.network, PROXY_CONTAINER]);
  }
  const run = () => podman(cfg, [
    'run', '-d', '--name', container,
    '--label', `${CONFIG_LABEL}=${digest}`,
    '--label', `${MODE_LABEL}=${mode}`,
    '--restart', 'unless-stopped',
    ...proxyRunArgs(cfg, owner, leg.ip),
  ]);
  let started = run();
  // THE NAME IN USE: another process for this person (another hub, or one
  // from before this one restarted) started it first. Theirs is kept when
  // it is the one this config describes; otherwise it goes, and this one is
  // started in its place.
  if (started.status !== 0 && /already in use/i.test(started.stderr)) {
    const now = podman(cfg, ['container', 'inspect', '--format', PROXY_NOW, container]);
    const [nowRunning, nowLabel, nowImage] = now.stdout.trim().split('|');
    if (now.status === 0 && nowRunning === 'true' && nowLabel === digest && (!image.id || nowImage === image.id)) return { ok: true, ...route, hosts };
    podman(cfg, ['rm', '-f', container]);
    started = run();
  }
  if (started.status !== 0) {
    return { ok: false, message: `could not start the egress proxy for ${leg.network}: ${started.stderr.trim().slice(0, 300)}` };
  }
  // STARTED IS NOT UP. `podman run -d` answers once the process is started,
  // and a proxy that dies a moment later still answered 0: on rootless
  // podman 5.7 both of the CI probe's proxies were reported up here and found
  // exited, restarted once, a few seconds after, and every session on such a
  // network starts with no way out at all. So the launch fails here, closed
  // and with the proxy's own words, rather than after it.
  //
  // WATCHED BY THE ID `podman run -d` PRINTED, not by its name. Two hubs of
  // one person's (two boxes' services on one account, or one restarting)
  // can each replace the container under that name, and by name this one
  // read, and on a failure stopped, the other's proxy. A podman that printed
  // no id is watched by name, as before.
  const id = /^[0-9a-f]{12,64}$/.test(started.stdout.trim()) ? started.stdout.trim() : container;
  const stayed = await proxyStayedUp(cfg, id);
  if (!stayed.ok) {
    // Stopped, not removed: what it said stays readable (`podman logs` with
    // its name), and `unless-stopped` no longer starts it over and over. The
    // next launch for this person replaces it. `fleetwright doctor --egress`
    // does not read it: the probe looks only at proxies of its own.
    podman(cfg, ['stop', '-t', '0', id], { timeout: 30_000 });
    return { ok: false, message: `the egress proxy for ${leg.network} did not stay up: ${stayed.why}` };
  }
  // WHAT IT SAID WHEN IT STARTED. This release's proxy says a start line
  // with its mode and its lists; one from before says only that it is
  // listening, which is a machine that could not build this release's image
  // (ensureProxyImage keeps the old one). Under the allowlist that proxy
  // still limits exactly as before, and only records nothing, which the
  // machine reports (`recording: false`). Under observe it would limit
  // where the operator asked for a watch, so the launch is refused, in words
  // that say why.
  if (stayed.start) {
    notRecording(cfg).delete(tag);
    held.set(id, { digest: stayed.start.digest, lan: stayed.start.lan });
    holds(cfg, tag, stayed.start, stayed.start.digest, lan);
  } else {
    held.set(id, { digest: lists, lan: null });
    if (stayed.listening) {
      notRecording(cfg).add(tag);
      lanUnaware(cfg).add(tag);
      if (mode === 'observe') {
        podman(cfg, ['stop', '-t', '0', id], { timeout: 30_000 });
        const why = lastBuildFailure.get(`${cfg.podmanBin}\n${cfg.sandboxEgressImage}`) ?? 'its image was not built again here';
        return { ok: false, message: `the egress proxy on this machine is from an earlier release and cannot watch: ${why}` };
      }
    }
  }
  log.info(`egress: proxy ${container} up on ${leg.network} at ${leg.ip}, ${mode === 'observe' ? 'watching' : `${hosts.length} hosts allowed`}`);
  const modeChanged = seen.status === 0 && (ranMode === 'allowlist' || ranMode === 'observe') && ranMode !== mode;
  return { ok: true, ...route, hosts, ...(modeChanged ? { modeChanged: true } : {}) };
}

/**
 * One list on disk, if it is not already what it should say: written to a
 * file beside it and renamed over it, so the proxy reading the directory
 * (header) sees the old list or the new one and never half of one.
 * @param {string} file @param {string} text
 */
function writeList(file, text) {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
  const next = path.join(path.dirname(file), `.${path.basename(file)}.new`);
  writeFileSync(next, text, { mode: 0o644 });
  renameSync(next, file);
}

/**
 * The digest of a person's two lists as their proxy says it in its start
 * and reload lines (sandbox/egress/proxy.mjs listsDigest, the same three
 * steps; test/egress.test.js holds the two to each other).
 * @param {string} allowText @param {string} httpText
 */
export function listsDigest(allowText, httpText) {
  return createHash('sha256').update(allowText).update('\n--\n').update(httpText).digest('hex').slice(0, 16);
}

/**
 * The lists each running proxy last said it holds, by container id, as this
 * hub saw it start or reload them, and whether it lets the machine's own
 * network through (`lan`, null from a proxy from before that rule). In
 * memory: a hub that restarts reads the proxy's log once (heldLists).
 * @type {Map<string, { digest: string, lan: boolean|null }>}
 */
const held = new Map();

/**
 * By state directory, the people whose proxy is from before the rule on the
 * machine's own network (protocol 33): it says no `lan`, and lets that
 * network through whatever the switch says. Read by egress-allowed.js
 * lanReport, which then cannot say the switch is off.
 * @type {Map<string, Set<string>>}
 */
const lanBlind = new Map();

/**
 * The tags on this box whose proxy does not know the machine's own network.
 * @param {{ stateDir: string }} cfg
 */
export function lanUnaware(cfg) {
  let set = lanBlind.get(cfg.stateDir);
  if (!set) lanBlind.set(cfg.stateDir, (set = new Set()));
  return set;
}

/**
 * Whether what a proxy said is the lists `want` with the switch `lan`: the
 * same digest, and the same `lan`, or none at all from a proxy from before
 * the rule, which can do no better and is marked as not knowing it.
 * @param {{ stateDir: string }} cfg @param {string} tag
 * @param {{ digest: string|null, lan: boolean|null }|null} said @param {string} want @param {boolean} lan
 */
function holds(cfg, tag, said, want, lan) {
  if (!said || said.digest !== want) return false;
  if (said.lan === null) {
    if (!lanUnaware(cfg).has(tag)) log.warn(`egress: the proxy for ${tag} is from a release before sessions were kept off this machine's own network, and lets that network through until it is replaced; its image could not be built again here`);
    lanUnaware(cfg).add(tag);
    return true;
  }
  lanUnaware(cfg).delete(tag);
  return said.lan === lan;
}

/**
 * By state directory, the people whose proxy cannot record: one from before
 * round 3, which a machine that could not build this release's image still
 * runs. Read by egress-seen.js for `recording`.
 * @type {Map<string, Set<string>>}
 */
const unrecorded = new Map();

/**
 * The tags on this box whose proxy says nothing of what it is asked for.
 * @param {{ stateDir: string }} cfg
 */
export function notRecording(cfg) {
  let set = unrecorded.get(cfg.stateDir);
  if (!set) unrecorded.set(cfg.stateDir, (set = new Set()));
  return set;
}

/** How long a proxy sent SIGHUP has to say it read its lists again. */
const RELOAD_MS = 3_000;

/**
 * The digest of the lists a running proxy holds, and whether it lets the
 * machine's own network through: what this hub saw it say, or else the last
 * start or reload line in its log. Null when it has said neither, which is a
 * proxy from before round 3 (marked as not recording) or one whose log is
 * gone.
 * @param {import('../config.js').Config} cfg @param {string} id @param {string} tag
 * @returns {{ digest: string, lan: boolean|null }|null}
 */
function heldLists(cfg, id, tag) {
  const known = held.get(id);
  if (known) return known;
  const r = podman(cfg, ['logs', '--tail', '50', id], { timeout: 30_000 });
  if (r.status !== 0) return null;
  const said = proxySaid(`${r.stdout}\n${r.stderr}`);
  if (said.digest) {
    held.set(id, { digest: said.digest, lan: said.lan });
    if (said.start) notRecording(cfg).delete(tag);
    return { digest: said.digest, lan: said.lan };
  }
  if (said.listening) notRecording(cfg).add(tag);
  return null;
}

/**
 * What a proxy's log says of it: its start line, the lists it last said it
 * holds (from its start or its last good reload), and whether it said it was
 * listening.
 * @param {string} text
 */
function proxySaid(text) {
  /** @type {{ boot: string, mode: string, digest: string, lan: boolean|null }|null} */
  let start = null;
  /** @type {string|null} */
  let digest = null;
  /** Whether the line that said `digest` let the machine's own network through; null where it did not say. @type {boolean|null} */
  let lan = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{"t":')) continue;
    /** @type {any} */
    let said;
    try { said = JSON.parse(line); } catch { continue; }
    if (said?.t === 'start' && typeof said.digest === 'string') {
      lan = typeof said.lan === 'boolean' ? said.lan : null;
      start = { boot: String(said.boot), mode: String(said.mode), digest: said.digest, lan };
      digest = said.digest;
    } else if (said?.t === 'reload' && said.ok === true && typeof said.digest === 'string') {
      digest = said.digest;
      lan = typeof said.lan === 'boolean' ? said.lan : null;
    }
  }
  return { start, digest, lan, listening: LISTENING.test(text) };
}

/**
 * Ask a running proxy to read its lists again (SIGHUP), and wait up to
 * RELOAD_MS for it to say it holds `want` with the switch `lan` (holds).
 * False when it does not: a proxy from before round 3, a list it could not
 * read, or a podman that would not send the signal. Each is answered by
 * replacing the proxy, as before.
 * @param {import('../config.js').Config} cfg @param {string} id @param {string} tag @param {string} want @param {boolean} lan
 */
async function reloadLists(cfg, id, tag, want, lan) {
  const since = new Date(Date.now() - 1_000).toISOString();
  const sent = podman(cfg, ['kill', '--signal', 'HUP', id], { timeout: 30_000 });
  if (sent.status !== 0) return false;
  for (const until = Date.now() + RELOAD_MS; Date.now() < until;) {
    await new Promise((r) => setTimeout(r, SETTLE_EVERY_MS));
    const r = podman(cfg, ['logs', '--since', since, id], { timeout: 30_000 });
    const said = r.status === 0 ? proxySaid(`${r.stdout}\n${r.stderr}`) : null;
    if (said?.digest && holds(cfg, tag, said, want, lan)) {
      held.set(id, { digest: said.digest, lan: said.lan });
      return true;
    }
  }
  return false;
}

/**
 * By state directory, what reads a person's proxy's log before it is removed
 * (egress-seen.js EgressSeen). Registered by whoever keeps the record.
 * @type {Map<string, (tag: string) => Promise<void>>}
 */
const beforeRemoving = new Map();

/**
 * Have `read` called with a person's tag before their proxy is removed, so
 * the minute it tallied since it last printed is read first.
 * @param {{ stateDir: string }} cfg @param {(tag: string) => Promise<void>} read
 */
export function onProxyRemoval(cfg, read) {
  beforeRemoving.set(cfg.stateDir, read);
}

/**
 * A person's proxy, gone so that another can take its name. STOPPED FIRST,
 * with five seconds to print what it tallied since its last minute (it
 * flushes on SIGTERM), and its log read before it is removed; then removed.
 * Removing it outright lost up to a minute of what its sessions asked for.
 * @param {import('../config.js').Config} cfg @param {string} tag @param {string} container
 */
async function removeProxy(cfg, tag, container) {
  podman(cfg, ['stop', '-t', '5', container], { timeout: 30_000 });
  const read = beforeRemoving.get(cfg.stateDir);
  if (read) {
    try { await read(tag); } catch (e) { log.warn(`egress: could not read what ${container} recorded before replacing it: ${/** @type {Error} */ (e).message}`); }
  }
  podman(cfg, ['rm', '-f', container]);
}

/**
 * EVERYTHING A PERSON'S PROXY RUNS WITH BUT ITS LIFE: the networks, the
 * sysctl, what it may do, its two files and the image, in the order `podman
 * run` takes them.
 * One list, for ensureEgress's detached start and for the probe's foreground
 * rerun of a proxy that did not stay up (egress-probe.js), so the rerun is
 * the same container and not a copy of its line.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string|null} owner
 * @param {string} ip  the proxy's address on the owner's network (proxyAddress)
 * @returns {string[]}
 */
export function proxyRunArgs(cfg, owner, ip) {
  const dir = path.join(cfg.stateDir, 'egress', ownerTag(owner));
  const span = egressSpan(cfg);
  return [
    // This person's internal network, at the address their sessions are
    // told and on a hardware address that does not change when the proxy is
    // replaced (proxyMac), and the default one, which is the only way out.
    '--network', `${egressNetworkFor(owner)}:ip=${ip},mac=${proxyMac(ip)}`,
    '--network', 'podman',
    // See "THE PROXY DOES NOT JOIN THEM UP" above.
    '--sysctl', 'net.ipv4.ip_forward=0',
    // THE ONE PROGRAM THAT PARSES SESSIONS' BYTES AND SITS ON THEIR ONLY WAY
    // OUT, so it runs with nothing it does not use. Without a user namespace
    // of its own, container root under rootless podman IS the service
    // account, with podman's default capabilities. So it is 65534 from the
    // start, as its image says too, and holds no capability at all: its port
    // is above 1024 and both its lists are readable by anybody, so it needs
    // no NET_BIND_SERVICE and no DAC_OVERRIDE, and unlike tinyproxy it never
    // changes user, so it needs no SETUID or SETGID either. Its filesystem is
    // read-only, because it writes nothing: it logs to podman. Podman still
    // mounts a tmpfs on /tmp, /run and /dev/shm of a read-only container
    // (--read-only-tmpfs, on by default), and nothing here asks for more. And
    // nothing it runs can gain a privilege by exec.
    '--cap-drop=all',
    '--user=65534:65534',
    '--read-only',
    '--security-opt=no-new-privileges',
    // The addresses of every person's network, which it never connects to
    // whatever a listed name answers (egressSpan).
    ...(span ? ['-e', `AGENT_EGRESS_REFUSE=${span}`] : []),
    // Limiting, or watching (header, "OBSERVE IS THE SAME PROXY").
    '-e', `AGENT_EGRESS_MODE=${cfg.sandboxEgress === 'observe' ? 'observe' : 'allowlist'}`,
    // THE DIRECTORY, NOT EACH FILE (header, "THE LISTS ARE A DIRECTORY"): a
    // list renamed into it reaches the running proxy, which a file mount,
    // pinned to the inode it was made with, never would.
    '-v', `${path.join(dir, LISTS_DIR)}:/etc/agent-egress:ro`,
    // ITS LOG STAYS PODMAN'S, IN A FILE OF ITS OWN, AND SMALL. What it prints
    // names the sites a person's sessions asked for (egress-seen.js reads
    // it). On a box whose podman logs to journald, those names went into
    // the system journal, kept for as long as the journal is and readable
    // by whoever reads it. k8s-file keeps them in the container's own log,
    // removed with the container, and four megabytes of it at most; `podman
    // logs --since` reads it as before.
    '--log-driver=k8s-file',
    '--log-opt=max-size=4mb',
    cfg.sandboxEgressImage,
  ];
}

/** A proxy container's state as ensureEgressNow decides on it: running, its config label, its image's id, its own id and its mode. */
const PROXY_NOW = `{{.State.Running}}|{{index .Config.Labels "${CONFIG_LABEL}"}}|{{.Image}}|{{.Id}}|{{index .Config.Labels "${MODE_LABEL}"}}`;
/** How long a proxy that has just been started is watched before it counts as up. */
const SETTLE_MS = 5_000;
/** How often it is looked at in that time. */
const SETTLE_EVERY_MS = 200;
/**
 * What the proxy prints once it is listening (sandbox/egress/proxy.mjs main),
 * in the words tinyproxy used for it before. Seen, the proxy is up at once;
 * not seen, it is up once it has run the whole SETTLE_MS without stopping,
 * which is what a box whose log driver keeps nothing readable gets.
 */
const LISTENING = /Accepting connections/;
/** A container's state in one line; the error last, because it is free text. */
const STATE_FORMAT = '{{.State.Running}}|{{.RestartCount}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.Error}}';

/**
 * Whether a proxy just started is still running, and has not been restarted,
 * until it says it is listening or SETTLE_MS has passed. A restart counts as
 * stopping: under `unless-stopped` a proxy that dies at once is running again
 * a moment later, and is no more a way out for it.
 *
 * WHY IT DID NOT STAY UP is said in the words podman and the proxy have for
 * it: the state, the exit code, podman's error, and the last lines it printed
 * on BOTH streams. The proxy says why it could not start on stderr, and its
 * refusals on stdout (sandbox/egress/proxy.mjs); tinyproxy, before it, wrote
 * every failure before its log was open to stderr alone, and reading stdout
 * alone said it had printed nothing.
 *
 * AND WHAT IT SAID WHEN IT STARTED (round 3): its start line, when it
 * printed one, and whether it said it was listening. A proxy that says it is
 * listening and printed no start line is from before round 3 (ensureEgressNow).
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} container  its id, as `podman run -d` printed it
 * @returns {Promise<{ ok: true, start: { boot: string, mode: string, digest: string, lan: boolean|null }|null, listening: boolean } | { ok: false, why: string }>}
 */
async function proxyStayedUp(cfg, container) {
  for (const until = Date.now() + SETTLE_MS; ;) {
    const seen = podman(cfg, ['container', 'inspect', '--format', STATE_FORMAT, container], { timeout: 30_000 });
    const [running, restarts, status, code, oom, ...error] = seen.stdout.trim().split('|');
    const logs = podman(cfg, ['logs', '--tail', '12', container], { timeout: 30_000 });
    if (seen.status !== 0 || running !== 'true' || restarts !== '0') {
      const state = seen.status === 0
        ? `${status}, exit code ${code}${oom === 'true' ? ', killed for memory' : ''}${restarts !== '0' ? `, restarted ${restarts} time${restarts === '1' ? '' : 's'}` : ''}${error.join('|').trim() ? `, podman: ${error.join('|').trim()}` : ''}`
        : `podman could not say how it is: ${(seen.stderr || seen.stdout).trim().slice(0, 200) || 'it said nothing'}`;
      // When `podman logs` itself failed, its stderr is podman's, not the proxy's.
      const said = logs.status === 0 ? `it printed ${printed(logs)}` : `podman logs said: ${(logs.stderr || logs.stdout).trim().slice(0, 200) || 'nothing'}`;
      return { ok: false, why: `${state}; ${said}` };
    }
    const said = proxySaid(`${logs.stdout}\n${logs.stderr}`);
    if (said.listening || Date.now() >= until) return { ok: true, start: said.start, listening: said.listening };
    await new Promise((r) => setTimeout(r, SETTLE_EVERY_MS));
  }
}

/**
 * What a container printed, from `podman logs`, which hands its stdout and
 * its stderr back on the same two streams: both, labelled, joined onto one
 * line and cut short. The same for a container run in the foreground, whose
 * streams podman hands back the same way.
 *
 * @param {{ stdout: string, stderr: string }} r
 */
export function printed(r) {
  const one = (/** @type {string} */ s) => s.trim().split('\n').map((l) => l.trim()).filter(Boolean).join(' | ');
  const [out, err] = [one(r.stdout), one(r.stderr)];
  if (!out && !err) return 'nothing on either stream';
  return [err && `stderr: ${err}`, out && `stdout: ${out}`].filter(Boolean).join('; ').slice(0, 600);
}

/**
 * The hosts a person's allow list on disk lets through, read back from the
 * lines listText wrote, or none when there is no list. Only hostnames come
 * back: a line that does not read as one is left out. Read from the lists'
 * directory (round 3), or once from where the list was before it, which
 * ensureEgressNow removes after it writes the new one; and a list written
 * for tinyproxy, an anchored and escaped regex per line, reads back as the
 * same hosts. So a sign-in on a box that has just been upgraded keeps what
 * that person's proxy let through.
 *
 * @param {string} dir  the person's directory, egress/<tag>
 * @returns {string[]}
 */
function hostsIn(dir) {
  let text = '';
  for (const file of [path.join(dir, LISTS_DIR, 'allow.list'), path.join(dir, 'allow.list')]) {
    try {
      text = readFileSync(file, 'utf8');
      break;
    } catch { /* the next place, or none */ }
  }
  return text.split('\n').map((l) => l.trim().replace(/^\^|\$$/g, '').replace(/\\(.)/g, '$1')).filter((h) => HOST_RE.test(h));
}

/**
 * The subnet a network has, from podman, or null when there is no such network.
 * @param {import('../config.js').Config} cfg @param {string} network
 */
function subnetOf(cfg, network) {
  const r = podman(cfg, ['network', 'inspect', '--format', '{{range .Subnets}}{{.Subnet}} {{end}}', network]);
  if (r.status !== 0) return null;
  return /\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}\b/.exec(r.stdout)?.[0] ?? '';
}

/**
 * One person's internal network: read back when it exists, created on the
 * first subnet podman agrees is free when it does not.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} network
 * @returns {{ ok: true, network: string, subnet: string, made?: boolean } | { ok: false, message: string }}
 *   `made` when this call created it, so nothing from before can be on it
 */
function ensureOwnerNetwork(cfg, network) {
  const have = subnetOf(cfg, network);
  if (have !== null) return usableNetwork(network, have);
  const first = cfg.sandboxEgressSubnet || DEFAULT_SUBNET;
  try { parseSubnet(first); } catch (e) { return { ok: false, message: /** @type {Error} */ (e).message }; }
  for (let i = 0; i < SUBNET_TRIES; i++) {
    const subnet = candidateSubnet(first, i);
    if (!subnet) break;
    // WITHOUT DNS (docs/egress.md), as a defence and not a fix for a known
    // hole. Podman gives a network a resolver of its own (aardvark-dns).
    // Current versions answer NXDOMAIN for outside names on an `--internal`
    // network, but a version that forwards them to the host's resolver
    // gives a session a way out that needs no route, since the question
    // itself is the message (DNS exfiltration), and which version a box has
    // is not this code's to choose. Nothing in a session needs a name
    // answered there: it reaches its proxy by address, and the proxy
    // resolves the sites on the list. A network made before this keeps its
    // resolver until it is removed and made again, which the probe reports
    // (egress-probe.js) and nothing here does on its own, since sessions may
    // be on it.
    const made = podman(cfg, ['network', 'create', '--internal', '--disable-dns', '--subnet', subnet, network]);
    if (made.status === 0) {
      log.info(`egress: created the internal network ${network} (${subnet})`);
      const usable = usableNetwork(network, subnet);
      return usable.ok ? { ...usable, made: true } : usable;
    }
    // Two launches for one person at once: the other one made it.
    const raced = subnetOf(cfg, network);
    if (raced !== null) return usableNetwork(network, raced);
    // Podman's words for an overlap with a network it knows or a host route.
    if (!/subnet .*already used|overlap/i.test(made.stderr)) {
      return { ok: false, message: `could not create the ${network} network: ${made.stderr.trim().slice(0, 200)}` };
    }
  }
  return { ok: false, message: `no free subnet for ${network}: the private ones counted up from ${first} are all taken — set FLEETWRIGHT_SANDBOX_EGRESS_SUBNET somewhere free` };
}

/**
 * A network this code can put the proxy on: an IPv4 subnet with a second
 * address. Anything else under the name was not made here.
 *
 * @param {string} network @param {string} subnet
 * @returns {{ ok: true, network: string, subnet: string } | { ok: false, message: string }}
 */
function usableNetwork(network, subnet) {
  try {
    proxyAddress(subnet);
    return { ok: true, network, subnet };
  } catch {
    return { ok: false, message: `the ${network} network has no usable IPv4 subnet (${subnet || 'none'}) — remove it and it is made again` };
  }
}

/** The label a proxy image built here carries: the digest of the Containerfile and the program it was built from (ensureProxyImage). */
const IMAGE_LABEL = 'agent-egress-containerfile';
/** The proxy's program, beside its Containerfile, which copies it into the image. */
const PROGRAM = 'proxy.mjs';
/** How long a rebuild that failed, with an image to fall back on, is not tried again. */
const REBUILD_RETRY_MS = 60 * 60_000;
/**
 * When a rebuild last failed while an image built before was kept, by the
 * podman, the image and the digest it was built for
 * (ensureProxyImage). In memory: a hub that restarts tries once more.
 * @type {Map<string, number>}
 */
const failedRebuilds = new Map();
/**
 * The last lines of the last build that failed, by podman and image, for the
 * sentence a watched launch on an old image is refused with (ensureEgressNow).
 * @type {Map<string, string>}
 */
const lastBuildFailure = new Map();

/**
 * The proxy image: built from sandbox/egress/Containerfile when it names
 * `localhost/`, pulled otherwise — the same rule the session image follows.
 *
 * BUILT FROM THIS CONTAINERFILE, NOT ONLY BUILT. A box builds the image the
 * first time it is asked for and kept it after: one built before the
 * Containerfile moved tinyproxy off /usr/bin (sandbox/egress/Containerfile,
 * the AppArmor paragraph) kept failing on a host whose profile refuses it,
 * however often the box upgraded. So the image carries the digest of the
 * file it came from, and one from another file is built again. A build that
 * fails then keeps the one there was: a box with no way to the registry
 * still has a proxy, and one whose old image cannot run says so when it
 * starts it (proxyStayedUp).
 *
 * AND FROM THIS PROXY.MJS. The Containerfile copies the proxy's program in
 * from beside it (PROGRAM), so the digest is of both: of the Containerfile
 * alone, a change to the proxy alone was never built on a box that had an
 * image, and its proxies ran the program from before until somebody removed
 * the image by hand. The first image of the proxy that replaced tinyproxy
 * is the case the paragraph above warns of: a box that cannot build it
 * keeps tinyproxy's image, which cannot run from proxyRunArgs' line (its
 * config is not where tinyproxy looks), so the launch is refused with what
 * tinyproxy said, rather than started with no limit.
 *
 * AND IS NOT TRIED AGAIN AT EVERY START. A box that cannot reach Alpine's
 * mirrors ran the failing build, up to its ten minutes, before every proxy
 * start, for ever. A rebuild that failed with an image to keep is tried
 * again an hour later at the soonest (REBUILD_RETRY_MS), and said once for
 * that hour. With no image to keep there is nothing to start meanwhile, so
 * that build is still tried each time.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {Promise<{ ok: true, id: string } | { ok: false, message: string }>}
 *   `id` the image's, '' when podman would not say
 */
async function ensureProxyImage(cfg) {
  const image = cfg.sandboxEgressImage;
  const local = image.startsWith('localhost/');
  const file = cfg.sandboxEgressContainerfile;
  let want = '';
  if (local && existsSync(file)) {
    try {
      const program = path.join(path.dirname(file), PROGRAM);
      // A Containerfile somewhere else with no proxy.mjs beside it is
      // digested alone, as before: its build says what it lacks.
      const hash = createHash('sha256').update(readFileSync(file));
      if (existsSync(program)) hash.update('\n--\n').update(readFileSync(program));
      want = hash.digest('hex').slice(0, 16);
    } catch { /* unreadable: an image already built is kept, and a build says why */ }
  }
  const have = podman(cfg, ['image', 'inspect', '--format', `{{.Id}}|{{index .Config.Labels "${IMAGE_LABEL}"}}`, image]);
  const built = have.status === 0;
  const [haveId = '', haveLabel = ''] = have.stdout.trim().split('|');
  if (built && (!want || haveLabel === want)) return { ok: true, id: haveId };
  /** The image's id now, once it has been pulled or built: '' when podman will not say. */
  const idNow = () => {
    const r = podman(cfg, ['image', 'inspect', '--format', '{{.Id}}', image]);
    return r.status === 0 ? r.stdout.trim() : '';
  };
  if (!local) {
    const pulled = await podmanAsync(cfg, ['pull', image]);
    return pulled.status === 0 ? { ok: true, id: idNow() } : { ok: false, message: `could not pull ${image}: ${pulled.stderr.trim().slice(0, 300)}` };
  }
  if (!existsSync(file)) return { ok: false, message: `the egress proxy image ${image} is not built and ${file} does not exist` };
  const key = `${cfg.podmanBin}\n${image}\n${want}`;
  const failedAt = failedRebuilds.get(key);
  if (built && failedAt !== undefined && Date.now() - failedAt < REBUILD_RETRY_MS) return { ok: true, id: haveId };
  log.warn(built ? `egress: ${image} was built from an earlier ${file} — building it again` : `egress: ${image} is not built — building it now`);
  const made = await podmanAsync(cfg, ['build', '-t', image, '--label', `${IMAGE_LABEL}=${want}`, '-f', file, path.dirname(file)], { timeout: 10 * 60_000 });
  if (made.status !== 0) {
    const tail = String(made.stderr || made.stdout || '').trim().split('\n').slice(-6).join('\n');
    lastBuildFailure.set(`${cfg.podmanBin}\n${image}`, tail.split('\n').map((l) => l.trim()).filter(Boolean).join(' | ').slice(0, 400) || 'the build said nothing');
    if (built) {
      failedRebuilds.set(key, Date.now());
      log.warn(`egress: could not build ${image} again, so the one built before is used, and it is not tried again for ${REBUILD_RETRY_MS / 60_000} minutes:\n${tail}`);
      return { ok: true, id: haveId };
    }
    return { ok: false, message: `could not build ${image}:\n${tail}` };
  }
  failedRebuilds.delete(key);
  lastBuildFailure.delete(`${cfg.podmanBin}\n${image}`);
  return { ok: true, id: idNow() };
}
