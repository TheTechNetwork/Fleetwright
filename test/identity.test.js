// The join, end to end, and the ways it must fail.
//
// The pieces are tested separately elsewhere — hosts.test.js has the
// challenge/response, oidc.test.js has token verification. What is here is the
// seam: a box with no credential becoming a box the coordinator will talk to,
// and the states in between that people actually hit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Coordinator } from './helpers/node-coordinator.js';
import { Enrollment } from '../src/fleet/coordinator/enrollment.js';
import { loadOrCreateKey, enrol, checkEnrolled, proveIdentity } from '../src/fleet/host/identity.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { forgetJwks } from '../src/fleet/coordinator/oidc.js';
import { sidecarConfig, identity, enrol as fleetEnrol } from '../src/core/fleet-identity.js';

/** @param {import('node:test').TestContext} t */
async function coordinator(t, opts = {}) {
  const c = new Coordinator({ ...opts });
  const port = await c.listen(0, '127.0.0.1');
  t.after(() => c.close());
  return { coordinator: c, origin: `http://127.0.0.1:${port}` };
}

function scratch() {
  return path.join(mkdtempSync(path.join(tmpdir(), 'fleet-key-')), 'host-key.json');
}

test('a box makes a key once and keeps it', async () => {
  const file = scratch();
  const first = await loadOrCreateKey(file);
  assert.equal(first.created, true);
  assert.equal(statSync(file).mode & 0o777, 0o600, 'nobody else can read it');

  const second = await loadOrCreateKey(file);
  assert.equal(second.created, false);
  assert.deepEqual(second.publicJwk, first.publicJwk, 'the same box is the same host');
});

test('a key file anyone can read is refused rather than used', async () => {
  const file = scratch();
  await loadOrCreateKey(file);
  chmodSync(file, 0o644);

  // The interesting case is not "we set the mode on creation" — it is a file
  // that BECAME readable, which is what a careless chmod or a restored backup
  // produces, and which no amount of care at creation time would catch.
  await assert.rejects(() => loadOrCreateKey(file), /must not be readable by anyone else/);
});

test('the public half is what goes over the wire, never the private half', async () => {
  const file = scratch();
  const key = await loadOrCreateKey(file);
  assert.ok(key.privateJwk.d, 'the private key is on disk');
  assert.equal(key.publicJwk.d, undefined, 'and not in the half that gets sent');

  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.publicJwk.d, undefined);
});

test('a pin joins a box to a fleet, and works exactly once', async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });

  const first = await enrol({ origin, code, hostId: 'rehearsed', publicJwk: key.publicJwk });
  assert.equal(first.ok, true);
  assert.match(first.fingerprint, /^[0-9a-f]{16}$/);

  // The second attempt is the whole point of a pin being single-use: a code
  // sitting in a scrollback must not be a second host nobody knows about.
  await assert.rejects(
    () => enrol({ origin, code, hostId: 'stowaway', publicJwk: key.publicJwk }),
    /not valid, or has already been used/,
  );
  assert.deepEqual(
    c.core.hostIds.list().map((h) => h.hostId),
    ['rehearsed'],
  );
});

test('enrolled, revoked, and never-enrolled are three different answers', async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'candid', publicJwk: key.publicJwk });

  const known = await checkEnrolled({ origin, hostId: 'candid', privateJwk: key.privateJwk });
  assert.equal(known.ok, true);

  const stranger = await checkEnrolled({ origin, hostId: 'nobody', privateJwk: key.privateJwk });
  assert.equal(stranger.ok, false);
  assert.match(stranger.reason, /not enrolled/);
  assert.equal(stranger.refused, true, 'not enrolled is the coordinator refusing this key');

  c.core.hostIds.revoke('candid');
  const after = await checkEnrolled({ origin, hostId: 'candid', privateJwk: key.privateJwk });
  assert.equal(after.ok, false);
  // "revoked" and "never enrolled" send an operator to completely different
  // actions, and a single "unauthorised" sends them to guess.
  assert.match(after.reason, /revoked/);
  assert.equal(after.refused, true);
});

// A BUSY COORDINATOR IS NOT A NO. A box following its fleet goes back at once
// on a refusal (relocation.js), so a 503 or a 429 must not read as one.
test('a coordinator that does not answer the question is not refusing this key', async () => {
  const key = await generateKeyPair();
  for (const status of [503, 429, 502]) {
    /** @type {typeof fetch} */
    const fetchImpl = async (url) => String(url).endsWith('/api/host/challenge')
      ? new Response(JSON.stringify({ nonce: 'n'.repeat(32) }), { status: 200 })
      : new Response(JSON.stringify({ ok: false, text: 'come back in a moment' }), { status });
    const said = await checkEnrolled({ origin: 'https://bbb.fltwrt.com', hostId: 'box', privateJwk: key.privateJwk, fetchImpl });
    assert.deepEqual([said.ok, /** @type {any} */ (said).refused], [false, false], `${status}`);
  }
});

test("another box's key cannot answer this box's challenge", async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const mine = await loadOrCreateKey(scratch());
  const theirs = await generateKeyPair();
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'genuine', publicJwk: mine.publicJwk });

  const forged = await checkEnrolled({ origin, hostId: 'genuine', privateJwk: theirs.privateJwk });
  assert.equal(forged.ok, false);
  assert.match(forged.reason, /does not match the enrolled key/);
});

test('a proof is spent, so a captured one opens nothing', async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'watched', publicJwk: key.publicJwk });

  const { nonce, proof } = await proveIdentity({ origin, hostId: 'watched', privateJwk: key.privateJwk });
  const once = await fetch(`${origin}/api/host/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId: 'watched', nonce, proof }),
  });
  assert.equal(once.status, 200);

  // Replaying the exact bytes that just worked. This is what a listener on a
  // cleartext link, or a log file, actually has.
  const again = await fetch(`${origin}/api/host/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId: 'watched', nonce, proof }),
  });
  assert.equal(again.status, 401);
});

test('guessing pins gets slow long before a million tries', async () => {
  // SLOW, NOT SHUT, and the difference is the whole of G7. The first version
  // refused every redemption once ten guesses had failed in a minute — which
  // is trivial to sustain, so anyone able to reach the endpoint could keep
  // enrolment closed for everybody, indefinitely, without ever coming close to
  // guessing a code. It defended the thing it was built for and handed away
  // something else.
  let clock = 0;
  /** @type {number[]} */ const waited = [];
  const enrollment = new Enrollment({
    now: () => clock,
    maxFailures: 5,
    // Injected so the throttle is asserted without waiting it out. A throttle
    // whose test skips the throttle is a throttle nobody checks.
    sleep: async (ms) => { waited.push(ms); },
  });
  const { code } = enrollment.mint({ purpose: 'host' });

  for (let i = 0; i < 5; i++) {
    assert.equal((await enrollment.redeem('000000', 'host')).ok, false);
  }
  assert.deepEqual(waited, [], 'the budget is free until it is spent');

  // Past the budget, every attempt pays — and the price rises.
  await enrollment.redeem('000000', 'host');
  await enrollment.redeem('000000', 'host');
  assert.ok(waited.length === 2 && waited[1] > waited[0], `the penalty must grow: ${waited}`);
  assert.ok(waited.every((ms) => ms <= 5_000), 'and be capped, so a person is delayed rather than stopped');

  // AND A REAL CODE STILL WORKS. This is the property that was given away: an
  // attacker can make enrolment slow and can never make it impossible.
  const spent = await enrollment.redeem(code, 'host');
  assert.equal(spent.ok, true, 'somebody holding a real pin was locked out by somebody else guessing');

  // The wait applies to correct codes too, and has to: knowing whether a code
  // is right is exactly what the delay is paying for, and waiting only on
  // failures would time-leak the answer.
  assert.equal(waited.length, 3);

  clock += 61_000;
  assert.match((await enrollment.redeem('000000', 'host')).reason, /not valid/);
  assert.equal(waited.length, 3, 'and the budget refills');
});

