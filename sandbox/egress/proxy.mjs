// Fleetwright's egress proxy: the one way out of the internal network a
// person's sessions sit on, and the one program in the agent-egress image
// (Containerfile beside this). src/core/egress.js starts one per person and
// writes the two lists it reads; docs/egress.md says what it does for a box.
//
// IT REPLACED TINYPROXY, for one thing tinyproxy could not be told: its
// `ConnectPort 443` limits CONNECT and nothing else, so a plain
// `GET http://<a listed site>/` was forwarded, and the probe said so with a
// warning on every box (docs/egress.md, "Plain HTTP"). A proxy of our own
// also needs no capability at all, where tinyproxy started as root and kept
// SETUID and SETGID to become nobody, and it says what it refused in a line
// a later round can read.
//
// WHAT IT ANSWERS, and nothing else:
//
//   CONNECT <host>:443, for a host on /etc/agent-egress/allow.list. The host
//   is lowercased, loses one trailing dot, must read as a hostname, must not
//   be an address, and must be on the list exactly. It is then looked up
//   here, every address it has is checked (below), and the tunnel goes to an
//   address that was checked: never a second lookup, so a name that answers
//   one address to the check and another to the connection (DNS rebinding)
//   reaches only what was checked. It answers `200 Connection established`
//   and carries bytes both ways until either side is idle for ten minutes.
//   It never terminates TLS: the session's own trust store decides who it is
//   talking to.
//
//   GET http://<host>/… and any other method with an absolute http:// URL,
//   for a host on /etc/agent-egress/http.list, which is empty unless the box
//   sets FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP. Forwarded to port 80 in
//   origin-form, with a Host header of the checked host and
//   `Connection: close`, its body as Content-Length declares it and nothing
//   after, so one request reaches one site: a second request pipelined
//   behind it, which could name another site on the same CDN in its own
//   Host header, is never sent. Everything else plain is refused, with 403.
//
// THE ADDRESSES IT NEVER CONNECTS TO, whatever the list says: loopback,
// link-local, unspecified and multicast, in IPv4 and IPv6 (and an IPv4 one
// written as IPv6); podman's default network, 10.88.0.0/16, where the proxy
// itself sits; and the egress subnets, counted up from the first person's
// (egress.js hands them over in AGENT_EGRESS_REFUSE), where every person's
// sessions sit. So a listed name that somebody points at 127.0.0.1, or at
// another person's session, reaches neither. The other private ranges are
// allowed on purpose: a registry on the LAN is a reason to list a site.
//
// WHO IT ANSWERS: an address in 10/8, 172.16/12 or 192.168/16, which every
// person's subnet is kept inside (egress.js candidateSubnet), as tinyproxy's
// `Allow` lines said. At most 64 at once. A request's headers must arrive
// within ten seconds and fit in 8 KiB (431 otherwise).
//
// TWO MODES, from AGENT_EGRESS_MODE (egress.js proxyRunArgs):
//
//   allowlist  the default, and what any other word means: everything above.
//   observe    the same proxy with the lists' refusals lifted. A CONNECT to
//              any site on any port from 1 to 65535 goes through, an address
//              too (once it is checked against the addresses below), and plain
//              HTTP to any site and port. What a list WOULD have refused is
//              written down (`would`, below) and nothing is refused for it.
//              Every refusal that is not the list's stays: the addresses below,
//              a request it cannot read, a chunked body, headers too large or
//              too slow, a client outside the ranges or one too many. And one
//              plain request per connection, as ever. So observe reaches less
//              than an open machine does, never more: no cloud metadata
//              address, no loopback, nobody else's session.
//
// WHAT IT PRINTS: `Accepting connections` once it listens, which is what
// egress.js waits for before a launch counts the proxy as up (LISTENING),
// and one JSON line on stdout for every refusal, `src`, `host`, `port`,
// `kind`, `why`, with null where it could not tell, exactly as before
// observe was built. `podman logs agent-egress-proxy-<tag>` reads them.
//
// AND WHAT IT WAS ASKED FOR, in both modes (the hub's egress-seen.js reads
// these). Before the human line, a start line,
//   {"t":"start","boot":"<8 hex>","mode":…,"digest":"<16 hex>","allow":N,"http":M}
// where `boot` is new at every start and `digest` is of the two lists' text
// as read (listsDigest), so the hub can tell which lists a proxy holds
// without asking it. Then a tally, kept per client, site, port and kind:
// how many times it was let through (`n`) and refused (`r`), when first and
// last, when last refused and why, and under observe why a list would have
// refused it. Every minute (FLUSH_MS), and when it is told to stop, it
// prints one line a key,
//   {"t":"tally","boot",…,"seq":k,"src","host","port","kind","n","r","first","last","lastRefused","why","would"}
// and empties the table. `seq` counts up by one a line within a boot, so the
// hub reading overlapping stretches of the log takes each line once. At most
// TALLY_MAX keys a minute; what does not fit is counted in an overflow line.
// ONLY THE SITE AND PORT, never a path or a query: a URL can carry a token,
// and the hub keeps what it reads for thirty days.
//
// IT RELOADS ITS LISTS when it is sent SIGHUP: both files are read again and
// swapped in whole, and it prints {"t":"reload","ok":true,"digest",…} and a
// human line. A list that cannot be read keeps the ones it has and says
// {"t":"reload","ok":false,"why":…}. Under allowlist, a tunnel to a site the
// new lists no longer allow is closed, with its refusal line saying
// `removed`; under observe nothing is closed. A tunnel the new lists still
// allow keeps going: before this a list change replaced the proxy, and every
// tunnel the person had dropped (Remote Control's among them).
//
// THE STANDARD LIBRARY ONLY, so the image is Alpine's nodejs and this file.
// It runs as 65534 with no capability, a read-only filesystem and
// no-new-privileges (egress.js proxyRunArgs): its port is above 1024 and
// its two lists are readable by anybody, so it needs nothing more.
//
// THE SEAMS a test uses are the options to createProxy and serve: the lists
// and the directory they are read from, the lookup and the connect it calls,
// the clock, and the client ranges it answers, which a test widens to
// loopback because that is where it runs. Nothing here reads a flag or a
// variable that would do that on a box; main() passes the box's own.

