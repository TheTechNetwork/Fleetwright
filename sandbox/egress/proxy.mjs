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
// WHAT IT PRINTS: `Accepting connections` once it listens, which is what
// egress.js waits for before a launch counts the proxy as up (LISTENING),
// and one JSON line on stdout for every refusal, `src`, `host`, `port`,
// `kind`, `why`, with null where it could not tell. Nothing for a request it
// let through. `podman logs agent-egress-proxy-<tag>` reads them.
//
// THE STANDARD LIBRARY ONLY, so the image is Alpine's nodejs and this file.
// It runs as 65534 with no capability, a read-only filesystem and
// no-new-privileges (egress.js proxyRunArgs): its port is above 1024 and
// its two lists are readable by anybody, so it needs nothing more.
//
// THE SEAMS a test uses are the options to createProxy: the lists, the
// lookup and the connect it calls, and the client ranges it answers, which
// a test widens to loopback because that is where it runs. Nothing here
// reads a flag or a variable that would do that on a box.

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
 */

/**
 * What a request line asks for, and whether the lists let it through. No
 * name is looked up here; that is the next decision (refusedAddress).
 *
 * @param {string} method
 * @param {string} target
 * @param {{ allow: Set<string>, http: Set<string> }} lists
 * @returns {Verdict}
 */
export function judge(method, target, { allow, http }) {
  if (method === 'CONNECT') {
    const m = /^(\[[^\]]*\]|[^:]+):(\d{1,5})$/.exec(target);
    if (!m) return { kind: 'connect', host: null, port: null, why: 'malformed' };
    const port = Number(m[2]);
    const named = hostOf(m[1]);
    if ('why' in named) return { kind: 'connect', host: m[1], port, why: named.why };
    if (port !== 443) return { kind: 'connect', host: named.host, port, why: 'port' };
    if (!allow.has(named.host)) return { kind: 'connect', host: named.host, port, why: 'unlisted' };
    return { kind: 'connect', host: named.host, port };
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
  const named = hostOf(url.hostname);
  if ('why' in named) return { kind: 'http', host: url.hostname, port, why: named.why };
  if (port !== 80) return { kind: 'http', host: named.host, port, why: 'port' };
  if (!http.has(named.host)) return { kind: 'http', host: named.host, port, why: 'unlisted' };
  return { kind: 'http', host: named.host, port, path: `${url.pathname}${url.search}` };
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
 * @typedef {object} ProxyOptions
 * @property {Set<string>} allow  hosts reached by CONNECT to 443
 * @property {Set<string>} [http]  hosts reached by plain HTTP to 80
 * @property {Array<[string, string]|[string, number]>} [refuse]  the egress subnets, as readRanges gives them
 * @property {ReadonlyArray<readonly [string, number]>} [clients]  the ranges whose clients are answered
 * @property {(host: string, options: { all: true }, done: (err: Error|null, addresses: Array<{ address: string, family: number }>) => void) => void} [lookup]
 * @property {(options: { host: string, port: number }) => net.Socket} [connect]
 * @property {(line: string) => void} [log]  where a refusal's JSON line goes
 */

/**
 * The proxy, as a server not yet listening.
 * @param {ProxyOptions} opts
 */
export function createProxy({
  allow, http = new Set(), refuse = [], clients = PRIVATE,
  lookup = /** @type {any} */ (dns.lookup), connect = net.connect, log = (line) => process.stdout.write(line),
}) {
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

  /**
   * Say no, in a line on stdout and an answer to the client, and close it.
   * @param {net.Socket} socket @param {number} code
   * @param {{ src: string|null, host: string|null, port: number|null, kind: string, why: string }} r
   */
  const refuseWith = (socket, code, r) => {
    log(`${JSON.stringify({ src: r.src, host: r.host, port: r.port, kind: r.kind, why: r.why })}\n`);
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
    const verdict = judge(m[1], m[2], { allow, http });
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
    lookup(/** @type {string} */ (host), { all: true }, (err, addresses) => {
      if (socket.destroyed) return;
      if (err || !addresses?.length) return end(socket, 502, `${host} could not be looked up: ${err ? /** @type {any} */ (err).code ?? err.message : 'no address'}.`);
      const why = refusedAddress(addresses, never);
      if (why) return refuseWith(socket, 403, { src, host, port, kind, why });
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
      socket.once('close', (failed) => { clearTimeout(slow); if (failed || !connected) upstream.destroy(); else upstream.end(); });
      // Before it connected, the client has its 502 or 504 on the way, and
      // destroying it here would cut that short.
      upstream.once('close', (failed) => { if (!connected) return; if (failed) socket.destroy(); else socket.end(); });
      upstream.once('connect', () => {
        connected = true;
        clearTimeout(slow);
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
        // As latin1, the way the headers were read, so a byte in a header
        // value goes on as the byte it was.
        upstream.write(`${m[1]} ${verdict.path} HTTP/1.1\r\nHost: ${host}\r\n${sent}Connection: close\r\n\r\n`, 'latin1');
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
  return server;
}

/** Read the lists, listen, and say so: what the image runs. */
function main() {
  /** @type {Record<string, Set<string>>} */
  const lists = {};
  for (const name of ['allow', 'http']) {
    const file = `${LISTS}/${name}.list`;
    try {
      lists[name] = readList(readFileSync(file, 'utf8'));
    } catch (e) {
      process.stderr.write(`agent-egress: cannot read ${file}: ${/** @type {any} */ (e).code ?? e}\n`);
      process.exit(1);
    }
  }
  const server = createProxy({ allow: lists.allow, http: lists.http, refuse: readRanges(process.env.AGENT_EGRESS_REFUSE ?? '') });
  server.on('error', (e) => {
    process.stderr.write(`agent-egress: cannot listen on 0.0.0.0:${PORT}: ${/** @type {any} */ (e).code ?? e.message}\n`);
    process.exit(1);
  });
  // PID 1 in its container, where a signal has no default action: without
  // these, `podman stop` waited its ten seconds and then killed it.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
  server.listen(PORT, '0.0.0.0', () => {
    process.stdout.write(`agent-egress: ${lists.allow.size} sites by CONNECT to 443, ${lists.http.size} by plain HTTP. Accepting connections on 0.0.0.0:${PORT}.\n`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