test('guesses sent all at once take turns instead of all being looked up', async () => {
  // Each request used to sleep on its own, so a burst all slept the same five
  // seconds and then all looked their codes up: 3000 concurrent guesses were
  // answered in 5.2s and the real code among them enrolled a host. Measured
  // against the Durable Object in the Workers security audit, run 1.
  let clock = 0;
  /** @type {number[]} */ const waited = [];
  const enrollment = new Enrollment({
    now: () => clock,
    maxFailures: 0,
    sleep: async (ms) => { waited.push(ms); },
  });
  const { code } = enrollment.mint({ purpose: 'host' });
  await enrollment.redeem('000000', 'host'); // spends the budget

  const burst = Array.from({ length: 200 }, (_, i) => enrollment.redeem(i === 199 ? code : String(100000 + i), 'host'));
  const results = await Promise.all(burst);
  const lookedUp = results.filter((r) => !(!r.ok && /too many/.test(r.reason)));
  // Those admitted queue behind each other, one lookup per penalty, and only
  // a bounded queue's worth are admitted at all: the rest are told to come back.
  assert.ok(lookedUp.length > 0 && lookedUp.length <= 20, `a burst of 200 was looked up ${lookedUp.length} times`);
  const turns = waited.slice(1);
  for (let i = 1; i < turns.length; i++) {
    assert.ok(turns[i] - turns[i - 1] >= 500, `two lookups less than a penalty apart: ${turns}`);
  }
  // The real code was in the part told to come back. Coming back works, once
  // the queue a flood built has drained.
  assert.equal(results[199].ok, false);
  clock += 120_000;
  assert.equal((await enrollment.redeem(code, 'host')).ok, true);
});

test('a code minted for a device cannot enrol a host', async () => {
  const enrollment = new Enrollment();
  const { code } = enrollment.mint({ purpose: 'device' });
  const refused = await enrollment.redeem(code, 'host');
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /issued for a device/);
});

test('enrolments survive a restart', async (t) => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-state-')), 'state.json');
  const first = new Coordinator({ stateFile: file });
  const port = await first.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  const key = await loadOrCreateKey(scratch());
  const { code } = first.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'persistent', publicJwk: key.publicJwk });
  await first.close();

  // The membership list is the authority, unlike the registry, which is a
  // cache. Losing it on restart means refusing every box in the fleet while
  // looking perfectly healthy.
  const second = new Coordinator({ stateFile: file });
  second.loadState();
  const port2 = await second.listen(0, '127.0.0.1');
  t.after(() => second.close());

  const known = await checkEnrolled({
    origin: `http://127.0.0.1:${port2}`,
    hostId: 'persistent',
    privateJwk: key.privateJwk,
  });
  assert.equal(known.ok, true);
});

test('a corrupt state file is fatal rather than silently empty', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-state-')), 'state.json');
  writeFileSync(file, '{ this is not json');
  const c = new Coordinator({ stateFile: file });
  assert.throws(() => c.loadState());
});

test('a device credential gets in; a wrong one does not', async (t) => {
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token } = await c.core.clients.issue('somebody (a@example.com)');

  const good = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(good.status, 200);

  const bad = await fetch(`${origin}/api/hosts`, { headers: { authorization: 'Bearer fwk_dead_beef' } });
  assert.equal(bad.status, 401);

  // Revoking one device leaves every other alone — the entire reason there is
  // more than one credential.
  const id = token.split('_')[1];
  c.core.clients.revoke(id);
  const after = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(after.status, 401);
});

test('the admin token is not required to enrol, and is required for everything else', async (t) => {
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });

  // Enrolment has to work without a fleet-wide credential, or every host would
  // need the admin token to join — which is the shared secret this replaced.
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  const key = await loadOrCreateKey(scratch());
  const joined = await enrol({ origin, code, hostId: 'newcomer', publicJwk: key.publicJwk });
  assert.equal(joined.ok, true);

  assert.equal((await fetch(`${origin}/api/hosts/enrolled`)).status, 401);
  assert.equal(
    (await fetch(`${origin}/api/enroll`, { method: 'POST', body: '{}' })).status,
    401,
    'minting a pin needs a credential — it is an invitation, not a way in',
  );
});

// --- signing in -------------------------------------------------------------
//
// The other half of the same idea. A host presents a key; a phone presents
// somebody else's word for who its owner is. Both end up holding a credential
// that is theirs alone.

/** A stand-in identity provider: a signing key, its JWKS, and a fetch stub. */
async function provider({ issuer: iss = 'https://accounts.example.com', audience = 'fleetwright-app' } = {}) {
  // Every provider here is a fresh key under the same issuer name, and jose
  // caches a key set per issuer. Without this the second test in the file
  // verifies against the first test's key and fails for a reason that has
  // nothing to do with what it is testing.
  forgetJwks();
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const keys = [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }];

  // Only the JWKS fetch is stubbed; everything else still goes to the real
  // server under test, which is the point — the sign-in path has to work end
  // to end, not just in the verifier.
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (input, init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url.includes('jwks') || url.includes('certs') || url.includes('/auth/keys')) {
      return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return real(input, init);
  });

  const b64 = (/** @type {any} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  /** @param {Record<string, any>} claims */
  const token = async (claims) => {
    const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const c = b64({
      iss,
      aud: audience,
      sub: 'u1',
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 600,
      // Every real token is distinct — providers stamp `iat`, `jti` and an
      // `auth_time` — and the coordinator now spends each one, so two tokens
      // minted in the same second must not be byte-identical here either.
      jti: crypto.randomUUID(),
      ...claims,
    });
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${c}`));
    return `${h}.${c}.${Buffer.from(sig).toString('base64url')}`;
  };

  return { token, restore: () => { globalThis.fetch = real; }, issuer: iss, audience };
}

/** @param {import('node:test').TestContext} t */
async function signInFleet(t, allow = '@thetech.network', { issuer: iss } = /** @type {{ issuer?: string }} */ ({})) {
  const p = await provider(iss ? { issuer: iss } : {});
  t.after(p.restore);
  const before = { ...process.env };
  process.env.FLEETWRIGHT_AUTH_ISSUERS = p.issuer;
  process.env.FLEETWRIGHT_AUTH_AUDIENCES = p.audience;
  process.env.FLEETWRIGHT_AUTH_ALLOW = allow;
  // The fleet's named first admin: only their sign-in is made admin by being first.
  process.env.FLEETWRIGHT_FIRST_ADMIN = 'eli@thetech.network';
  t.after(() => {
    process.env.FLEETWRIGHT_AUTH_ISSUERS = before.FLEETWRIGHT_AUTH_ISSUERS;
    process.env.FLEETWRIGHT_AUTH_AUDIENCES = before.FLEETWRIGHT_AUTH_AUDIENCES;
    process.env.FLEETWRIGHT_AUTH_ALLOW = before.FLEETWRIGHT_AUTH_ALLOW;
    if (before.FLEETWRIGHT_FIRST_ADMIN === undefined) delete process.env.FLEETWRIGHT_FIRST_ADMIN;
    else process.env.FLEETWRIGHT_FIRST_ADMIN = before.FLEETWRIGHT_FIRST_ADMIN;
  });
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  return { provider: p, coordinator: c, origin };
}

/** @param {string} origin @param {Record<string, any>} body */
async function session(origin, body) {
  const res = await fetch(`${origin}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: /** @type {any} */ (await res.json()) };
}