import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

/** Where egress.js mounts the two lists. */
const LISTS = '/etc/agent-egress';
/** Where sessions are told the proxy is (egress.js PROXY_PORT). */
const PORT = 3128;
/** A hostname, as egress.js allowlistFor accepts one: labels of letters, digits and hyphens, and a last one of letters. */
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Headers larger than this, the terminating blank line included, are answered 431. */
const HEAD_MAX = 8 * 1024;
/** How long a client has to send its request's headers. */
const HEAD_MS = 10_000;
/** How long a tunnel or a forwarded request may sit with nothing moving either way. */
const IDLE_MS = 600_000;
/** How long a connection to a site may take to open. */
const CONNECT_MS = 15_000;
/** How many clients at once, tunnels included. */
const MAX_CLIENTS = 64;
/** How often the tally is printed and emptied. */
const FLUSH_MS = 60_000;
/** How many keys (client, site, port, kind) one minute's tally holds. */
const TALLY_MAX = 2048;
/** The ranges every person's subnet is kept inside, and so the clients it answers. */
const PRIVATE = /** @type {const} */ ([['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]);

/**
 * The addresses never connected to, by the word a refusal says for each.
 * The egress subnets are added per proxy (createProxy `refuse`).
 * @type {Array<[string, Array<[string, number, 'ipv4'|'ipv6']>]>}
 */
const NEVER = [
  ['loopback', [['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']]],
  ['unspecified', [['0.0.0.0', 8, 'ipv4'], ['::', 128, 'ipv6']]],
  ['link-local', [['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6']]],
  ['multicast', [['224.0.0.0', 4, 'ipv4'], ['ff00::', 8, 'ipv6']]],
  ['podman', [['10.88.0.0', 16, 'ipv4']]],
];

/** @param {string} address */
const family = (address) => (net.isIPv6(address) ? 'ipv6' : 'ipv4');

/**
 * A list file as hosts: one per line, lowercased, without a trailing dot;
 * blank lines, `#` comments and anything that is not a hostname left out.
 * @param {string} text
 */
export function readList(text) {
  return new Set(String(text).split('\n').map((l) => l.trim().toLowerCase().replace(/\.$/, '')).filter((h) => HOST_RE.test(h)));
}

/**
 * AGENT_EGRESS_REFUSE as ranges: `first-last` addresses, or `address/bits`,
 * separated by commas or spaces. A part that reads as neither is left out.
 * @param {string} text
 * @returns {Array<[string, string]|[string, number]>}
 */
export function readRanges(text) {
  /** @type {Array<[string, string]|[string, number]>} */
  const out = [];
  for (const part of String(text).split(/[,\s]+/).filter(Boolean)) {
    const range = /^([^-/]+)-([^-/]+)$/.exec(part);
    const cidr = /^([^-/]+)\/(\d{1,3})$/.exec(part);
    if (range && net.isIPv4(range[1]) && net.isIPv4(range[2])) out.push([range[1], range[2]]);
    else if (cidr && net.isIP(cidr[1])) out.push([cidr[1], Number(cidr[2])]);
  }
  return out;
}

/**
 * A host as a request named it, as the lists hold it, or why it is not one.
 * An address, in brackets or not, is never a host: the lists name sites.
 * @param {string} raw
 * @returns {{ host: string } | { why: 'ip-literal'|'bad-host' }}
 */
export function hostOf(raw) {
  if (raw.startsWith('[') || net.isIP(raw)) return { why: 'ip-literal' };
  const host = raw.toLowerCase().replace(/\.$/, '');
  if (net.isIP(host)) return { why: 'ip-literal' };
  return HOST_RE.test(host) ? { host } : { why: 'bad-host' };
}

/**
 * @typedef {object} Verdict
 * @property {'connect'|'http'|'request'} kind
 * @property {string|null} host
 * @property {number|null} port
 * @property {string} [why]  set when it is refused
 * @property {string} [path]  for plain HTTP let through: the origin-form target
 * @property {'unlisted'|'port'|'ip-literal'|null} [would]  let through: under observe, why a list would have refused it
 */

/**
 * What a request line asks for, and whether the lists let it through. No
 * name is looked up here; that is the next decision (refusedAddress).
 *
 * UNDER OBSERVE the lists refuse nothing: what they would have refused is
 * let through with `would` saying why (`unlisted`, `port`, `ip-literal`),
 * and an address asked for by address goes on to the same address check a
 * name's answers do. What no list decides (a request it cannot read, a
 * scheme other than http://, a port of 0) is refused in both modes.
 *
 * @param {string} method
 * @param {string} target
 * @param {{ allow: Set<string>, http: Set<string> }} lists
 * @param {'allowlist'|'observe'} [mode]
 * @returns {Verdict}
 */
export function judge(method, target, { allow, http }, mode = 'allowlist') {
  const watching = mode === 'observe';
  if (method === 'CONNECT') {
    const m = /^(\[[^\]]*\]|[^:]+):(\d{1,5})$/.exec(target);
    if (!m) return { kind: 'connect', host: null, port: null, why: 'malformed' };
    const port = Number(m[2]);
    const named = hostOf(m[1]);
    if ('why' in named) {
      const address = m[1].replace(/^\[(.*)\]$/, '$1').toLowerCase();
      if (watching && named.why === 'ip-literal' && net.isIP(address) && port >= 1 && port <= 65535) return { kind: 'connect', host: address, port, would: 'ip-literal' };
      return { kind: 'connect', host: m[1], port, why: named.why };
    }
    if (port !== 443) return watching && port >= 1 && port <= 65535 ? { kind: 'connect', host: named.host, port, would: 'port' } : { kind: 'connect', host: named.host, port, why: 'port' };
    if (!allow.has(named.host)) return watching ? { kind: 'connect', host: named.host, port, would: 'unlisted' } : { kind: 'connect', host: named.host, port, why: 'unlisted' };
    return { kind: 'connect', host: named.host, port, would: null };
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || target.includes('\\')) return { kind: 'request', host: null, port: null, why: 'malformed' };
  /** @type {URL} */
  let url;
  try {
    url = new URL(target);
  } catch {
    return { kind: 'http', host: null, port: null, why: 'malformed' };
  }
  const port = url.port ? Number(url.port) : url.protocol === 'http:' ? 80 : null;
  if (url.protocol !== 'http:') return { kind: 'http', host: url.hostname || null, port, why: 'scheme' };
  const path = `${url.pathname}${url.search}`;
  const named = hostOf(url.hostname);
  if ('why' in named) {
    const address = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    if (watching && named.why === 'ip-literal' && net.isIP(address) && port !== null && port >= 1) return { kind: 'http', host: address, port, path, would: 'ip-literal' };
    return { kind: 'http', host: url.hostname, port, why: named.why };
  }
  if (port !== 80) return watching && port !== null && port >= 1 ? { kind: 'http', host: named.host, port, path, would: 'port' } : { kind: 'http', host: named.host, port, why: 'port' };
  if (!http.has(named.host)) return watching ? { kind: 'http', host: named.host, port, path, would: 'unlisted' } : { kind: 'http', host: named.host, port, why: 'unlisted' };
  return { kind: 'http', host: named.host, port, path, would: null };
}

/**
 * Which of the addresses a name has is one this proxy never connects to,
 * by the word a refusal says for it, or null when none is.
 *
 * @param {Array<{ address: string }>} addresses
 * @param {Array<[string, net.BlockList]>} never
 */
export function refusedAddress(addresses, never) {
  for (const { address } of addresses) {
    for (const [why, list] of never) if (list.check(address, family(address))) return why;
  }
  return null;
}

/** @type {Record<number, string>} */
const STATUS = {
  400: 'Bad Request', 403: 'Forbidden', 408: 'Request Timeout', 431: 'Request Header Fields Too Large',
  502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
};

/**
 * What a refusal says to the session, one sentence, by its word.
 * @param {{ kind: string, host: string|null, why: string }} r
 */
function sentence({ kind, host, why }) {
  const site = host ?? 'that';
  switch (why) {
    case 'unlisted': return kind === 'http'
      ? `${site} is not listed for plain HTTP on this machine; reach it over HTTPS.`
      : `${site} is not on the list of sites this machine's sessions may reach.`;
    case 'port': return kind === 'http' ? 'Plain HTTP goes to port 80 only.' : 'Only port 443 is reached through this proxy.';
    case 'ip-literal': return 'An address is not a site: ask for the site by name.';
    case 'bad-host': return `${site} is not a hostname.`;
    case 'scheme': return 'Only CONNECT to port 443, and plain http:// to a site listed for it, go through this proxy.';
    case 'chunked': return 'A plain HTTP request with a chunked body is not forwarded.';
    case 'source': return 'This proxy answers only the sessions on its own network.';
    case 'busy': return `This proxy has ${MAX_CLIENTS} connections open; try again.`;
    case 'too-large': return `The request's headers are over ${HEAD_MAX / 1024} KiB.`;
    case 'slow': return `No complete request headers in ${HEAD_MS / 1000} s.`;
    case 'malformed': return 'That is not a request this proxy reads.';
    default: return `${site} has a ${why} address, which this proxy never connects to.`;
  }
}

/**
 * A response with a one-line body, ending the connection.
 * @param {number} code @param {string} body
 */
function answer(code, body) {
  const text = `${body}\n`;
  return `HTTP/1.1 ${code} ${STATUS[code]}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`;
}

/** Headers a forwarded request does not carry on: this hop's, and the Host the proxy writes itself. */
const HOP = new Set(['host', 'connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'upgrade']);

/**
 * The digest of two lists' text, as the start and reload lines say it and as
 * egress.js works it out from the files it wrote: the first sixteen hex
 * digits of the SHA-256 of the allow list, `\n--\n` and the plain-HTTP list.
 * @param {string} allowText @param {string} httpText
 */
export function listsDigest(allowText, httpText) {
  return createHash('sha256').update(allowText).update('\n--\n').update(httpText).digest('hex').slice(0, 16);
}

/**
 * @typedef {object} ProxyOptions
 * @property {Set<string>} allow  hosts reached by CONNECT to 443
 * @property {Set<string>} [http]  hosts reached by plain HTTP to 80
 * @property {'allowlist'|'observe'} [mode]
 * @property {Array<[string, string]|[string, number]>} [refuse]  the egress subnets, as readRanges gives them
 * @property {ReadonlyArray<readonly [string, number]>} [clients]  the ranges whose clients are answered
 * @property {(host: string, options: { all: true }, done: (err: Error|null, addresses: Array<{ address: string, family: number }>) => void) => void} [lookup]
 * @property {(options: { host: string, port: number }) => net.Socket} [connect]
 * @property {(line: string) => void} [log]  where every line goes: a refusal, a tally, a start or a reload
 * @property {() => number} [now]
 * @property {string} [boot]  this start's id in the lines it prints, 8 hex digits
 */

/**
 * @typedef {object} Tally  one key's minute: a client, a site, a port and a kind
 * @property {number} n  let through
 * @property {number} r  refused
 * @property {number} first @property {number} last
 * @property {number|null} lastRefused
 * @property {string|null} why  the last refusal's word
 * @property {string|null} would  under observe, why a list would have refused it
 */

/**
 * @typedef {net.Server & {
 *   flush: () => void,
 *   reload: (lists: { allow: Set<string>, http: Set<string> }) => number,
 *   mode: 'allowlist'|'observe',
 *   boot: string,
 * }} Proxy
 */

/**
 * The proxy, as a server not yet listening, with what serve() calls on it:
 * `flush` prints the tally and empties it, and `reload` swaps both lists in
 * whole and says how many open tunnels it closed for them.
 * @param {ProxyOptions} opts
 * @returns {Proxy}
 */
export function createProxy({
  allow: allowGiven, http: httpGiven = new Set(), mode = 'allowlist', refuse = [], clients = PRIVATE,
  lookup = /** @type {any} */ (dns.lookup), connect = net.connect, log = (line) => process.stdout.write(line),
  now = Date.now, boot = randomBytes(4).toString('hex'),
}) {
  /** The lists, swapped whole by reload, never changed in place. */
  let lists = { allow: allowGiven, http: httpGiven };
  const answered = new net.BlockList();
  for (const [base, bits] of clients) answered.addSubnet(base, bits, family(base));
  /** @type {Array<[string, net.BlockList]>} */
  const never = NEVER.map(([why, ranges]) => {
    const list = new net.BlockList();
    for (const [base, bits, type] of ranges) list.addSubnet(base, bits, type);
    return [why, list];
  });
  const subnets = new net.BlockList();
  for (const [first, last] of refuse) {
    if (typeof last === 'number') subnets.addSubnet(first, last, family(first));
    else subnets.addRange(first, last, 'ipv4');
  }
  never.push(['egress-subnet', subnets]);
  let open = 0;

  // ── The tally (header, "AND WHAT IT WAS ASKED FOR") ──
  /** @type {Map<string, Tally & { src: string, host: string, port: number, kind: string }>} */
  let tally = new Map();
  let dropped = 0;
  let seq = 0;
  /**
   * One request, counted: let through, or refused and why. Only a request
   * that named a site and a port and was a tunnel or a plain request:
   * nothing else says where a session was trying to go.
   * @param {{ src: string|null, host: string|null, port: number|null, kind: string, why?: string|null, would?: string|null }} r
   */
  const count = (r) => {
    if (!r.src || !r.host || !Number.isInteger(r.port) || (r.kind !== 'connect' && r.kind !== 'http')) return;
    const host = r.host.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    const key = `${r.src}|${host}|${r.port}|${r.kind}`;
    const at = now();
    let t = tally.get(key);
    if (!t) {
      if (tally.size >= TALLY_MAX) { dropped += 1; return; }
      t = { src: r.src, host, port: /** @type {number} */ (r.port), kind: r.kind, n: 0, r: 0, first: at, last: at, lastRefused: null, why: null, would: null };
      tally.set(key, t);
    }
    t.last = at;
    if (r.why) {
      t.r += 1;
      t.lastRefused = at;
      t.why = r.why;
    } else {
      t.n += 1;
      t.would = r.would ?? null;
    }
  };
  const flush = () => {
    const was = tally;
    tally = new Map();
    for (const t of was.values()) {
      seq += 1;
      log(`${JSON.stringify({ t: 'tally', boot, seq, src: t.src, host: t.host, port: t.port, kind: t.kind, n: t.n, r: t.r, first: t.first, last: t.last, lastRefused: t.lastRefused, why: t.why, would: t.would })}\n`);
    }
    if (dropped) {
      seq += 1;
      log(`${JSON.stringify({ t: 'overflow', boot, seq, n: dropped })}\n`);
      dropped = 0;
    }
  };

  /**
   * The tunnels and forwarded requests open now, and where each goes, so a
   * reload can close the ones its new lists no longer allow.
   * @type {Map<net.Socket, { src: string, host: string, port: number, kind: string, upstream: net.Socket }>}
   */
  const through = new Map();

  /**
   * Say no, in a line on stdout and an answer to the client, and close it.
   * @param {net.Socket} socket @param {number} code
   * @param {{ src: string|null, host: string|null, port: number|null, kind: string, why: string }} r
   */
  const refuseWith = (socket, code, r) => {
    log(`${JSON.stringify({ src: r.src, host: r.host, port: r.port, kind: r.kind, why: r.why })}\n`);
    count(r);
    end(socket, code, sentence(r));
  };
  /** @param {net.Socket} socket @param {number} code @param {string} body */
  const end = (socket, code, body) => {
    if (socket.destroyed) return;
    socket.end(answer(code, body));
    // Read on, and drop, whatever else it sends, so its own close is seen
    // and its place of the 64 is freed at once; and one that never closes
    // its side is closed for it.
    socket.removeAllListeners('data');
    socket.resume();
    setTimeout(() => socket.destroy(), 2_000).unref();
  };

  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    const src = socket.remoteAddress ?? null;
    if (!src || !answered.check(src, family(src))) return refuseWith(socket, 403, { src, host: null, port: null, kind: 'client', why: 'source' });
    if (open >= MAX_CLIENTS) return refuseWith(socket, 503, { src, host: null, port: null, kind: 'client', why: 'busy' });
    open += 1;
    socket.once('close', () => { open -= 1; });

    let head = Buffer.alloc(0);
    /** Stop reading headers: they are all here, or there will be no request. */
    const stop = () => { socket.off('data', read); socket.pause(); clearTimeout(late); };
    const late = setTimeout(() => { stop(); refuseWith(socket, 408, { src, host: null, port: null, kind: 'request', why: 'slow' }); }, HEAD_MS);
    socket.once('close', () => clearTimeout(late));
    /** @param {Buffer} chunk */
    const read = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf('\r\n\r\n');
      if (at < 0 ? head.length >= HEAD_MAX : at + 4 > HEAD_MAX) {
        stop();
        return refuseWith(socket, 431, { src, host: null, port: null, kind: 'request', why: 'too-large' });
      }
      if (at < 0) return;
      stop();
      handle(socket, src, head.subarray(0, at).toString('latin1'), head.subarray(at + 4));
    };
    socket.on('data', read);
  });

  /**
   * One request whose headers have all arrived.
   * @param {net.Socket} socket @param {string} src @param {string} text @param {Buffer} rest  what came after the headers
   */
  const handle = (socket, src, text, rest) => {
    const [line, ...fields] = text.split('\r\n');
    const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
    const headers = fields.map((f) => /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/.exec(f));
    if (!m || headers.some((h) => !h)) return refuseWith(socket, 400, { src, host: null, port: null, kind: 'request', why: 'malformed' });
    const verdict = judge(m[1], m[2], lists, mode);
    const { kind, host, port } = verdict;
    if (verdict.why) return refuseWith(socket, verdict.why === 'malformed' ? 400 : 403, { src, host, port, kind, why: verdict.why });
    /** @type {Array<[string, string]>} */
    const kept = /** @type {RegExpExecArray[]} */ (headers).map((h) => [h[1], h[2]]);
    /** @type {number} */
    let body = 0;
    if (kind === 'http') {
      const named = (/** @type {string} */ n) => kept.filter(([k]) => k.toLowerCase() === n).map(([, v]) => v);
      if (named('transfer-encoding').length) return refuseWith(socket, 400, { src, host, port, kind, why: 'chunked' });
      const lengths = named('content-length');
      if (lengths.length > 1 || (lengths.length === 1 && !/^\d{1,12}$/.test(lengths[0]))) return refuseWith(socket, 400, { src, host, port, kind, why: 'malformed' });
      body = lengths.length ? Number(lengths[0]) : 0;
    }
    // AN ADDRESS ASKED FOR BY ADDRESS (observe alone lets one this far) is
    // checked as itself: no lookup, so nothing between the check and the
    // connection can answer another one.
    const find = net.isIP(/** @type {string} */ (host))
      ? (/** @type {string} */ h, /** @type {any} */ _o, /** @type {(e: Error|null, a: Array<{ address: string, family: number }>) => void} */ done) => done(null, [{ address: h, family: net.isIPv6(h) ? 6 : 4 }])
      : lookup;
    find(/** @type {string} */ (host), { all: true }, (err, addresses) => {
      if (socket.destroyed) return;
      if (err || !addresses?.length) return end(socket, 502, `${host} could not be looked up: ${err ? /** @type {any} */ (err).code ?? err.message : 'no address'}.`);
      const why = refusedAddress(addresses, never);
      if (why) return refuseWith(socket, 403, { src, host, port, kind, why });
      count({ src, host, port, kind, would: verdict.would ?? null });
      // IPv4 first: the default network a proxy leaves by has no IPv6 subnet.
      const to = (addresses.find((a) => a.family === 4) ?? addresses[0]).address;
      const upstream = connect({ host: to, port: /** @type {number} */ (port) });
      let connected = false;
      const slow = setTimeout(() => { upstream.destroy(); end(socket, 504, `${host} did not answer in ${CONNECT_MS / 1000} s.`); }, CONNECT_MS);
      upstream.on('error', (e) => {
        clearTimeout(slow);
        if (connected) socket.destroy();
        else end(socket, 502, `${host} could not be reached: ${/** @type {any} */ (e).code ?? e.message}.`);
      });
      // ENDED, NOT DESTROYED, when one side closes cleanly: what the other
      // side has still to write is written first.
      socket.once('close', (failed) => { clearTimeout(slow); through.delete(socket); if (failed || !connected) upstream.destroy(); else upstream.end(); });
      // Before it connected, the client has its 502 or 504 on the way, and
      // destroying it here would cut that short.
      upstream.once('close', (failed) => { if (!connected) return; if (failed) socket.destroy(); else socket.end(); });
      upstream.once('connect', () => {
        connected = true;
        clearTimeout(slow);
        through.set(socket, { src, host: /** @type {string} */ (host), port: /** @type {number} */ (port), kind, upstream });
        for (const s of [socket, upstream]) s.setTimeout(IDLE_MS, () => { socket.destroy(); upstream.destroy(); });
        if (kind === 'connect') {
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
          if (rest.length) upstream.write(rest);
          socket.pipe(upstream);
          upstream.pipe(socket);
          return;
        }
        // PLAIN HTTP: this request, to this site, and nothing after it.
        const sent = kept.filter(([k]) => !HOP.has(k.toLowerCase())).map(([k, v]) => `${k}: ${v}\r\n`).join('');
        // The Host it was checked as, with its port where that is not 80
        // (only under observe), an IPv6 address in brackets.
        const named = net.isIPv6(/** @type {string} */ (host)) ? `[${host}]` : host;
        const hostLine = port === 80 ? named : `${named}:${port}`;
        // As latin1, the way the headers were read, so a byte in a header
        // value goes on as the byte it was.
        upstream.write(`${m[1]} ${verdict.path} HTTP/1.1\r\nHost: ${hostLine}\r\n${sent}Connection: close\r\n\r\n`, 'latin1');
        let left = body;
        const feed = (/** @type {Buffer} */ chunk) => {
          if (left <= 0) return;
          const part = chunk.subarray(0, left);
          left -= part.length;
          upstream.write(part);
        };
        feed(rest);
        socket.on('data', feed);
        socket.resume();
        upstream.pipe(socket);
      });
    });
  };

  /**
   * New lists, in place of the old ones whole. Under allowlist, every tunnel
   * or forwarded request open to a site they no longer allow is closed and
   * said as a refusal, `removed`; under observe nothing is, since nothing is
   * refused for a list there. Returns how many it closed.
   * @param {{ allow: Set<string>, http: Set<string> }} next
   */
  const reload = (next) => {
    lists = next;
    if (mode === 'observe') return 0;
    let closed = 0;
    for (const [socket, t] of through) {
      const still = t.kind === 'connect' ? next.allow.has(t.host) : next.http.has(t.host);
      if (still) continue;
      through.delete(socket);
      log(`${JSON.stringify({ src: t.src, host: t.host, port: t.port, kind: t.kind, why: 'removed' })}\n`);
      count({ src: t.src, host: t.host, port: t.port, kind: t.kind, why: 'removed' });
      socket.destroy();
      t.upstream.destroy();
      closed += 1;
    }
    return closed;
  };

  return Object.assign(server, { flush, reload, mode, boot });
}

/**
 * Both lists from `dir`, as text and as hosts.
 * @param {string} dir
 */
function readLists(dir) {
  const allowText = readFileSync(`${dir}/allow.list`, 'utf8');
  const httpText = readFileSync(`${dir}/http.list`, 'utf8');
  return { allowText, httpText, allow: readList(allowText), http: readList(httpText) };
}

/**
 * What the image runs, but for the signals: read the lists from `dir`, say
 * the start line, listen, and print the tally every FLUSH_MS. `reload`
 * reads the lists again (main sends SIGHUP here); `stop` prints the tally
 * one last time and closes (main sends SIGTERM here). Throws when the lists
 * cannot be read at the start, as the box's proxy then has nothing to say.
 *
 * @param {{ dir?: string, port?: number, host?: string, mode?: 'allowlist'|'observe' } & Omit<ProxyOptions, 'allow'|'http'|'mode'>} [o]
 */
export function serve({ dir = LISTS, port = PORT, host = '0.0.0.0', mode = 'allowlist', log = (line) => process.stdout.write(line), ...rest } = {}) {
  const first = readLists(dir);
  const proxy = createProxy({ ...rest, allow: first.allow, http: first.http, mode, log });
  /** The human line, for a person reading `podman logs`. @param {{ allow: Set<string>, http: Set<string> }} l */
  const sizes = (l) => `${l.allow.size} sites by CONNECT to 443, ${l.http.size} by plain HTTP`;
  const ready = new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(port, host, () => {
      log(`${JSON.stringify({ t: 'start', boot: proxy.boot, mode, digest: listsDigest(first.allowText, first.httpText), allow: first.allow.size, http: first.http.size })}\n`);
      log(`agent-egress: ${mode === 'observe' ? 'watching: ' : ''}${sizes(first)}. Accepting connections on ${host}:${/** @type {net.AddressInfo} */ (proxy.address()).port}.\n`);
      resolve(/** @type {net.AddressInfo} */ (proxy.address()).port);
    });
  });
  const timer = setInterval(() => proxy.flush(), FLUSH_MS);
  timer.unref();
  return {
    proxy,
    /** @type {Promise<number>} the port it listens on */
    ready,
    reload() {
      let next;
      try {
        next = readLists(dir);
      } catch (e) {
        log(`${JSON.stringify({ t: 'reload', ok: false, why: String(/** @type {any} */ (e).code ?? /** @type {Error} */ (e).message) })}\n`);
        return false;
      }
      const closed = proxy.reload({ allow: next.allow, http: next.http });
      log(`${JSON.stringify({ t: 'reload', ok: true, digest: listsDigest(next.allowText, next.httpText), allow: next.allow.size, http: next.http.size })}\n`);
      log(`agent-egress: lists read again: ${sizes(next)}${closed ? `; ${closed} open to a site no longer listed closed` : ''}.\n`);
      return true;
    },
    stop() {
      clearInterval(timer);
      proxy.flush();
      proxy.close();
    },
  };
}

/** The box's proxy: serve() on the box's port and lists, and the signals wired to it. */
function main() {
  /** @type {ReturnType<typeof serve>} */
  let running;
  try {
    running = serve({
      // Any other word is the limit: a proxy told something it does not know
      // refuses rather than watches.
      mode: process.env.AGENT_EGRESS_MODE === 'observe' ? 'observe' : 'allowlist',
      refuse: readRanges(process.env.AGENT_EGRESS_REFUSE ?? ''),
    });
  } catch (e) {
    process.stderr.write(`agent-egress: cannot read the lists in ${LISTS}: ${/** @type {any} */ (e).code ?? e}\n`);
    process.exit(1);
  }
  running.ready.catch((e) => {
    process.stderr.write(`agent-egress: cannot listen on 0.0.0.0:${PORT}: ${/** @type {any} */ (e).code ?? e.message}\n`);
    process.exit(1);
  });
  // PID 1 in its container, where a signal has no default action: without
  // these, `podman stop` waited its ten seconds and then killed it, and the
  // minute's tally went with it. The hub stops a proxy with `-t 5` and reads
  // its log before removing it (egress.js), so this last flush is kept.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { running.stop(); process.exit(0); });
  process.on('SIGHUP', () => running.reload());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
