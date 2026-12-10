// The domain check, for an app whose senders prove a domain: the relay
// fetches https://<the invite's domain>/.well-known/push-apn-relay/<challenge>
// once, and only that, only from a public address, with no redirect, in five
// seconds and 1,024 bytes, and keeps nothing of the answer but pass or fail.
// The resolver and the host are stand-ins where `fetch` is (support/relay.mjs).
//
//   npm test -- test/domain.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { canonical } from '../src/signing.js';
import { anywhere, capturingConsole, credentials, forgeInvite, keyPair, mint, proof, relay, serveKey, withApp, withProviders } from './support/relay.mjs';

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const DOMAIN = 'fleet.example.org';
const DOC = (/** @type {string} */ path) => `${DOMAIN}${path}`;

/**
 * A registration for `fleetwright` begun with a fresh key and an invite for
 * DOMAIN, and the body to verify it with.
 *
 * @param {ReturnType<typeof relay>} r @param {Awaited<ReturnType<typeof keyPair>>} owner
 */
async function begun(r, owner) {
  const key = await keyPair();
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
  const got = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: key.public, domain: DOMAIN });
  assert.equal(got.status, 202, JSON.stringify(got.body));
  const challenge = /** @type {string} */ (got.body.challenge);
  return { key, challenge, path: `/.well-known/push-apn-relay/${challenge}`, verify: await proof(key, { app: 'fleetwright', challenge, domain: DOMAIN, invite }) };
}

async function setUp() {
  const owner = await keyPair();
  return { owner, r: relay(credentials({ RELAY_INVITE_KEY: owner.public })) };
}

test('the right document, at the root of exactly the invited host, registers the sender; the fetch follows no redirect and sends no credentials', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const b = await begun(r, owner);
    // Public addresses of both kinds: refusing what is private must not
    // refuse an ordinary dual-stack host.
    seen.dns.set(DOMAIN, ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    serveKey(seen, DOMAIN, b.challenge, b.key.public);
    const got = await r.call('POST', '/v2/senders/verify', b.verify);
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.equal(seen.fetched.length, 1);
    assert.equal(seen.fetched[0].url, `https://${DOMAIN}${b.path}`);
    assert.equal(seen.fetched[0].init.redirect, 'manual');
    assert.equal(seen.fetched[0].init.credentials, 'omit');
  });
});

test('a host the invite does not name, and an address or an inside name even in a validly signed invite, are refused without a fetch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const key = await keyPair();
    // The owner chose the host; the sender cannot change it.
    const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
    const elsewhere = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: key.public, domain: 'other.example.org' });
    assert.equal(elsewhere.body.error.code, 'invite_wrong_domain');
    const none = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: key.public });
    assert.equal(none.body.error.code, 'invite_wrong_domain');

    // The mint refuses these, so they are signed here by hand: the relay
    // must refuse them whoever signed them. Each is refused twice, once in
    // the invite with a good domain in the request, and once in the request
    // with a good invite, so that each side's check is the one refusing.
    for (const domain of ['10.0.0.5', '127.0.0.1', '[::1]', 'localhost', 'x.internal', 'printer.local', 'push.consultinc.group', 'Fleet.Example.org', 'fleet.example.org.', 'fleet.example.org:8443', 'fleet.example.123', '1.2.3.010']) {
      const forged = await forgeInvite(owner, { v: 1, app: 'fleetwright', domain, key: key.public, kid: owner.kid, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', issuedAt: NOON, expires: NOON + 3600_000 });
      const inInvite = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite: forged, key: key.public, domain: DOMAIN });
      assert.equal(inInvite.status, 400, `${domain} in the invite: ${JSON.stringify(inInvite.body)}`);
      assert.equal(inInvite.body.error.code, 'invalid_request', domain);
      assert.match(inInvite.body.error.text, /^An invite's domain is not one the relay checks/, domain);
      const inRequest = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key: key.public, domain });
      assert.equal(inRequest.status, 400, `${domain} in the request: ${JSON.stringify(inRequest.body)}`);
      assert.equal(inRequest.body.error.code, 'invalid_request', domain);
      assert.doesNotMatch(inRequest.body.error.text, /invite/, domain);
    }
    assert.equal(seen.fetched.length, 0, 'something was fetched');
    assert.deepEqual([...r.storage.rows.keys()], []);
  });
});