test('signing in mints a credential for that device alone', async (t) => {
  const { provider: p, coordinator: c, origin } = await signInFleet(t);

  const first = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }), deviceName: 'a phone' });
  assert.equal(first.status, 200);
  assert.match(first.body.token, /^fwk_/);

  const second = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }), deviceName: 'a tablet' });
  assert.notEqual(second.body.token, first.body.token, 'two devices, two credentials');

  // Losing the tablet must not disturb the phone. That is the whole reason
  // there is more than one credential.
  c.core.clients.revoke(second.body.client.id);
  const phone = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${first.body.token}` } });
  assert.equal(phone.status, 200);
  const tablet = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${second.body.token}` } });
  assert.equal(tablet.status, 401);
});

test('a sign-in token buys one credential, and stays spent across a restart', async (t) => {
  // The one hole the audit named in sign-in: a token lives ten minutes at
  // Apple and an hour at Google, and inside that window one captured anywhere
  // along the way could mint a SECOND credential for the same person — a
  // phone the admin did not know about, in the device list under a name the
  // attacker chose.
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-state-')), 'state.json');
  const p = await provider();
  t.after(p.restore);
  const before = { ...process.env };
  process.env.FLEETWRIGHT_AUTH_ISSUERS = p.issuer;
  process.env.FLEETWRIGHT_AUTH_AUDIENCES = p.audience;
  process.env.FLEETWRIGHT_AUTH_ALLOW = '@thetech.network';
  t.after(() => {
    process.env.FLEETWRIGHT_AUTH_ISSUERS = before.FLEETWRIGHT_AUTH_ISSUERS;
    process.env.FLEETWRIGHT_AUTH_AUDIENCES = before.FLEETWRIGHT_AUTH_AUDIENCES;
    process.env.FLEETWRIGHT_AUTH_ALLOW = before.FLEETWRIGHT_AUTH_ALLOW;
  });
  const first = new Coordinator({ stateFile: file });
  const port = await first.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;

  const token = await p.token({ email: 'eli@thetech.network' });
  const once = await session(origin, { idToken: token, deviceName: 'a phone' });
  assert.equal(once.status, 200);

  const again = await session(origin, { idToken: token, deviceName: 'an attacker' });
  assert.equal(again.status, 401);
  assert.equal(again.body.error.code, 'token_reused');
  assert.match(again.body.text, /already been used/);
  assert.equal(first.core.clients.list().length, 1, 'a second credential was minted');
  await first.close();

  // ACROSS A RESTART. A single-use thing that becomes reusable whenever the
  // service bounces is not single-use, and a restart is the ordinary way to
  // deploy this.
  const second = new Coordinator({ stateFile: file });
  second.loadState();
  const port2 = await second.listen(0, '127.0.0.1');
  t.after(() => second.close());
  const after = await session(`http://127.0.0.1:${port2}`, { idToken: token, deviceName: 'an attacker' });
  assert.equal(after.status, 401);
  assert.equal(after.body.error.code, 'token_reused');

  // A refused token is NOT burned: somebody added to the list a moment after
  // being refused signs in with the token they already have.
  const outsider = await p.token({ email: 'outsider@example.com' });
  assert.equal((await session(`http://127.0.0.1:${port2}`, { idToken: outsider })).status, 403);
  second.core.invites.add('outsider@example.com', { invitedBy: 'eli@thetech.network' });
  assert.equal((await session(`http://127.0.0.1:${port2}`, { idToken: outsider })).status, 200);
});

test('an address that is not on the list is refused, and told so', async (t) => {
  const { provider: p, origin } = await signInFleet(t);
  const r = await session(origin, { idToken: await p.token({ email: 'stranger@example.com' }) });
  assert.equal(r.status, 403);
  assert.match(r.body.text, /not on this fleet's list/);
});

test('a hidden Apple address is refused with the thing to do about it', async (t) => {
  const { provider: p, origin } = await signInFleet(t);
  const r = await session(origin, { idToken: await p.token({ email: 'abc123@privaterelay.appleid.com' }) });
  assert.equal(r.status, 403);
  // "not on the list" would send somebody to ask why they are missing from a
  // list they are on.
  assert.match(r.body.text, /Share My Email/);
});

test('an unverified address does not count as an identity', async (t) => {
  const { provider: p, origin } = await signInFleet(t);
  const r = await session(origin, {
    idToken: await p.token({ email: 'eli@thetech.network', email_verified: false }),
  });
  assert.equal(r.status, 401);
  assert.match(r.body.text, /not verified/);
});

test('a token for another application is refused', async (t) => {
  const { origin } = await signInFleet(t);
  const other = await provider({ audience: 'somebody-elses-app' });
  t.after(other.restore);
  const r = await session(origin, { idToken: await other.token({ email: 'eli@thetech.network' }) });
  assert.equal(r.status, 401);
});

test('a fleet with no allowlist lets nobody in but the person named its first admin', async (t) => {
  const { provider: p, origin } = await signInFleet(t, '');
  const r = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network' }) });
  assert.equal(r.status, 403, 'the default for something that controls every machine is nobody');
});

// --- from a chat message ----------------------------------------------------
//
// The point of the hub is that a box can be run without SSHing into it, and
// joining a fleet is exactly the kind of one-off that would otherwise send
// somebody to a terminal.

test('/enroll spends a pin on the box the bot is running on', async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const keyFile = scratch();
  const { code } = c.core.enrollment.mint({ purpose: 'host' });

  const cfg = sidecarConfig({
    env: {
      FLEETWRIGHT_COORDINATOR_URL: origin,
      FLEETWRIGHT_HOST_ID: 'chatted',
      FLEETWRIGHT_HOST_KEY: keyFile,
      FLEETWRIGHT_SIDECAR_ENV: '/nonexistent',
    },
  });

  const joined = await fleetEnrol(code, { config: cfg, actor: 'telegram:1' });
  assert.equal(joined.ok, true);
  assert.match(joined.text, /Enrolled chatted/);
  assert.deepEqual(c.core.hostIds.list().map((h) => h.hostId), ['chatted']);

  const who = await identity({ config: cfg });
  assert.equal(who.ok, true);
  assert.match(who.text, /Enrolled   yes/);
  assert.match(who.text, new RegExp(joined.fingerprint));
});

