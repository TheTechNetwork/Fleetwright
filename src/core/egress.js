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
// host's setting and a podman host has it on. And its filter is hostnames, so
// a CONNECT to another network's address is refused like any other name
// that is not on the list.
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
// the private ranges, which is what tinyproxy's Allow lines name.
//
// A BOX THAT ALREADY HAS `agent-egress` keeps it and stops using it: no new
// session joins it, and nothing here removes it, because sessions started
// before this change may still be on it. Its subnet is the default's first
// candidate, so podman refuses that one and the first person gets the next.
// The shared proxy from before keeps its leg on the old network, so those
// sessions keep their way out until they restart onto their own.
// `podman network rm agent-egress` once nothing is on it.
//
// The proxy is tinyproxy: CONNECT only, `FilterDefaultDeny`, a filter file of
// exact hostnames, port 443 only. A CONNECT proxy does not terminate TLS, so
// no CA bundle enters the container; the session needs HTTPS_PROXY and
// nothing else — Claude Code "respects standard proxy environment variables"
// and needs NODE_EXTRA_CA_CERTS only for TLS-inspection proxies, which this
// is not. SOCKS is unsupported by the CLI, which is why the proxy is HTTP.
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
// no route around the proxy, no names resolved, no network capability, one
// person unable to reach the other's session or to be let through to it by
// their own proxy. CI runs the same probe on rootless Podman on every pull
// request that changes it or what it runs on: these files, config.js and the
// argument, user-namespace, podman and account code they call
// (scripts/egress-smoke.mjs, .github/workflows/sandbox.yml).
// What it cannot show is a real person's session: `claude` signing in and
// answering through the proxy, and Remote Control opening, are seen on a box
// (docs/egress.md); security.md SEC-INJECT-2 stays marked until they have
// been. For the per-person lists, one person's Codex session reaching
// chatgpt.com while the other's proxy refuses it is seen there too.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { ownerTag } from './accounts.js';
import { podman, podmanAsync } from './podman.js';
import { hostOs } from './platform.js';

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
/** The ranges every person's subnet is kept inside, and that tinyproxy allows. */
const PRIVATE_RANGES = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]];
/** The label the proxy container carries, naming the config it was started
 * with — so a changed allowlist is a restart and an unchanged one is not. */
export const CONFIG_LABEL = 'agent-egress-config';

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
 * The internal network one person's sessions join.
 * @param {string|null} owner  an actor (`fleet:<email>`) or an email
 */
export function egressNetworkFor(owner) {
  return `${NETWORK_PREFIX}${ownerTag(owner)}`;
}

/**
 * The i-th candidate subnet counted up from the configured one, or null once
 * the count leaves the private ranges tinyproxy is told to allow.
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
  const refused = [];
  const set = new Set([...REQUIRED_HOSTS, ...DEFAULT_HOSTS]);
  for (const raw of [...(cfg.sandboxEgressAllow ?? []), ...more]) {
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
 * tinyproxy's configuration for one allowlist.
 *
 * CONNECT to 443 and nothing else: no plain HTTP through the proxy, because a
 * request the proxy could read is a request it could be made to rewrite, and
 * the CLI speaks TLS to everything on its list.
 *
 * EXACT HOSTNAMES, AS ANCHORED EXTENDED REGEXES (allowListText). This said
 * `FilterType fixed` and claimed exact matching, but tinyproxy knows only
 * `bre`, `ere` and `fnmatch`: 1.11's parser calls anything else a syntax error
 * and the proxy does not start, so an allowlisted box had no way out at all
 * (seventh audit), and had it started, its regexes match anywhere in the host.
 *
 * THE FILTER PATH IS QUOTED, for the same parser: conf.c reads `Filter` as a
 * double-quoted string, and an unquoted path is a syntax error on that line.
 * This wrote it bare until the proxy was first run on real podman (podman
 * 4.9.3, tinyproxy 1.11.3 from sandbox/egress/Containerfile), where it logged
 * "Syntax error on line 16", exited, and was restarted by `unless-stopped`
 * forever, so no allowlisted session had a way out; and each next launch saw
 * it not running and replaced it.
 *
 * NOBODY ONCE IT IS LISTENING. tinyproxy started as root drops to `User` and
 * `Group` itself (main.c change_user), after it has read this file, opened
 * its filter and bound its port, and before it answers anybody, so what
 * parses a session's bytes is a user that owns nothing in the container and,
 * under rootless podman, a subordinate uid on the host rather than the
 * service account container root is there. `nobody` is Alpine's own
 * (alpine-baselayout, 65534), inside the subordinate range install.sh gives
 * the service user. The two files are 0644 (ensureEgressNow), so a reload
 * as nobody still reads them. See proxyRunArgs for what it may do before it
 * drops.
 *
 * @param {string[]} hosts
 * @param {{ port?: number }} [opts]
 */
