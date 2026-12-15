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
import net from 'node:net';

import { createProxy } from '../sandbox/egress/proxy.mjs';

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
 * @param {{ allow?: string[], http?: string[], names?: Record<string, string|string[]>, refuse?: any[], clients?: any[], to?: number }} [o]
 */
async function proxy(t, { allow = ['api.anthropic.com', 'github.com'], http = [], names = {}, refuse = [], clients = [['127.0.0.0', 8]], to = 0 } = {}) {
  /** @type {string[]} */
  const lines = [];
  /** @type {string[]} */
  const looked = [];
  /** @type {Array<{ host: string, port: number }>} */
  const opened = [];
  const server = createProxy({
    allow: new Set(allow), http: new Set(http), refuse, clients,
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
  // And a LAN address is a site like any other (owner decision Q2).
  const lan = await proxy(t, { to: s.port, names: { 'github.com': '192.168.1.20' } });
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