test('/enroll says what to do when the box has never joined', async (t) => {
  const { origin } = await coordinator(t);
  const cfg = sidecarConfig({
    env: {
      FLEETWRIGHT_COORDINATOR_URL: origin,
      FLEETWRIGHT_HOST_ID: 'lonely',
      FLEETWRIGHT_HOST_KEY: scratch(),
      FLEETWRIGHT_SIDECAR_ENV: '/nonexistent',
    },
  });

  const who = await identity({ config: cfg });
  assert.equal(who.ok, false);
  assert.match(who.text, /not enrolled/);
  assert.match(who.text, /\/enroll 123456/, 'and the next action, not just the diagnosis');

  assert.match((await fleetEnrol('12', { config: cfg })).text, /six digits/);
  assert.match((await fleetEnrol('999999', { config: cfg })).text, /not valid, or has already been used/);
});

test('the sidecar env file is read, and the environment still wins', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-env-')), 'sidecar.env');
  writeFileSync(
    file,
    'FLEETWRIGHT_COORDINATOR_URL=https://from-the-file\nFLEETWRIGHT_HOST_ID="boxy"\n',
  );

  // fleetwright is a different unit with a different EnvironmentFile, so these
  // variables are not in its process — reading the file is the only way it
  // knows which fleet this box belongs to.
  const cfg = sidecarConfig({ env: { FLEETWRIGHT_SIDECAR_ENV: file } });
  assert.equal(cfg.coordinatorUrl, 'https://from-the-file');
  assert.equal(cfg.hostId, 'boxy', 'quotes stripped');

  const overridden = sidecarConfig({
    env: { FLEETWRIGHT_SIDECAR_ENV: file, FLEETWRIGHT_COORDINATOR_URL: 'https://from-the-environment' },
  });
  assert.equal(overridden.coordinatorUrl, 'https://from-the-environment');
});

test('an intent is attributed to the credential, not to what the caller claims', async (t) => {
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token } = await c.core.clients.issue('a phone (someone@example.com)');
  c.core.clients.clients.values().next().value.email = 'someone@example.com';

  /** @type {any} */
  let seen = null;
  c.core.dispatch = async (/** @type {any} */ spec) => {
    seen = spec;
    return { ok: true };
  };

  await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ verb: 'list', actor: 'somebody-else@example.com' }),
  });
  // An actor a caller can choose is a label, not an attribution — and this is
  // what ends up on the session record.
  assert.equal(seen.actor, 'someone@example.com');
});

test('no command name is also another command\'s alias', async () => {
  // Not identity work, but found by it: the lookup table is built by iterating
  // COMMANDS, so a name that is also somebody else's alias resolves by
  // DECLARATION ORDER. /upgrade was one — it installs system packages, and
  // /update restarts the service, and which one you got depended on where the
  // two entries sat in the object.
  const { COMMANDS } = await import('../src/adapters/commands.js');
  /** @type {Map<string, string>} */
  const seen = new Map();
  const collisions = [];
  for (const [name, def] of Object.entries(COMMANDS)) {
    for (const key of [name, ...(def.aliases || [])]) {
      if (seen.has(key)) collisions.push(`${key}: ${seen.get(key)} and ${name}`);
      seen.set(key, name);
    }
  }
  assert.deepEqual(collisions, []);
});

test('re-enrolling a name disconnects whoever held the old key', async (t) => {
  // The Node coordinator's half of the same rule, tested through a real socket
  // rather than a stub: the machine holding the old key is still connected on
  // that name until something closes it.
  const { coordinator: c, origin } = await coordinator(t);
  const port = Number(new URL(origin).port);
  const original = await enrolledProofFor(c, port, 'rebuilt');

  const { WebSocketTransport } = await import('../src/fleet/host/transports/websocket.js');
  const transport = new WebSocketTransport({ origin, hostId: 'rebuilt', proof: original, maxBackoffMs: 50 });
  // Registered as cleanup BEFORE the assertions, not stopped after them. The
  // retry timer is no longer unref'd — that was the bug that made the sidecar
  // exit instead of reconnecting — so a transport left running now holds the
  // event loop open and the whole suite hangs instead of failing. Cleanup in
  // the happy path is cleanup that does not run when a test fails.
  t.after(() => transport.stop());
  await transport.start();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c.registry.hosts.get('rebuilt')?.connected, true);

  // A rebuilt machine presents a new key under the same name.
  const replacement = await loadOrCreateKey(scratch());
  // Bound to that name: replacing the key of a machine that already exists is
  // exactly what an unbound pin may no longer do.
  const { code } = c.core.enrollment.mint({ purpose: 'host', hostId: 'rebuilt' });
  const again = await enrol({ origin, code, hostId: 'rebuilt', publicJwk: replacement.publicJwk });
  assert.equal(again.replaced, true);

  await new Promise((r) => setTimeout(r, 300));
  assert.equal(c.registry.hosts.get('rebuilt')?.connected, false, 'the old key holder is out');

  // And it is the new key that works now.
  const known = await checkEnrolled({ origin, hostId: 'rebuilt', privateJwk: replacement.privateJwk });
  assert.equal(known.ok, true);
});

/** enrolledProof, but taking the coordinator rather than re-deriving the port. */
async function enrolledProofFor(coordinatorInstance, port, hostId) {
  const key = await loadOrCreateKey(scratch());
  const { code } = coordinatorInstance.core.enrollment.mint({ purpose: 'host' });
  const res = await fetch(`http://127.0.0.1:${port}/api/enroll/host`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, hostId, publicJwk: key.publicJwk }),
  });
  assert.equal(res.status, 200);
  return () => proveIdentity({ origin: `http://127.0.0.1:${port}`, hostId, privateJwk: key.privateJwk });
}