export function proxyConfig(hosts, { port = PROXY_PORT } = {}) {
  return [
    '# Written by fleetwright. Edit FLEETWRIGHT_SANDBOX_EGRESS_ALLOW instead; this file is regenerated.',
    `Port ${port}`,
    'Listen 0.0.0.0',
    'User nobody',
    'Group nobody',
    'Timeout 600',
    'MaxClients 64',
    'DisableViaHeader Yes',
    'LogLevel Info',
    // The internal networks are the only way to reach this listener, and
    // they have no route in from anywhere else — but a proxy that answers
    // anybody is still the wrong default, so the private ranges are named and
    // nothing else is. candidateSubnet keeps every person's network inside
    // them, which is what keeps these three lines right whatever was chosen.
    'Allow 10.0.0.0/8',
    'Allow 172.16.0.0/12',
    'Allow 192.168.0.0/16',
    'ConnectPort 443',
    'FilterType ere',
    'FilterCaseSensitive No',
    'FilterURLs No',
    'FilterDefaultDeny Yes',
    'Filter "/etc/tinyproxy/allow.list"',
    '',
  ].join('\n');
}

/**
 * The filter file: one line per host, anchored at both ends and with its dots
 * escaped, so `api.anthropic.com` matches that host and not
 * `api.anthropic.com.attacker.net` or `apiXanthropic.com`. HOST_RE has already
 * kept everything but letters, digits, dots and hyphens out; every other
 * regex character is escaped all the same, so the line is a literal whatever
 * a later change lets through.
 *
 * @param {string[]} hosts
 */