test('each way a host can fail the check is refused with its reason, and the registration stays pending', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    /** @type {Array<{ reason: string, dns: string[], serve?: (b: Awaited<ReturnType<typeof begun>>) => () => Response, fetched: number }>} */
    const cases = [
      { reason: 'private_address', dns: ['10.0.0.5'], fetched: 0 },
      { reason: 'private_address', dns: ['::ffff:127.0.0.1'], fetched: 0 },
      { reason: 'private_address', dns: ['93.184.215.14', '169.254.169.254'], fetched: 0 },
      { reason: 'private_address', dns: ['fd00::1'], fetched: 0 },
      // An IPv6 address that carries a private IPv4 one leads to it.
      { reason: 'private_address', dns: ['::127.0.0.1'], fetched: 0 },
      { reason: 'private_address', dns: ['::7f00:1'], fetched: 0 },
      { reason: 'private_address', dns: ['::ffff:0:a00:5'], fetched: 0 },
      { reason: 'private_address', dns: ['64:ff9b::a9fe:a9fe'], fetched: 0 },
      { reason: 'private_address', dns: ['2002:7f00:1::1'], fetched: 0 },
      // Ranges set aside: documentation, discard, site-local, Teredo, and
      // IPv4's documentation networks.
      { reason: 'private_address', dns: ['2001:db8::1'], fetched: 0 },
      { reason: 'private_address', dns: ['100::1'], fetched: 0 },
      { reason: 'private_address', dns: ['fec0::1'], fetched: 0 },
      { reason: 'private_address', dns: ['2001:0:4136:e378:8000:63bf:3fff:fdd2'], fetched: 0 },
      { reason: 'private_address', dns: ['192.0.2.1'], fetched: 0 },
      { reason: 'private_address', dns: ['198.51.100.7'], fetched: 0 },
      { reason: 'private_address', dns: ['203.0.113.9'], fetched: 0 },
      { reason: 'unresolvable', dns: [], fetched: 0 },
      { reason: 'redirect', dns: ['93.184.215.14'], serve: (b) => () => new Response(null, { status: 301, headers: { location: `https://${DOMAIN}/elsewhere${b.path}` } }), fetched: 1 },
      { reason: 'status', dns: ['93.184.215.14'], serve: () => () => new Response('{}', { status: 500 }), fetched: 1 },
      { reason: 'mismatch', dns: ['93.184.215.14'], serve: (b) => () => new Response(canonical({ challenge: b.challenge, key: 'B'.repeat(87), v: 1 })), fetched: 1 },
      { reason: 'mismatch', dns: ['93.184.215.14'], serve: (b) => () => new Response(JSON.stringify({ v: 1, key: b.key.public, challenge: b.challenge })), fetched: 1 },
      // The connection broke off part-way through a good answer: it was not
      // the document, and it was not a certificate either.
      {
        reason: 'mismatch',
        dns: ['93.184.215.14'],
        serve: (b) => () => new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(canonical({ challenge: b.challenge, key: b.key.public, v: 1 }).slice(0, 20))); },
          pull(c) { c.error(new TypeError('the connection was reset')); },
        })),
        fetched: 1,
      },
    ];
    for (const c of cases) {
      const b = await begun(r, owner);
      seen.dns.set(DOMAIN, c.dns);
      seen.hosts.clear();
      if (c.serve) seen.hosts.set(DOC(b.path), c.serve(b));
      const before = seen.fetched.length;
      const got = await r.call('POST', '/v2/senders/verify', b.verify);
      assert.equal(got.status, 422, `${c.reason} ${c.dns}: ${JSON.stringify(got.body)}`);
      assert.equal(got.body.error.reason, c.reason, `${c.dns}`);
      assert.equal(seen.fetched.length - before, c.fetched, `${c.reason} ${c.dns}: fetched`);
      assert.ok(r.storage.rows.has(`p:${b.challenge}`), 'a failed check dropped the registration');
    }
    assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('s:') || k.startsWith('i:')).length, 0);
  });
});