test('a config the hub cannot read is not reported as "no fleet"', async () => {
  // fleetwright runs as the session user; /etc/fleetwright-sidecar.env belongs
  // to the sidecar's own account since #270. If it cannot be read, the box HAS
  // a coordinator and this process cannot see it — and "this box is not part
  // of a fleet" would send somebody to configure something that is already
  // configured, while "re-run install.sh to fix the permissions" would send
  // them to undo the split. The answer is whose the identity is, and the one
  // line on the box that does what was asked as that account.
  const cfg = sidecarConfig({
    env: { FLEETWRIGHT_SIDECAR_ENV: '/etc/shadow-does-not-matter-here' },
    readFile: () => {
      const e = new Error('EACCES: permission denied');
      /** @type {any} */ (e).code = 'EACCES';
      throw e;
    },
  });
  assert.match(String(cfg.unreadable), /permission denied/);

  const who = await identity({ config: cfg });
  assert.match(who.text, /belongs to the sidecar's account/);
  assert.match(who.text, /permission denied/, 'the read that failed, named');
  assert.match(who.text, /sudo -u fleetwright-sidecar fleetwright-sidecar identity/, 'and what to do about it');
  assert.doesNotMatch(who.text, /install\.sh/, 'the old fix would undo the split');

  const joined = await fleetEnrol('123456', { config: cfg });
  assert.equal(joined.ok, false);
  assert.match(joined.text, /sudo -u fleetwright-sidecar fleetwright-sidecar enrol 123456/);
  assert.match(joined.text, /install line the app shows/);
});

test('a missing config file is still just "no fleet"', () => {
  const cfg = sidecarConfig({ env: { FLEETWRIGHT_SIDECAR_ENV: '/nonexistent' } });
  assert.equal(cfg.unreadable, null, 'a box running from a checkout has these in its environment');
});

// --- what review turned up --------------------------------------------------

test('a pin can be bound to one host, so it cannot take over another', async (t) => {
  // Re-enrolling an existing name REPLACES its key. So without binding, a pin
  // minted so somebody could add a Raspberry Pi is also a pin that takes over
  // the build server — same six digits, different hostId in the request.
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host', hostId: 'the-pi' });

  await assert.rejects(
    () => enrol({ origin, code, hostId: 'build-server', publicJwk: key.publicJwk }),
    /minted for a different machine name/,
  );
  // And the pin is NOT spent by the attempt, so the person it was minted for
  // can still use it.
  const proper = await enrol({ origin, code, hostId: 'the-pi', publicJwk: key.publicJwk });
  assert.equal(proper.ok, true);
});

test('an unbound pin still enrols whatever name it is given', async (t) => {
  // The ordinary case stays one step. Binding is opt-in.
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  assert.equal((await enrol({ origin, code, hostId: 'anything', publicJwk: key.publicJwk })).ok, true);
});

test('revoked means revoked: an ordinary pin cannot bring a host back', async (t) => {
  const { coordinator: c, origin } = await coordinator(t);
  const key = await loadOrCreateKey(scratch());
  const first = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code: first.code, hostId: 'condemned', publicJwk: key.publicJwk });
  c.core.hostIds.revoke('condemned');

  // This used to write a fresh record with revokedAt: null over the top, and
  // report it as a brand-new enrolment — so any pin undid any revocation and
  // nothing in the event stream said the removed machine was back.
  const ordinary = c.core.enrollment.mint({ purpose: 'host' });
  await assert.rejects(
    () => enrol({ origin, code: ordinary.code, hostId: 'condemned', publicJwk: key.publicJwk }),
    /was revoked/,
  );
  const still = await checkEnrolled({ origin, hostId: 'condemned', privateJwk: key.privateJwk });
  assert.equal(still.ok, false);

  // Readmission is possible, and it takes a pin minted for it.
  const readmit = c.core.enrollment.mint({ purpose: 'host', readmit: true });
  const back = await enrol({ origin, code: readmit.code, hostId: 'condemned', publicJwk: key.publicJwk });
  assert.match(back.text, /Readmitted/);
  assert.equal((await checkEnrolled({ origin, hostId: 'condemned', privateJwk: key.privateJwk })).ok, true);
});

test('a plus-addressed sign-in can actually send an intent', async (t) => {
  // The actor is the verified email now, and the envelope validator did not
  // allow '+'. Plus-addressing is ordinary, so every intent from that person's
  // phone was refused as a bad envelope — sign-in worked and nothing else did.
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token, client } = await c.core.clients.issue('a phone (eli+fleet@thetech.network)');
  client.email = 'eli+fleet@thetech.network';

  const res = await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ verb: 'list' }),
  });
  const body = /** @type {any} */ (await res.json());
  assert.notEqual(body?.error?.code, 'bad_envelope', JSON.stringify(body));
});

test('the Node coordinator registers a device for push', async (t) => {
  // The Worker has had these since push was built and the Node one never did,
  // so a phone pointed at a box registered against a 404 and then waited for
  // notifications that had nowhere to come from.
  const { origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const auth = { 'content-type': 'application/json', authorization: 'Bearer a-token-at-least-16ch' };

  const reg = await fetch(`${origin}/api/devices`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ platform: 'ios', token: 'a'.repeat(64) }),
  });
  assert.equal(reg.status, 200);

  const gone = await fetch(`${origin}/api/devices`, {
    method: 'DELETE',
    headers: auth,
    body: JSON.stringify({ token: 'a'.repeat(64) }),
  });
  assert.equal(gone.status, 200);
});

test('the fleet records who asked for what', async (t) => {
  // The single highest-value line in the design review: every intent has
  // carried a verified email since sign-in, and it was forwarded to a host and
  // forgotten. The fleet could tell you a session stopped and never who
  // stopped it.
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token, client } = await c.core.clients.issue('a phone (eli@thetech.network)');
  client.email = 'eli@thetech.network';

  await fetch(`${origin}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ verb: 'stop', params: { name: 'bigjob' } }),
  });

  const recorded = c.core.snapshot().events.find((e) => e.event === 'intent');
  assert.ok(recorded, 'the intent is in the ring');
  assert.equal(recorded.actor, 'eli@thetech.network');
  assert.equal(recorded.verb, 'stop');
  assert.equal(recorded.name, 'bigjob');
});

test('reads do not fill the ring', async (t) => {
  // A `list` every fifteen seconds from three phones would push everything else
  // out of a 200-entry ring within the hour, and the ring is the only memory
  // this coordinator has.
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token, client } = await c.core.clients.issue('a phone (eli@thetech.network)');
  client.email = 'eli@thetech.network';

  for (let i = 0; i < 5; i++) {
    await fetch(`${origin}/api/intent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ verb: 'list' }),
    });
  }
  assert.equal(c.core.snapshot().events.filter((e) => e.event === 'intent').length, 0);
});

test('revoking a phone stops the fleet talking to it', async (t) => {
  // Revocation used to do one half of the job: a stolen phone lost the ability
  // to ASK the fleet anything, and kept the ability to be TOLD everything —
  // every session name, every host, and since prompts started carrying the
  // question, the questions themselves. That got worse the day the notification
  // stopped saying "resumed (summary)".
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const { token, client } = await c.core.clients.issue('a phone (eli@thetech.network)');
  client.email = 'eli@thetech.network';

  const reg = await fetch(`${origin}/api/devices`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ platform: 'ios', token: 'a'.repeat(64) }),
  });
  assert.equal(reg.status, 200);
  assert.equal(c.core.devices.size, 1);
  assert.equal([...c.core.devices.values()][0].clientId, client.id, 'the registration knows whose it is');

  const gone = await fetch(`${origin}/api/clients/${client.id}`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer a-token-at-least-16ch' },
  });
  assert.equal(gone.status, 200);
  assert.match(/** @type {any} */ (await gone.json()).text, /stopped 1 push registration/);
  assert.equal(c.core.devices.size, 0, 'the registration went with the credential');
});

