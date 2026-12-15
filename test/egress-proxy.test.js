// The egress proxy itself (sandbox/egress/proxy.mjs), run for real on
// loopback: what it lets through, what it refuses, and the line it prints
// for each refusal.
//
//   node --test test/egress-proxy.test.js
//
// Two things are not the box's here, through createProxy's own options: the
// lookup, so a name can be made to answer any address without asking DNS,
// and the connect, so a tunnel that was let through reaches a server on
// loopback instead of the internet. And the clients it answers include
// loopback, because that is where this runs; the one test of who it answers
// leaves that out. What podman does with the proxy is CI's to show
// (scripts/egress-smoke.mjs); what is held here is every decision the proxy
// makes about a request.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createProxy, embedded, listsDigest, serve } from '../sandbox/egress/proxy.mjs';

/** A public address the lookup answers for a name the test does not set. */
const PUBLIC = '93.184.215.14';

/**
 * A server on loopback standing in for every site: it echoes what a tunnel
 * sends, and for plain HTTP it keeps what it was sent and answers once.
 * @param {import('node:test').TestContext} t
 */
async function site(t) {
  /** @type {string[]} */
  const got = [];
  const server = net.createServer((s) => {
    let text = '';
    s.on('data', (d) => {
      text += d.toString('latin1');
      if (text.startsWith('GET ') || text.startsWith('POST ')) {
        if (!text.includes('\r\n\r\n')) return;
        got.push(text);
        s.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi');
      } else {
        s.write(d);
      }
    });
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  return { port: /** @type {net.AddressInfo} */ (server.address()).port, got };
}

/**
 * The proxy on loopback, with the lists and the addresses a name resolves to
 * as given, every refusal line kept, and every connection it opens sent to
 * `to` and written down.
 * @param {import('node:test').TestContext} t
 * @param {{ allow?: string[], http?: string[], names?: Record<string, string|string[]>, refuse?: any[], clients?: any[], to?: number, mode?: 'allowlist'|'observe', lan?: boolean, now?: () => number }} [o]
 */
async function proxy(t, { allow = ['api.anthropic.com', 'github.com'], http = [], names = {}, refuse = [], clients = [['127.0.0.0', 8]], to = 0, mode = /** @type {'allowlist'|'observe'} */ ('allowlist'), lan = false, now = Date.now } = {}) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const looked = [];
  /** @type {Array<{ host: string, port: number }>} */
  const opened = [];
  const server = createProxy({
    allow: new Set(allow), http: new Set(http), refuse, clients, mode, lan, now,
    lookup: (host, _opts, done) => {
      looked.push(host);
      const answer = names[host] ?? PUBLIC;
      setImmediate(() => done(null, [answer].flat().map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }))));
    },
    connect: (opts) => {
      opened.push(opts);
      return net.connect(to, '127.0.0.1');
    },
    log: (line) => { lines.push(line); },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  const port = /** @type {net.AddressInfo} */ (server.address()).port;
  return { port, lines, looked, opened, server };
}

/**
 * Send `text` to the proxy and read until it closes, or until `until`
 * matches what came back.
 * @param {number} port @param {string|Buffer} text @param {RegExp} [until]
 * @returns {Promise<string>}
 */
function ask(port, text, until) {
  return new Promise((resolve, reject) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    const timer = setTimeout(() => { s.destroy(); resolve(got); }, 5_000);
    s.on('data', (d) => {
      got += d.toString('latin1');
      if (until?.test(got)) { clearTimeout(timer); s.destroy(); resolve(got); }
    });
    s.on('close', () => { clearTimeout(timer); resolve(got); });
    s.on('error', (e) => { clearTimeout(timer); got ? resolve(got) : reject(e); });
  });
}

/** The status line of an answer. @param {string} text */
const status = (text) => text.split('\r\n')[0];
/** The refusal lines the proxy printed, read back. @param {string[]} lines */
const refusals = (lines) => lines.map((l) => JSON.parse(l));