test('an answer over 1,024 bytes is cancelled where it passes the cap', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const b = await begun(r, owner);
    seen.dns.set(DOMAIN, ['93.184.215.14']);
    const stream = { pulled: 0, cancelled: false };
    seen.hosts.set(DOC(b.path), () => new Response(new ReadableStream({
      pull(c) {
        if (stream.pulled >= 2048) return c.close();
        stream.pulled += 512;
        c.enqueue(new Uint8Array(512).fill(0x20));
      },
      cancel() { stream.cancelled = true; },
    })));
    const got = await r.call('POST', '/v2/senders/verify', b.verify);
    assert.equal(got.body.error.reason, 'too_large');
    assert.equal(stream.cancelled, true, 'the body was read on past the cap');
    assert.ok(stream.pulled <= 1024 + 512 * 2, `read ${stream.pulled} bytes`);
  });
});

test('an answer that never ends fails at five seconds', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOON });
  const { owner, r } = await setUp();
  await withProviders(async (seen) => {
    const b = await begun(r, owner);
    seen.dns.set(DOMAIN, ['93.184.215.14']);
    /** @type {() => void} */
    let reading = () => {};
    const started = new Promise((resolve) => { reading = () => resolve(undefined); });
    seen.hosts.set(DOC(b.path), () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"challenge":')); },
      pull() {
        reading();
        return new Promise(() => {});
      },
    })));
    let settled = false;
    const pending = r.call('POST', '/v2/senders/verify', b.verify).finally(() => { settled = true; });
    await started;
    t.mock.timers.tick(4999);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'the check gave up before five seconds');
    t.mock.timers.tick(1);
    const got = await pending;
    assert.equal(got.body.error.reason, 'timeout');
  });
});

test('nothing the host answers is kept or logged, and an app whose senders prove no domain is never fetched for', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, r } = await setUp();
  withApp(t, { id: 'other-app', ios: { bundle: 'com.example.other', apnsEnvironment: 'production' }, senders: 'invite' });
  const marker = 'answer-marker-7f3e';
  const { lines } = await capturingConsole(() => withProviders(async (seen) => {
    const b = await begun(r, owner);
    seen.dns.set(DOMAIN, ['93.184.215.14']);
    seen.hosts.set(DOC(b.path), () => new Response(JSON.stringify({ challenge: b.challenge, key: marker, v: 1 }), { headers: { 'x-marker': marker } }));
    const got = await r.call('POST', '/v2/senders/verify', b.verify);
    assert.equal(got.body.error.reason, 'mismatch');
    assert.ok(!JSON.stringify(got.body).includes(marker), 'the answer quoted the host');

    // An `invite` app: registered without a domain, and without any fetch.
    const before = seen.fetched.length;
    const key = await keyPair();
    const { invite } = await mint(owner, { app: 'other-app', key: key.public });
    const started = await r.call('POST', '/v2/senders', { app: 'other-app', invite, key: key.public });
    assert.equal(started.status, 202);
    const done = await r.call('POST', '/v2/senders/verify', await proof(key, { app: 'other-app', challenge: started.body.challenge, invite }));
    assert.equal(done.status, 201, JSON.stringify(done.body));
    assert.equal(seen.fetched.length, before, 'an app with no domain to prove was fetched for');
  }));
  assert.ok(!JSON.stringify([...r.storage.rows]).includes(marker), 'the host\'s answer is kept');
  for (const line of lines) for (const text of [marker, DOMAIN]) assert.doesNotMatch(line, anywhere(text), line);
});