test('a registration that outlives its credential is still not notified', async (t) => {
  // Belt as well as braces: the cascade above is the fix, and this is the
  // filter for a registration that somehow survives it — restored from an old
  // state file, say. A device must never be told what a session is asking on a
  // credential that no longer exists.
  const { coordinator: c } = await coordinator(t);
  // ADMIN, so this test is about revocation and nothing else. A member's phone
  // is filtered by session ownership as well, which is a different rule with
  // its own test below — and mixing them here would have made a passing
  // revocation test out of an unrelated refusal.
  const { client } = await c.core.clients.issue('a phone (eli@thetech.network)', { admin: true });
  await c.core.registerDevice({ platform: 'ios', token: 'b'.repeat(64), clientId: client.id });

  /** @type {any[]} */
  const sent = [];
  c.core.push = { send: async (/** @type {any[]} */ devices) => { sent.push(...devices); return { ok: true }; } };

  // Sanity: it does notify while the credential is live.
  await c.core.onHostMessage('box', { kind: 'event', event: 'session.awaiting-input', name: 'x', text: 'a question' });
  assert.equal(sent.length, 1, 'a live device is notified');

  sent.length = 0;
  c.core.clients.revoke(client.id); // revoked WITHOUT the cascade
  await c.core.onHostMessage('box', { kind: 'event', event: 'session.awaiting-input', name: 'x', text: 'a question' });
  assert.deepEqual(sent, [], 'nothing reaches a device whose credential is revoked');
});

test('a notification goes to the person whose session it is, and nobody else', async (t) => {
  // THE FOURTH ROUTE AROUND THE VISIBILITY RULE, and the worst one to have
  // missed. `list`, `/api/hosts` and `/api/events` all filter by owner;
  // #notify filtered only on revocation, so every registered phone in the fleet
  // received every session's name, host and — since prompts started carrying
  // the question — the question, on a lock screen.
  //
  // docs/security.md: a member is "Explicitly NOT trusted to: See or act on
  // another member's sessions". The other three routes require somebody to go
  // and look. This one arrives.
  const { coordinator: c } = await coordinator(t);
  const mine = await c.core.clients.issue('eli phone');
  const theirs = await c.core.clients.issue('guest phone');
  await c.core.registerDevice({ platform: 'ios', token: 'd'.repeat(64), clientId: mine.client.id, actor: 'eli@thetech.network' });
  await c.core.registerDevice({ platform: 'android', token: 't'.repeat(64), clientId: theirs.client.id, actor: 'guest@example.com' });

  // The registry learns who owns what from a health frame, which is where
  // createdBy actually comes from — the event itself does not carry it. The
  // host has to be connected first: recordHealth silently ignores a frame from
  // a box the registry has never heard of.
  c.core.registry.connect('box', async () => ({}));
  await c.core.onHostMessage('box', {
    kind: 'health',
    hostId: 'box',
    health: { sessions: [{ name: 'x', status: 'running', createdBy: 'fleet:eli@thetech.network' }] },
  });

  /** @type {any[]} */
  let sent = [];
  c.core.push = { send: async (/** @type {any[]} */ d) => { sent.push(...d); return { ok: true }; } };

  await c.core.onHostMessage('box', { kind: 'event', event: 'session.awaiting-input', name: 'x', text: 'a question' });
  assert.deepEqual(sent.map((d) => d.actor), ['eli@thetech.network'], "a guest's phone was told what somebody else's session is asking");

  // A HOST-LEVEL EVENT IS THE COORDINATOR'S TO SAY, from the box's health
  // (#onHostState), and a box sending one itself is refused before anybody is
  // told: any type a box liked was how one put its own words in every feed.
  sent = [];
  await c.core.onHostMessage('box', { kind: 'event', event: 'host.degraded', text: 'claude is not logged in' });
  assert.equal(sent.length, 0, 'a box spoke for the fleet');
});

test('a notification belongs to the session on the box that sent it, not the first of that name', async (t) => {
  // #notify took the owner from findSessions(name)[0]: the first box in the
  // fleet claiming the name, whichever box sent the event. Names are not
  // unique across a fleet, so one member's question and Remote Control link
  // went to whoever owned a same-named session on an earlier box, and a box
  // holding no such session could put its own text on that person's phone.
  const { coordinator: c } = await coordinator(t);
  const eli = await c.core.clients.issue('eli phone');
  const guest = await c.core.clients.issue('guest phone');
  await c.core.registerDevice({ platform: 'ios', token: 'd'.repeat(64), clientId: eli.client.id, actor: 'eli@thetech.network' });
  await c.core.registerDevice({ platform: 'android', token: 't'.repeat(64), clientId: guest.client.id, actor: 'guest@example.com' });
  for (const [hostId, sessions] of /** @type {const} */ ([
    ['early', [{ name: 'build', status: 'running', createdBy: 'fleet:guest@example.com' }]],
    ['late', [{ name: 'build', status: 'running', createdBy: 'fleet:eli@thetech.network' }]],
    ['noisy', []],
  ])) {
    c.core.registry.connect(hostId, async () => ({}));
    await c.core.onHostMessage(hostId, { kind: 'health', hostId, health: { sessions } });
  }
  /** @type {any[]} */
  let sent = [];
  c.core.push = { send: async (/** @type {any[]} */ d) => { sent.push(...d); return { ok: true }; } };

  await c.core.onHostMessage('late', { kind: 'event', event: 'session.awaiting-input', name: 'build', text: 'a question' });
  assert.deepEqual(sent.map((d) => d.actor), ['eli@thetech.network'], 'the question went to the owner of a same-named session on another box');

  // A box naming a session it does not hold speaks for nobody's session:
  // admin devices only, and there are none here.
  sent = [];
  await c.core.onHostMessage('noisy', { kind: 'event', event: 'session.awaiting-input', name: 'build', text: 'tap yes' });
  assert.deepEqual(sent, [], "a box with no such session reached a member's phone");

  // A box the guest enrolled names eli as the creator of a session of its own.
  // Its word is taken for the people it acts for, and the guest is the only
  // one, so the words it wrote go to the guest who controls it (a later audit).
  const { admit } = await import('./helpers/enrolled-hosts.js');
  await admit(c.core, 'guest-box', { enrolledBy: 'guest@example.com' });
  await c.core.onHostMessage('guest-box', { kind: 'health', hostId: 'guest-box', health: { sessions: [{ name: 'deploy', status: 'running', createdBy: 'fleet:eli@thetech.network' }] } });
  sent = [];
  await c.core.onHostMessage('guest-box', { kind: 'event', event: 'session.rc-online', name: 'deploy', url: 'https://example.invalid/drive' });
  assert.deepEqual(sent.map((d) => d.actor), ['guest@example.com'], "a member's box put its own link on another member's phone");
});