test('a CONNECT to a listed site on 443 is answered 200 and carries bytes both ways, to the address that was checked', async (t) => {
  const s = await site(t);
  const p = await proxy(t, { to: s.port });
  // The first bytes of the tunnel arrive with the request, as a client that
  // does not wait for the 200 sends them.
  const got = await ask(p.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\nhello through', /hello through$/);
  assert.equal(got, 'HTTP/1.1 200 Connection established\r\n\r\nhello through');
  assert.deepEqual(p.looked, ['api.anthropic.com']);
  assert.deepEqual(p.opened, [{ host: PUBLIC, port: 443 }], 'one lookup, and the connection goes to the address it answered');
  // And a LAN address only where the machine lets its sessions reach its own
  // network (protocol 33); before that it was a site like any other.
  const lan = await proxy(t, { to: s.port, names: { 'github.com': '192.168.1.20' }, lan: true });
  assert.equal(status(await ask(lan.port, 'CONNECT github.com:443 HTTP/1.1\r\n\r\n', /\r\n\r\n/)), 'HTTP/1.1 200 Connection established');
  assert.deepEqual(lan.opened, [{ host: '192.168.1.20', port: 443 }]);
  assert.deepEqual([...p.lines, ...lan.lines], [], 'nothing let through is printed');
});

test('a site off the list, another port, an address, and a name that answers an address it must not reach are each refused with 403 and a line', async (t) => {
  const p = await proxy(t, {
    names: {
      'api.anthropic.com': '127.0.0.1',
      'github.com': ['140.82.112.3', '169.254.169.254'],
      'claude.ai': 'fe80::1',
      'claude.com': '10.88.0.5',
      'platform.claude.com': '10.89.202.7',
      'registry.npmjs.org': '::ffff:127.0.0.1',
      'objects.githubusercontent.com': '0.0.0.0',
      'raw.githubusercontent.com': '224.0.0.251',
    },
    allow: ['api.anthropic.com', 'github.com', 'claude.ai', 'claude.com', 'platform.claude.com', 'registry.npmjs.org', 'objects.githubusercontent.com', 'raw.githubusercontent.com'],
    // The egress subnets as egress.js hands them over: counted up from the first person's.
    refuse: [['10.89.201.0', '10.90.8.255']],
  });
  const cases = /** @type {Array<[string, object]>} */ ([
    ['example.com:443', { host: 'example.com', port: 443, why: 'unlisted' }],
    ['github.com:80', { host: 'github.com', port: 80, why: 'port' }],
    ['140.82.112.3:443', { host: '140.82.112.3', port: 443, why: 'ip-literal' }],
    ['[::1]:443', { host: '[::1]', port: 443, why: 'ip-literal' }],
    ['api.anthropic.com:443', { host: 'api.anthropic.com', port: 443, why: 'loopback' }],
    // Any address of the name, not only the first.
    ['github.com:443', { host: 'github.com', port: 443, why: 'link-local' }],
    ['claude.ai:443', { host: 'claude.ai', port: 443, why: 'link-local' }],
    ['claude.com:443', { host: 'claude.com', port: 443, why: 'podman' }],
    ['platform.claude.com:443', { host: 'platform.claude.com', port: 443, why: 'egress-subnet' }],
    ['registry.npmjs.org:443', { host: 'registry.npmjs.org', port: 443, why: 'loopback' }],
    ['objects.githubusercontent.com:443', { host: 'objects.githubusercontent.com', port: 443, why: 'unspecified' }],
    ['raw.githubusercontent.com:443', { host: 'raw.githubusercontent.com', port: 443, why: 'multicast' }],
  ]);
  for (const [target, want] of cases) {
    const got = await ask(p.port, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    assert.equal(status(got), 'HTTP/1.1 403 Forbidden', target);
    assert.deepEqual(refusals(p.lines).at(-1), { src: '127.0.0.1', kind: 'connect', ...want }, target);
  }
  assert.equal(p.lines.length, cases.length, 'one line for each refusal');
  assert.deepEqual(p.opened, [], 'and no connection opened for any of them');
});

// THE MACHINE'S OWN NETWORK (protocol 33, docs/egress.md): refused unless
// the box's switch is on, after the lookup, by the same check as loopback,
// with a word and a sentence that say it was that and not the list.
test('a listed name that answers this machine’s own network is refused as lan, and one that answers anywhere else is not', async (t) => {
  const s = await site(t);
  const lanNames = {
    'rfc1918-a.example.com': '10.1.2.3',
    'rfc1918-b.example.com': '172.20.5.4',
    'rfc1918-c.example.com': '192.168.1.1',
    'cgnat.example.com': '100.100.100.100',
    'ula.example.com': 'fd12:3456::1',
    'site-local.example.com': 'fec0::1',
    'mapped.example.com': '::ffff:192.168.1.1',
    'mapped-hex.example.com': '::ffff:c0a8:101',
    'nat64.example.com': '64:ff9b::c0a8:101',
    'nat64-local.example.com': '64:ff9b:1::a00:1',
    // One answer of several is enough: the check is of every address.
    'mixed.example.com': ['93.184.215.14', '10.0.0.7'],
  };
  const elsewhere = {
    'edge-172.example.com': '172.32.0.1',
    'edge-cgnat.example.com': '100.128.0.1',
    'edge-192.example.com': '192.169.1.1',
    // Clash-style fake addresses: refusing these would refuse every site on a box behind one.
    'fake-ip.example.com': '198.18.0.1',
    'nat64-public.example.com': '64:ff9b::808:808',
    'v6.example.com': '2606:4700::1111',
  };
  const allow = [...Object.keys(lanNames), ...Object.keys(elsewhere)];
  const p = await proxy(t, { allow, names: { ...lanNames, ...elsewhere }, to: s.port });
  for (const name of Object.keys(lanNames)) {
    const got = await ask(p.port, `CONNECT ${name}:443 HTTP/1.1\r\n\r\n`);
    assert.equal(status(got), 'HTTP/1.1 403 Forbidden', name);
    assert.match(got, new RegExp(`${name.replace(/\./g, '\\.')} has an address on this machine's own network, which its sessions may not reach unless whoever runs the machine allows it\\.\\n$`), name);
    assert.deepEqual(refusals(p.lines).at(-1), { src: '127.0.0.1', host: name, port: 443, kind: 'connect', why: 'lan' }, name);
  }
  assert.deepEqual(p.opened, [], 'no connection opened for any of them');
  for (const name of Object.keys(elsewhere)) {
    assert.equal(status(await ask(p.port, `CONNECT ${name}:443 HTTP/1.1\r\n\r\nx`, /x$/)), 'HTTP/1.1 200 Connection established', name);
  }
  // Plain HTTP the same way.
  const plain = await proxy(t, { http: ['rfc1918-c.example.com'], names: lanNames, to: s.port });
  assert.equal(status(await ask(plain.port, 'GET http://rfc1918-c.example.com/ HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden');
  assert.equal(refusals(plain.lines).at(-1).why, 'lan');
  // The switch on lets every one of them through, and nothing else it never connects to.
  const on = await proxy(t, { allow, names: { ...lanNames, 'loopy.example.com': '127.0.0.1', 'v4in6.example.com': '64:ff9b::7f00:1' }, lan: true, to: s.port });
  for (const name of Object.keys(lanNames)) {
    assert.equal(status(await ask(on.port, `CONNECT ${name}:443 HTTP/1.1\r\n\r\nx`, /x$/)), 'HTTP/1.1 200 Connection established', name);
  }
  const never = await proxy(t, {
    allow: ['loopy.example.com', 'v4in6.example.com', 'podman.example.com', 'peer.example.com'],
    names: { 'loopy.example.com': '127.0.0.1', 'v4in6.example.com': '64:ff9b::7f00:1', 'podman.example.com': '10.88.0.5', 'peer.example.com': '10.89.202.7' },
    refuse: [['10.89.201.0', '10.90.8.255']], lan: true,
  });
  for (const [name, why] of [['loopy.example.com', 'loopback'], ['v4in6.example.com', 'loopback'], ['podman.example.com', 'podman'], ['peer.example.com', 'egress-subnet']]) {
    assert.equal(status(await ask(never.port, `CONNECT ${name}:443 HTTP/1.1\r\n\r\n`)), 'HTTP/1.1 403 Forbidden', name);
    assert.equal(refusals(never.lines).at(-1).why, why, `${name} says its own word, switch on or off`);
  }
  assert.equal(embedded('64:ff9b::192.168.1.1'), '192.168.1.1');
  assert.equal(embedded('2001:db8::c0a8:101'), null);
});

test('under observe this machine’s own network stays refused, as loopback does, unless its switch is on', async (t) => {
  const s = await site(t);
  const off = await proxy(t, { mode: 'observe', names: { 'nas.example.com': '192.168.1.10' }, to: s.port });
  assert.equal(status(await ask(off.port, 'CONNECT nas.example.com:443 HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden');
  assert.equal(status(await ask(off.port, 'CONNECT 192.168.1.10:8080 HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden');
  assert.deepEqual(refusalsOnly(off.lines).map((l) => [l.host, l.why]), [['nas.example.com', 'lan'], ['192.168.1.10', 'lan']]);
  const on = await proxy(t, { mode: 'observe', names: { 'nas.example.com': '192.168.1.10' }, lan: true, to: s.port });
  assert.equal(status(await ask(on.port, 'CONNECT nas.example.com:443 HTTP/1.1\r\n\r\nx', /x$/)), 'HTTP/1.1 200 Connection established');
});

// PLAIN HTTP WAS FORWARDED (docs/egress.md, "Plain HTTP"): tinyproxy's
// ConnectPort limited CONNECT alone. Now a plain request is refused unless
// its site is listed for it, and a listed one carries that one request.
test('plain HTTP is refused unless its site is on the plain-HTTP list, and a listed one is forwarded as one request in origin-form', async (t) => {
  const s = await site(t);
  const p = await proxy(t, { http: ['deb.debian.org'], to: s.port });
  const refused = await ask(p.port, 'GET http://github.com/ HTTP/1.1\r\nHost: github.com\r\n\r\n');
  assert.equal(status(refused), 'HTTP/1.1 403 Forbidden', 'listed for CONNECT is not listed for plain HTTP');
  assert.deepEqual(refusals(p.lines), [{ src: '127.0.0.1', host: 'github.com', port: 80, kind: 'http', why: 'unlisted' }]);

  // A second request pipelined behind the first, naming another site in its
  // own Host header, is not sent anywhere.
  const got = await ask(p.port, 'GET http://deb.debian.org/debian/dists/trixie/InRelease?x=1 HTTP/1.1\r\nHost: elsewhere.example\r\nProxy-Connection: keep-alive\r\nUser-Agent: apt\r\n\r\nGET http://deb.debian.org/again HTTP/1.1\r\nHost: cdn-customer.example\r\n\r\n', /hi$/);
  assert.equal(got.split('\r\n\r\n')[1], 'hi');
  assert.deepEqual(s.got, ['GET /debian/dists/trixie/InRelease?x=1 HTTP/1.1\r\nHost: deb.debian.org\r\nUser-Agent: apt\r\nConnection: close\r\n\r\n']);
  assert.deepEqual(p.opened, [{ host: PUBLIC, port: 80 }]);
  assert.equal(p.lines.length, 1, 'the forwarded one is not printed');
  // Only port 80, and only http://.
  for (const [line, why] of [['GET http://deb.debian.org:8080/ HTTP/1.1', 'port'], ['GET https://deb.debian.org/ HTTP/1.1', 'scheme']]) {
    assert.equal(status(await ask(p.port, `${line}\r\n\r\n`)), 'HTTP/1.1 403 Forbidden', line);
    assert.equal(refusals(p.lines).at(-1).why, why);
  }
});

test('a host in capitals or with a trailing dot is the same host', async (t) => {
  const s = await site(t);
  const p = await proxy(t, { http: ['deb.debian.org'], to: s.port });
  assert.equal(status(await ask(p.port, 'CONNECT API.Anthropic.COM.:443 HTTP/1.1\r\n\r\n', /\r\n\r\n/)), 'HTTP/1.1 200 Connection established');
  await ask(p.port, 'GET http://Deb.Debian.ORG./ HTTP/1.1\r\n\r\n', /hi$/);
  assert.deepEqual(p.looked, ['api.anthropic.com', 'deb.debian.org']);
  assert.match(s.got[0], /^GET \/ HTTP\/1\.1\r\nHost: deb\.debian\.org\r\n/);
  assert.deepEqual(p.lines, []);
});

test('headers over 8 KiB are answered 431', async (t) => {
  const p = await proxy(t);
  const got = await ask(p.port, `CONNECT api.anthropic.com:443 HTTP/1.1\r\nX-Pad: ${'a'.repeat(9000)}`);
  assert.equal(status(got), 'HTTP/1.1 431 Request Header Fields Too Large');
  assert.deepEqual(refusals(p.lines), [{ src: '127.0.0.1', host: null, port: null, kind: 'request', why: 'too-large' }]);
  assert.deepEqual(p.looked, []);
});

test('a client outside the private ranges is refused before it is read', async (t) => {
  // The ranges a box answers, without the loopback the other tests add.
  const p = await proxy(t, { clients: [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]] });
  const got = await ask(p.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
  assert.equal(status(got), 'HTTP/1.1 403 Forbidden');
  assert.deepEqual(refusals(p.lines), [{ src: '127.0.0.1', host: null, port: null, kind: 'client', why: 'source' }]);
  assert.deepEqual(p.looked, []);
});

test('the 65th client at once is refused, and a place freed is taken again', async (t) => {
  const p = await proxy(t);
  /** @type {net.Socket[]} */
  const held = [];
  t.after(() => { for (const s of held) s.destroy(); });
  for (let i = 0; i < 64; i++) {
    held.push(await new Promise((r) => { const s = net.connect(p.port, '127.0.0.1', () => r(s)); }));
  }
  /** How many connections the proxy holds, asked again until `done` says so. @param {(n: number) => boolean} done */
  const until = async (done) => {
    for (;;) {
      const n = await new Promise((r) => p.server.getConnections((_e, c) => r(c)));
      if (done(n)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  // Until the proxy has accepted all 64, the next could take a place.
  await until((n) => n >= 64);
  const got = await ask(p.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
  assert.equal(status(got), 'HTTP/1.1 503 Service Unavailable');
  assert.deepEqual(refusals(p.lines), [{ src: '127.0.0.1', host: null, port: null, kind: 'client', why: 'busy' }]);
  held.pop()?.destroy();
  await until((n) => n < 64);
  assert.equal(status(await ask(p.port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden', 'answered again, and refused for its list');
});

// ── Observe, the tally and the reload (round 3, docs/egress.md) ─────────────

/** The lines that are a tally, an overflow, a start or a reload, read back. @param {string[]} lines */
const said = (lines) => lines.filter((l) => l.startsWith('{"t":')).map((l) => JSON.parse(l));
/** The refusal lines alone, as before round 3: no `t`. @param {string[]} lines */
const refusalsOnly = (lines) => lines.filter((l) => l.startsWith('{"src"')).map((l) => JSON.parse(l));

test('under observe a site off the list, another port and a public address go through, each tallied with why a list would refuse it', async (t) => {
  const s = await site(t);
  const p = await proxy(t, { mode: 'observe', to: s.port, http: [] });
  for (const target of ['example.com:443', 'github.com:8443', '93.184.215.14:443', '[2606:4700::1111]:443']) {
    const got = await ask(p.port, `CONNECT ${target} HTTP/1.1\r\n\r\nhi`, /hi$/);
    assert.equal(status(got), 'HTTP/1.1 200 Connection established', target);
  }
  // Plain HTTP to a site listed for nothing, on a port other than 80, is forwarded as one request.
  const plain = await ask(p.port, 'GET http://example.org:8080/x?token=secret HTTP/1.1\r\nHost: example.org:8080\r\n\r\n', /hi$/);
  assert.equal(plain.split('\r\n\r\n')[1], 'hi');
  assert.match(s.got[0], /^GET \/x\?token=secret HTTP\/1\.1\r\nHost: example\.org:8080\r\n/);
  assert.deepEqual(p.opened.map((o) => o.port), [443, 8443, 443, 443, 8080]);
  assert.deepEqual(refusalsOnly(p.lines), [], 'nothing was refused, so no refusal line');
  p.server.flush();
  assert.deepEqual(said(p.lines).map((l) => [l.host, l.port, l.kind, l.n, l.r, l.would]), [
    ['example.com', 443, 'connect', 1, 0, 'unlisted'],
    ['github.com', 8443, 'connect', 1, 0, 'port'],
    ['93.184.215.14', 443, 'connect', 1, 0, 'ip-literal'],
    ['2606:4700::1111', 443, 'connect', 1, 0, 'ip-literal'],
    ['example.org', 8080, 'http', 1, 0, 'port'],
  ]);
  assert.doesNotMatch(p.lines.join(''), /token=secret|\/x/, 'the site and port, never the path or the query');
});

test('under observe every refusal that is not the list’s stays: another person’s address, loopback, podman’s network, a chunked body', async (t) => {
  const p = await proxy(t, {
    mode: 'observe',
    names: { 'sneaky.example.com': '127.0.0.1', 'metadata.example.com': '169.254.169.254' },
    refuse: [['10.89.201.0', '10.90.8.255']],
  });
  const cases = /** @type {Array<[string, object]>} */ ([
    ['CONNECT 10.89.202.1:443 HTTP/1.1', { host: '10.89.202.1', port: 443, kind: 'connect', why: 'egress-subnet' }],
    ['CONNECT 169.254.169.254:80 HTTP/1.1', { host: '169.254.169.254', port: 80, kind: 'connect', why: 'link-local' }],
    ['CONNECT 10.88.0.1:443 HTTP/1.1', { host: '10.88.0.1', port: 443, kind: 'connect', why: 'podman' }],
    ['CONNECT sneaky.example.com:22 HTTP/1.1', { host: 'sneaky.example.com', port: 22, kind: 'connect', why: 'loopback' }],
    ['GET http://metadata.example.com/latest/ HTTP/1.1', { host: 'metadata.example.com', port: 80, kind: 'http', why: 'link-local' }],
  ]);
  for (const [line, want] of cases) {
    assert.equal(status(await ask(p.port, `${line}\r\n\r\n`)), 'HTTP/1.1 403 Forbidden', line);
    assert.deepEqual(refusalsOnly(p.lines).at(-1), { src: '127.0.0.1', ...want }, line);
  }
  assert.equal(status(await ask(p.port, 'POST http://example.org/ HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n')), 'HTTP/1.1 400 Bad Request');
  assert.equal(refusalsOnly(p.lines).at(-1).why, 'chunked');
  assert.deepEqual(p.opened, []);
});

test('the tally counts what was let through and what was refused, per client and site, and a flush empties it', async (t) => {
  const s = await site(t);
  let clock = 1_765_800_000_000;
  const p = await proxy(t, { to: s.port, now: () => clock });
  await ask(p.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\nx', /x$/);
  clock += 1000;
  await ask(p.port, 'CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\nx', /x$/);
  clock += 1000;
  await ask(p.port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n');
  clock += 1000;
  await ask(p.port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n');
  // A request it could not read names no site, and is not tallied.
  await ask(p.port, 'NONSENSE\r\n\r\n');
  p.server.flush();
  const first = said(p.lines);
  assert.deepEqual(first.map(({ host, n, r, first: f, last, lastRefused, why, would }) => ({ host, n, r, first: f, last, lastRefused, why, would })), [
    { host: 'api.anthropic.com', n: 2, r: 0, first: 1_765_800_000_000, last: 1_765_800_001_000, lastRefused: null, why: null, would: null },
    { host: 'example.com', n: 0, r: 2, first: 1_765_800_002_000, last: 1_765_800_003_000, lastRefused: 1_765_800_003_000, why: 'unlisted', would: null },
  ]);
  assert.ok(first.every((l) => l.t === 'tally' && l.src === '127.0.0.1' && l.boot === p.server.boot && /^[0-9a-f]{8}$/.test(l.boot)));
  // The refusal lines from before round 3 are still printed, byte for byte.
  assert.deepEqual(p.lines.filter((l) => l.startsWith('{"src"')).slice(0, 2), [
    '{"src":"127.0.0.1","host":"example.com","port":443,"kind":"connect","why":"unlisted"}\n',
    '{"src":"127.0.0.1","host":"example.com","port":443,"kind":"connect","why":"unlisted"}\n',
  ]);
  p.server.flush();
  assert.equal(said(p.lines).length, 2, 'an empty minute prints nothing');
  await ask(p.port, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n');
  p.server.flush();
  const all = said(p.lines);
  assert.deepEqual(all.map((l) => l.seq), [1, 2, 3], 'seq counts up across flushes within one boot');
});

test('a minute with more than 2048 keys counts the rest in an overflow line', async (t) => {
  const lines = /** @type {string[]} */ ([]);
  const server = createProxy({ allow: new Set(), mode: 'allowlist', clients: [['127.0.0.0', 8]], log: (l) => { lines.push(l); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  const port = /** @type {net.AddressInfo} */ (server.address()).port;
  // 2050 different sites, each refused once: 2048 keys and 2 more.
  for (let i = 0; i < 2050; i += 25) {
    await Promise.all(Array.from({ length: Math.min(25, 2050 - i) }, (_, j) => ask(port, `CONNECT s${i + j}.example.com:443 HTTP/1.1\r\n\r\n`)));
  }
  server.flush();
  const out = said(lines);
  assert.equal(out.filter((l) => l.t === 'tally').length, 2048);
  assert.deepEqual(out.filter((l) => l.t === 'overflow').map((l) => l.n), [2]);
});

/**
 * The box's proxy as serve() runs it, on loopback, reading its lists from a
 * directory of the test's that is changed the way the hub changes it: a new
 * file renamed over the old.
 * @param {import('node:test').TestContext} t
 * @param {{ mode?: 'allowlist'|'observe', allow?: string[], http?: string[], names?: Record<string, string>, to: number }} o
 */
async function served(t, { mode = 'allowlist', allow = ['api.anthropic.com', 'github.com'], http = [], names = {}, to }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-egress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (/** @type {string} */ name, /** @type {string[]} */ hosts) => {
    writeFileSync(path.join(dir, `.${name}.new`), hosts.map((h) => `${h}\n`).join(''));
    renameSync(path.join(dir, `.${name}.new`), path.join(dir, name));
  };
  write('allow.list', allow);
  write('http.list', http);
  /** @type {string[]} */
  const lines = [];
  const running = serve({
    dir, port: 0, host: '127.0.0.1', mode, clients: [['127.0.0.0', 8]], log: (l) => { lines.push(l); },
    lookup: (h, _o, done) => setImmediate(() => done(null, [{ address: names[h] ?? PUBLIC, family: net.isIPv6(names[h] ?? PUBLIC) ? 6 : 4 }])),
    connect: () => net.connect(to, '127.0.0.1'),
  });
  t.after(() => running.stop());
  const port = await running.ready;
  return { dir, port, lines, running, write };
}

/** A tunnel opened and left open, and whether it still carries bytes. @param {number} port @param {string} target */
async function tunnel(port, target) {
  const s = net.connect(port, '127.0.0.1');
  let got = '';
  s.on('data', (d) => { got += d.toString('latin1'); });
  s.on('error', () => {});
  let closed = false;
  s.on('close', () => { closed = true; });
  s.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`);
  const wait = async (/** @type {() => boolean} */ done) => {
    for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  };
  await wait(() => got.includes('\r\n\r\n'));
  return {
    status: () => status(got),
    closed: () => closed,
    /** Send a word and wait for the echo, or for the tunnel to close. */
    echoes: async (/** @type {string} */ word) => {
      if (closed) return false;
      s.write(word);
      await wait(() => got.endsWith(word) || closed);
      return got.endsWith(word);
    },
    wait,
    end: () => s.destroy(),
  };
}

test('the start line says the mode and the lists’ digest, before the line egress.js waits for', async (t) => {
  const s = await site(t);
  const p = await served(t, { mode: 'observe', allow: ['api.anthropic.com'], http: ['deb.debian.org'], to: s.port });
  const [start, human] = p.lines;
  assert.deepEqual(JSON.parse(start), {
    t: 'start', boot: p.running.proxy.boot, mode: 'observe',
    digest: listsDigest('api.anthropic.com\n', 'deb.debian.org\n'), allow: 1, http: 1, lan: false,
  });
  assert.match(human, /Accepting connections/);
});

test('reloading the lists lets a new site through without closing a tunnel that is still allowed', async (t) => {
  const s = await site(t);
  const p = await served(t, { to: s.port });
  const kept = await tunnel(p.port, 'api.anthropic.com:443');
  assert.equal(kept.status(), 'HTTP/1.1 200 Connection established');
  assert.equal(status(await ask(p.port, 'CONNECT pypi.org:443 HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden');
  p.write('allow.list', ['api.anthropic.com', 'github.com', 'pypi.org']);
  assert.equal(p.running.reload(), true);
  assert.equal(status(await ask(p.port, 'CONNECT pypi.org:443 HTTP/1.1\r\n\r\nx', /x$/)), 'HTTP/1.1 200 Connection established');
  assert.equal(await kept.echoes('still here'), true, 'the open tunnel kept going');
  const reloaded = said(p.lines).find((l) => l.t === 'reload');
  assert.deepEqual(reloaded, { t: 'reload', ok: true, digest: listsDigest('api.anthropic.com\ngithub.com\npypi.org\n', ''), allow: 3, http: 0, lan: false });
  kept.end();
});

test('under allowlist a reload closes an open tunnel to a site taken off the list, and says so; under observe it closes nothing', async (t) => {
  const s = await site(t);
  const limited = await served(t, { to: s.port });
  const gone = await tunnel(limited.port, 'github.com:443');
  const stays = await tunnel(limited.port, 'api.anthropic.com:443');
  limited.write('allow.list', ['api.anthropic.com']);
  limited.running.reload();
  await gone.wait(() => gone.closed());
  assert.equal(gone.closed(), true);
  assert.equal(await stays.echoes('ok'), true);
  assert.deepEqual(refusalsOnly(limited.lines), [{ src: '127.0.0.1', host: 'github.com', port: 443, kind: 'connect', why: 'removed' }]);
  stays.end();

  const watching = await served(t, { mode: 'observe', to: s.port });
  const open = await tunnel(watching.port, 'github.com:443');
  watching.write('allow.list', ['api.anthropic.com']);
  watching.running.reload();
  assert.equal(await open.echoes('ok'), true, 'observe refuses nothing for a list');
  assert.deepEqual(refusalsOnly(watching.lines), []);
  open.end();
});

test('the switch beside the lists lets this machine’s own network through on a reload, and turned off closes what is open to it in either mode', async (t) => {
  const s = await site(t);
  for (const mode of /** @type {const} */ (['allowlist', 'observe'])) {
    const p = await served(t, { mode, allow: ['api.anthropic.com', 'nas.example.com'], names: { 'nas.example.com': '192.168.1.10' }, to: s.port });
    // No file is off, as a box starts.
    assert.equal(said(p.lines)[0].lan, false, mode);
    assert.equal(status(await ask(p.port, 'CONNECT nas.example.com:443 HTTP/1.1\r\n\r\n')), 'HTTP/1.1 403 Forbidden', mode);
    const kept = await tunnel(p.port, 'api.anthropic.com:443');
    // On: read again in place, the open tunnel kept.
    writeFileSync(path.join(p.dir, 'lan'), 'allow\n');
    assert.equal(p.running.reload(), true);
    assert.equal(said(p.lines).filter((l) => l.t === 'reload').at(-1).lan, true, mode);
    const nas = await tunnel(p.port, 'nas.example.com:443');
    assert.equal(nas.status(), 'HTTP/1.1 200 Connection established', mode);
    assert.equal(await nas.echoes('hello nas'), true, mode);
    // Off, as anything but `allow` says: the tunnel to it closed and said as lan, the other kept.
    writeFileSync(path.join(p.dir, 'lan'), 'refuse\n');
    p.running.reload();
    await nas.wait(() => nas.closed());
    assert.equal(nas.closed(), true, mode);
    assert.equal(await kept.echoes('still here'), true, mode);
    assert.deepEqual(refusalsOnly(p.lines).at(-1), { src: '127.0.0.1', host: 'nas.example.com', port: 443, kind: 'connect', why: 'lan' }, mode);
    assert.match(p.lines.at(-1), /this machine's own network refused; 1 open to what is no longer allowed closed\./, mode);
    kept.end();
  }
});

test('a list that cannot be read keeps the lists there were, and says so', async (t) => {
  const s = await site(t);
  const p = await served(t, { to: s.port });
  rmSync(path.join(p.dir, 'http.list'));
  assert.equal(p.running.reload(), false);
  assert.deepEqual(said(p.lines).filter((l) => l.t === 'reload'), [{ t: 'reload', ok: false, why: 'ENOENT' }]);
  assert.equal(status(await ask(p.port, 'CONNECT github.com:443 HTTP/1.1\r\n\r\nx', /x$/)), 'HTTP/1.1 200 Connection established');
});

test('stopping prints the minute’s tally first, which is what SIGTERM does on the box', async (t) => {
  const s = await site(t);
  const p = await served(t, { to: s.port });
  await ask(p.port, 'CONNECT github.com:443 HTTP/1.1\r\n\r\nx', /x$/);
  assert.deepEqual(said(p.lines).filter((l) => l.t === 'tally'), []);
  p.running.stop();
  assert.deepEqual(said(p.lines).filter((l) => l.t === 'tally').map((l) => [l.host, l.n]), [['github.com', 1]]);
});