export function allowListText(hosts) {
  return hosts.map((h) => `^${h.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$\n`).join('');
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
 * @returns {'allowlist'|'open'|'none'}
 */
export function egressFact(cfg, os = hostOs()) {
  if (os === 'darwin' || cfg.sandbox !== true) return 'none';
  return cfg.sandboxEgress === 'allowlist' ? 'allowlist' : 'open';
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
  if (cfg.sandboxEgress !== 'allowlist') return [];
  if (!route?.network || !route.proxy) throw new Error('an allowlisted session needs the route ensureEgress gave its owner');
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
 * @param {{ hosts?: readonly string[]|(() => readonly string[]), keep?: boolean }} [also]
 *   `hosts` may be a function, called when this person's turn comes (ensureEgressNow)
 * @returns {Promise<EgressRoute & { ok: boolean, message?: string, hosts?: string[] }>}
 */
export async function ensureEgress(cfg, owner = null, also = {}) {
  if (cfg.sandboxEgress !== 'allowlist') return { ok: true };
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
 * @param {{ hosts?: readonly string[]|(() => readonly string[]), keep?: boolean }} also
 * @returns {Promise<EgressRoute & { ok: boolean, message?: string, hosts?: string[] }>}
 */
async function ensureEgressNow(cfg, owner, { hosts: given = [], keep = false }) {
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
  const conf = path.join(dir, 'tinyproxy.conf');
  const allow = path.join(dir, 'allow.list');
  const kept = keep ? hostsIn(allow) : [];
  const { hosts, refused } = allowlistFor(cfg, [...more, ...kept]);
  for (const r of refused) log.warn(`egress: ignoring "${r}" in FLEETWRIGHT_SANDBOX_EGRESS_ALLOW — not a hostname`);

  // This person's network, once.
  const own = ensureOwnerNetwork(cfg, egressNetworkFor(owner));
  if (!own.ok) return own;
  const leg = { network: own.network, ip: proxyAddress(own.subnet) };
  const route = { network: leg.network, proxy: `${leg.ip}:${PROXY_PORT}` };
  const container = proxyContainerFor(owner);

  // Their config on disk, and its hash — the label their container carries.
  const confText = proxyConfig(hosts);
  const allowText = allowListText(hosts);
  const digest = createHash('sha256').update(confText).update('\n--\n').update(allowText).digest('hex').slice(0, 16);
  try {
    // Readable by anybody: tinyproxy reads them as container root, which
    // under rootless podman is the service account itself, and reads them
    // again as nobody on a reload (proxyConfig). Nothing here is secret: it
    // is a list of public hostnames.
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    if (!existsSync(conf) || readFileSync(conf, 'utf8') !== confText) writeFileSync(conf, confText, { mode: 0o644 });
    if (!existsSync(allow) || readFileSync(allow, 'utf8') !== allowText) writeFileSync(allow, allowText, { mode: 0o644 });
  } catch (e) {
    return { ok: false, message: `could not write the egress config under ${dir}: ${/** @type {Error} */ (e).message}` };
  }

  // Their proxy, if it is already the one this config describes, on the
  // image this box would start it from now.
  //
  // THE IMAGE TOO, NOT ONLY RUNNING AND THE LIST. A proxy started from an
  // image that has since been built again (sandbox/egress/Containerfile
  // changed, ensureProxyImage) was kept for as long as it ran, which under
  // `unless-stopped` is until the box restarts, and the rebuild never
  // happened at all, because it was asked for only when a proxy had to be
  // started. So the image is made current first, and a running proxy on
  // another image is replaced. One that is running while the image cannot be
  // had or its id cannot be read is kept, as it was before.
  const seen = podman(cfg, ['container', 'inspect', '--format', PROXY_NOW, container]);
  const [running = '', label = '', ranImage = ''] = seen.stdout.trim().split('|');
  const listed = seen.status === 0 && running === 'true' && label === digest;
  const image = await ensureProxyImage(cfg);
  if (listed && (!image.ok || !image.id || image.id === ranImage)) return { ok: true, ...route, hosts };
  if (!image.ok) return image;
  if (seen.status === 0) {
    log.info(listed
      ? `egress: the proxy for ${leg.network} runs an image from before (${ranImage.slice(0, 12) || 'none'} → ${image.id.slice(0, 12)}) — replacing it`
      : label === digest
        ? `egress: the proxy for ${leg.network} is not running — starting it again`
        : `egress: the list for ${leg.network} changed (${label || 'none'} → ${digest}) — replacing its proxy`);
    podman(cfg, ['rm', '-f', container]);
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
  log.info(`egress: proxy ${container} up on ${leg.network} at ${leg.ip}, ${hosts.length} hosts allowed`);
  return { ok: true, ...route, hosts };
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
  return [
    // This person's internal network, at the address their sessions are
    // told, and the default one, which is the only way out.
    '--network', `${egressNetworkFor(owner)}:ip=${ip}`,
    '--network', 'podman',
    // See "THE PROXY DOES NOT JOIN THEM UP" above.
    '--sysctl', 'net.ipv4.ip_forward=0',
    // THE ONE PROGRAM THAT PARSES SESSIONS' BYTES AND SITS ON THEIR ONLY WAY
    // OUT, so it starts with as little as it can run on. Without a user
    // namespace of its own, container root under rootless podman IS the
    // service account, with podman's default capabilities. Now it holds
    // SETUID and SETGID and nothing else, which is what it needs to become
    // nobody (proxyConfig): its port is above 1024, and both its files are
    // readable by anybody, so it needs no NET_BIND_SERVICE and no
    // DAC_OVERRIDE. Its filesystem is read-only, because it writes nothing:
    // no PidFile and no LogFile are configured, and it logs to podman. Podman
    // still mounts a tmpfs on /tmp, /run and /dev/shm of a read-only
    // container (--read-only-tmpfs, on by default), and nothing here asks
    // for more. And nothing it runs can gain a privilege by exec.
    '--cap-drop=all',
    '--cap-add=SETUID,SETGID',
    '--read-only',
    '--security-opt=no-new-privileges',
    '-v', `${path.join(dir, 'tinyproxy.conf')}:/etc/tinyproxy/tinyproxy.conf:ro`,
    '-v', `${path.join(dir, 'allow.list')}:/etc/tinyproxy/allow.list:ro`,
    cfg.sandboxEgressImage,
  ];
}

/** A proxy container's state as ensureEgressNow decides on it: running, its config label, and its image's id. */
const PROXY_NOW = `{{.State.Running}}|{{index .Config.Labels "${CONFIG_LABEL}"}}|{{.Image}}`;
/** How long a proxy that has just been started is watched before it counts as up. */
const SETTLE_MS = 5_000;
/** How often it is looked at in that time. */
const SETTLE_EVERY_MS = 200;
/**
 * What tinyproxy prints once it is listening, at the `LogLevel Info` its
 * config sets (main.c: "Starting main loop. Accepting connections."). Seen,
 * the proxy is up at once; not seen, it is up once it has run the whole
 * SETTLE_MS without stopping, which is what a box whose log driver keeps
 * nothing readable gets.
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
 * WHY IT DID NOT STAY UP is said in the words podman and tinyproxy have for
 * it: the state, the exit code, podman's error, and the last lines it printed
 * on BOTH streams. tinyproxy keeps its log in memory until its log is open
 * and writes every failure before that to stderr (main.c, log.c), so a proxy
 * that died early has said why on stderr and nothing at all on stdout.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} container  its id, as `podman run -d` printed it
 * @returns {Promise<{ ok: true } | { ok: false, why: string }>}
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
    if (LISTENING.test(`${logs.stdout}\n${logs.stderr}`) || Date.now() >= until) return { ok: true };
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
 * The hosts an allow list on disk lets through, read back from the lines
 * allowListText wrote, or none when there is no such file. Only hostnames
 * come back: a line that does not read as one is left out.
 *
 * @param {string} file
 * @returns {string[]}
 */
function hostsIn(file) {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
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

/** The label a proxy image built here carries: the digest of the Containerfile it was built from. */
const IMAGE_LABEL = 'agent-egress-containerfile';
/** How long a rebuild that failed, with an image to fall back on, is not tried again. */
const REBUILD_RETRY_MS = 60 * 60_000;
/**
 * When a rebuild last failed while an image built before was kept, by the
 * podman, the image and the Containerfile digest it was built for
 * (ensureProxyImage). In memory: a hub that restarts tries once more.
 * @type {Map<string, number>}
 */
const failedRebuilds = new Map();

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
      want = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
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
    if (built) {
      failedRebuilds.set(key, Date.now());
      log.warn(`egress: could not build ${image} again, so the one built before is used, and it is not tried again for ${REBUILD_RETRY_MS / 60_000} minutes:\n${tail}`);
      return { ok: true, id: haveId };
    }
    return { ok: false, message: `could not build ${image}:\n${tail}` };
  }
  failedRebuilds.delete(key);
  return { ok: true, id: idNow() };
}