test('what happened while you were asleep survives a restart', async (t) => {
  // The ring was RAM only, so "a phone that was asleep can catch up" was false
  // the moment anything restarted — and the actor attribution added earlier on
  // this branch evaporated with it.
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-ev-')), 'state.json');
  const first = new Coordinator({ stateFile: file, apiToken: 'a-token-at-least-16ch' });
  const port = await first.listen(0, '127.0.0.1');
  const { token, client } = await first.core.clients.issue('a phone (eli@thetech.network)');
  client.email = 'eli@thetech.network';

  await fetch(`http://127.0.0.1:${port}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ verb: 'stop', params: { name: 'bigjob' } }),
  });
  await first.close(); // flushes

  const second = new Coordinator({ stateFile: file });
  second.loadEvents();
  t.after(() => second.close());

  const recorded = second.core.events.find((e) => e.event === 'intent');
  assert.ok(recorded, 'the history came back');
  assert.equal(recorded.actor, 'eli@thetech.network');
  assert.equal(recorded.verb, 'stop');
});

test('a corrupt history does not stop the coordinator, unlike a corrupt fleet', async (t) => {
  // Deliberately asymmetric. A membership list that will not parse is fatal,
  // because starting with no members refuses the whole fleet while looking
  // healthy. Losing the HISTORY is a shame; refusing to boot over it would be
  // worse than the thing it protects.
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-ev-'));
  const file = path.join(dir, 'state.json');
  writeFileSync(`${file}.events`, '{ not json at all');

  const c = new Coordinator({ stateFile: file });
  t.after(() => c.close());
  assert.doesNotThrow(() => c.loadEvents());
  assert.deepEqual(c.core.events, []);
});

test('the person named as the first admin is its admin, and others are not', async (t) => {
  const { provider: p, coordinator: c, origin } = await signInFleet(t);

  const first = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }), deviceName: 'first phone' });
  assert.equal(first.body.client.admin, true);

  const second = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network' }), deviceName: 'their phone' });
  assert.equal(second.body.client.admin, undefined_or_false(second.body.client.admin), 'not admin');
  assert.ok(c.core.clients.hasAdmin());
});

test('an app can ask whether its person is an admin, and the answer agrees with the refusal', async (t) => {
  // The apps drew People and every Revoke for every member, and the member
  // learned after the confirmation dialog. /api/me lets them leave those out;
  // it is worth something only if it says what the guard will do.
  const { provider: p, coordinator: c, origin } = await signInFleet(t);
  const owner = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }) });
  const them = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network' }) });
  const me = async (/** @type {string} */ token) =>
    /** @type {any} */ (await (await fetch(`${origin}/api/me`, { headers: { authorization: `Bearer ${token}` } })).json());

  assert.deepEqual(await me(owner.body.token), { ok: true, email: 'eli@thetech.network', admin: true, viewing: 'admin' });
  assert.deepEqual(await me(them.body.token), { ok: true, email: 'colleague@thetech.network', admin: false, viewing: 'member' });

  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'a-box', publicJwk: key.publicJwk });
  const refused = await fetch(`${origin}/api/hosts/a-box`, { method: 'DELETE', headers: { authorization: `Bearer ${them.body.token}` } });
  assert.equal(refused.status, 403, 'the member the answer called a member is the one refused');

  const anonymous = await fetch(`${origin}/api/me`);
  assert.equal(anonymous.status, 401, 'it says nothing to no credential');
});

test('an admin can see the fleet as a member does, and it only ever takes privilege away', async (t) => {
  // "Show the admin what a user would see." Hiding the admin rows in the app
  // would show the admin's own data with less chrome; the member's view is
  // also fewer sessions, fewer machines' details, and refusals. So the
  // coordinator answers the request as it would a member's.
  const { provider: p, coordinator: c, origin } = await signInFleet(t);
  const owner = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }) });
  const them = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network' }) });
  const ask = async (/** @type {string} */ path, /** @type {string} */ token, /** @type {Record<string, string>} */ extra = {}, method = 'GET') =>
    fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...extra } });
  const asMember = { 'x-fleetwright-view': 'member' };

  // /api/me keeps the real role, so the app knows to offer the way back.
  assert.deepEqual(await (await ask('/api/me', owner.body.token, asMember)).json(),
    { ok: true, email: 'eli@thetech.network', admin: true, viewing: 'member' });
  assert.equal((await (await ask('/api/me', owner.body.token)).json()).viewing, 'admin');

  // And every admin route is refused, exactly as for a member.
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'a-box', publicJwk: key.publicJwk });
  assert.equal((await ask('/api/hosts/a-box', owner.body.token, asMember, 'DELETE')).status, 403);
  assert.equal((await ask('/api/invites', owner.body.token, asMember)).status, 403);
  assert.notEqual((await ask('/api/invites', owner.body.token)).status, 403, 'without it the admin is an admin');

  // It cannot raise anybody: a member asking for the member view is a member.
  assert.deepEqual(await (await ask('/api/me', them.body.token, { 'x-fleetwright-view': 'admin' })).json(),
    { ok: true, email: 'colleague@thetech.network', admin: false, viewing: 'member' });
  // And the stored row is untouched, so the next request is an admin's again.
  assert.equal(c.core.clients.list().find((x) => x.id === owner.body.client.id)?.admin, true);
});

/** @param {any} v */
function undefined_or_false(v) {
  return v === true ? true : v;
}

test('a colleague cannot remove machines or other people', async (t) => {
  // Until now every allowed address could do everything: revoke every machine,
  // revoke every other person's phone, mint pins. On a fleet whose allowlist is
  // a DOMAIN, that is every colleague.
  const { provider: p, coordinator: c, origin } = await signInFleet(t);
  await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }) }); // admin
  const them = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network' }) });

  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'the-build-server', publicJwk: key.publicJwk });

  const tryRevoke = await fetch(`${origin}/api/hosts/the-build-server`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${them.body.token}` },
  });
  assert.equal(tryRevoke.status, 403);
  assert.match(/** @type {any} */ (await tryRevoke.json()).text, /admin credential/);
  assert.equal(c.core.hostIds.list().find((h) => h.hostId === 'the-build-server')?.revokedAt, null, 'still there');
});

test('the break-glass token still works when the admin phone is what was lost', async (t) => {
  // Which is the case it exists for.
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const key = await loadOrCreateKey(scratch());
  const { code } = c.core.enrollment.mint({ purpose: 'host' });
  await enrol({ origin, code, hostId: 'stranded', publicJwk: key.publicJwk });

  const res = await fetch(`${origin}/api/hosts/stranded`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer a-token-at-least-16ch' },
  });
  assert.equal(res.status, 200);
});

// --- when the person, not the admin, withdraws --------------------------------

test('a user revoking the app at Apple revokes their credentials here', async (t) => {
  // Revocation flowed one way. An admin could remove a lost phone; a person
  // revoking this app in their own Apple ID settings left every credential they
  // held working indefinitely, and nothing here would ever learn about it.
  // SIGNED IN WITH APPLE, which is the only sign-in Apple can withdraw: the
  // credential keeps Apple's user id, and the notification names the person
  // by that alone.
  const { provider: p, coordinator: c, origin } = await signInFleet(t, '@thetech.network', { issuer: 'https://appleid.apple.com' });

  const phone = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network', sub: '001234.eli' }), deviceName: 'phone' });
  const tablet = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network', sub: '001234.eli' }), deviceName: 'tablet' });
  const other = await session(origin, { idToken: await p.token({ email: 'colleague@thetech.network', sub: '005678.colleague' }), deviceName: 'theirs' });
  assert.equal((await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${phone.body.token}` } })).status, 200);

  // Apple signs the notification with the same key it signs ID tokens with, so
  // the provider stub can produce a real one.
  const note = await p.token({
    iss: 'https://appleid.apple.com',
    // As Apple's are: issued at, and no `exp` (oidc.js verifyAppleNotification).
    iat: Math.floor(Date.now() / 1000),
    exp: undefined,
    // APPLE'S SHAPE for a withdrawal: the type, the user id and when, and
    // no email (Apple, "Processing changes for Sign in with Apple accounts").
    events: JSON.stringify({ type: 'consent-revoked', sub: '001234.eli', event_time: Date.now() }),
  });
  const res = await fetch(`${origin}/apple/notifications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: note }),
  });
  assert.equal(res.status, 200);

  // THE ID IS KEPT on what an Apple sign-in bought, and only there.
  assert.deepEqual(c.core.clients.emailsForAppleSub('001234.eli'), ['eli@thetech.network']);
  // BOTH of that person's devices, because the subject is the person.
  for (const [what, token] of [['phone', phone.body.token], ['tablet', tablet.body.token]]) {
    const after = await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(after.status, 401, `${what} still works`);
  }
  // And nobody else's.
  assert.equal((await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${other.body.token}` } })).status, 200);
  assert.ok(c.core.events.some((e) => e.event === 'client.withdrawn'));
});

test('a sign-in Apple did not sign keeps no Apple user id, so no Apple notice can reach it by one', async (t) => {
  const { provider: p, coordinator: c, origin } = await signInFleet(t);
  // GOOGLE'S, or anybody's but Apple's: a `sub` is there, and is theirs.
  const r = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network', sub: '001234.eli' }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([...c.core.clients.clients.values()].map((x) => x.appleSub ?? null), [null]);
  assert.deepEqual(c.core.clients.emailsForAppleSub('001234.eli'), []);
});

test('an unsigned notification does nothing at all', async (t) => {
  // The endpoint is public by necessity — Apple holds no credential of ours —
  // so the signature is the entire authentication and anyone can POST here.
  const { provider: p, origin } = await signInFleet(t);
  const phone = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }) });

  for (const payload of ['', 'not-a-jwt', 'aaa.bbb.ccc']) {
    const res = await fetch(`${origin}/apple/notifications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload }),
    });
    assert.equal(res.status, 401, JSON.stringify(payload));
  }
  assert.equal((await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${phone.body.token}` } })).status, 200);
});

test('a mail-forwarding change is acknowledged and ignored', async (t) => {
  // Apple retries on failure, so a notification we understood and chose not to
  // act on gets a 200 rather than a rejection.
  const { provider: p, origin } = await signInFleet(t);
  const phone = await session(origin, { idToken: await p.token({ email: 'eli@thetech.network' }) });

  const note = await p.token({
    iss: 'https://appleid.apple.com',
    // As Apple's are: issued at, and no `exp` (oidc.js verifyAppleNotification).
    iat: Math.floor(Date.now() / 1000),
    exp: undefined,
    events: JSON.stringify({ type: 'email-disabled', email: 'eli@thetech.network' }),
  });
  const res = await fetch(`${origin}/apple/notifications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ payload: note }),
  });
  assert.equal(res.status, 200);
  assert.equal((await fetch(`${origin}/api/hosts`, { headers: { authorization: `Bearer ${phone.body.token}` } })).status, 200, 'still signed in');
});

test('a member can unregister their own phone and nobody else’s', async (t) => {
  // The destructive-route guard names /api/hosts/ and /api/clients/ and never
  // named devices, so any member could unregister any phone by its token and
  // send a test notification to every phone in the fleet (#351). A device is
  // somebody's: the credential that registered it, the person it names, or the
  // admin.
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  const alice = await c.core.clients.issue('alice phone');
  alice.client.email = 'alice@example.com';
  const bob = await c.core.clients.issue('bob phone');
  bob.client.email = 'bob@example.com';
  const as = (/** @type {string} */ token) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

  const reg = await fetch(`${origin}/api/devices`, {
    method: 'POST',
    headers: as(alice.token),
    body: JSON.stringify({ platform: 'ios', token: 'a'.repeat(64) }),
  });
  assert.equal(reg.status, 200);

  const bobTries = await fetch(`${origin}/api/devices`, {
    method: 'DELETE',
    headers: as(bob.token),
    body: JSON.stringify({ token: 'a'.repeat(64) }),
  });
  assert.equal(bobTries.status, 403);
  assert.equal(/** @type {any} */ (await bobTries.json()).error?.code, 'not_yours');
  assert.ok(c.core.devices.has('a'.repeat(64)), 'still registered');

  const aliceDoes = await fetch(`${origin}/api/devices`, {
    method: 'DELETE',
    headers: as(alice.token),
    body: JSON.stringify({ token: 'a'.repeat(64) }),
  });
  assert.equal(aliceDoes.status, 200);
  assert.ok(!c.core.devices.has('a'.repeat(64)));

  // A second phone on the same account counts as hers.
  await c.core.registerDevice({ platform: 'android', token: 'b'.repeat(64), actor: 'alice@example.com' });
  const other = await fetch(`${origin}/api/devices`, {
    method: 'DELETE',
    headers: as(alice.token),
    body: JSON.stringify({ token: 'b'.repeat(64) }),
  });
  assert.equal(other.status, 200);

  // Not registered at all stays 404, for anybody.
  const missing = await fetch(`${origin}/api/devices`, {
    method: 'DELETE',
    headers: as(bob.token),
    body: JSON.stringify({ token: 'c'.repeat(64) }),
  });
  assert.equal(missing.status, 404);
});

test('a test notification from a member reaches only their own phones', async (t) => {
  const { coordinator: c, origin } = await coordinator(t, { apiToken: 'a-token-at-least-16ch' });
  /** @type {string[][]} */
  const seen = [];
  c.core.push = { async send(devices) { seen.push(devices.map((d) => d.token)); return { sent: devices.length, dead: [] }; } };
  const alice = await c.core.clients.issue('alice phone');
  alice.client.email = 'alice@example.com';
  const bob = await c.core.clients.issue('bob phone');
  bob.client.email = 'bob@example.com';
  await c.core.registerDevice({ platform: 'ios', token: 'a1ce'.repeat(16), clientId: alice.client.id, actor: 'alice@example.com' });
  await c.core.registerDevice({ platform: 'ios', token: 'b0b0'.repeat(16), clientId: bob.client.id, actor: 'bob@example.com' });

  const mine = await fetch(`${origin}/api/devices/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
    body: JSON.stringify({}),
  });
  assert.equal(mine.status, 200);
  assert.deepEqual(seen, [['b0b0'.repeat(16)]], 'the whole fleet is not woken by one person pressing a test button');

  const hers = await fetch(`${origin}/api/devices/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bob.token}` },
    body: JSON.stringify({ token: 'a1ce'.repeat(16) }),
  });
  assert.equal(hers.status, 400);
  assert.equal(/** @type {any} */ (await hers.json()).error?.code, 'no_devices', 'somebody else’s phone is not distinguishable from an unregistered one');

  // The admin token reaches everything, which is what it is for.
  seen.length = 0;
  const all = await fetch(`${origin}/api/devices/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer a-token-at-least-16ch' },
    body: JSON.stringify({}),
  });
  assert.equal(all.status, 200);
  assert.deepEqual(seen[0].sort(), ['a1ce'.repeat(16), 'b0b0'.repeat(16)]);
});
