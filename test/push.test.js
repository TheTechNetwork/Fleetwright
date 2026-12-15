// Push: the path from "a session needs you" to a phone buzzing.
//
//   node --test test/
//
// The coordinator core is transport-free, so the whole fan-out is testable in
// plain Node with a fake sender. The FCM sender's signing is tested against a
// real generated key, because a JWT that is subtly wrong fails at Google with a
// message that says nothing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CoordinatorCore, describeEvent } from '../src/fleet/coordinator/core.js';
import {
  fcmPusher,
  logPusher,
  pusherFromEnv,
  parseServiceAccount,
  signJwtRS256,
  signJwtES256,
  apnsPusher,
  routingPusher,
  pemToBytes,
} from '../src/fleet/push.js';
import { admit } from './helpers/enrolled-hosts.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

/** A sender that records what it was asked to deliver. */
function fakePusher({ dead = [] } = {}) {
  /** @type {Array<{devices: any[], message: any}>} */
  const sends = [];
  return {
    sends,
    async send(devices, message) {
      sends.push({ devices, message });
      return { sent: devices.length - dead.length, dead };
    },
  };
}

/** @param {object} [opts] */
function core(opts = {}) {
  return new CoordinatorCore({ newId: () => 'test-id', ...opts });
}

// --- registering a phone ----------------------------------------------------

test('a device registers and is remembered by its push token', async () => {
  const c = core();
  const r = await c.registerDevice({ platform: 'android', token: 'a'.repeat(40), actor: 'telegram:1' });

  assert.equal(r.ok, true);
  assert.equal(c.devices.size, 1);
});

test('a push token longer than any provider issues is refused', async () => {
  // 4096 before this. An APNs token is 64 hex characters and an FCM one about
  // 180, so the old bound was room for roughly thirty rows to push the single
  // Durable Object value holding all of them past 128KiB — after which every
  // save throws, for ever (#351).
  const c = core();
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'a'.repeat(400) })).ok, true);
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'b'.repeat(401) })).ok, false);
  // And the bounds that were already right are still right.
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'c'.repeat(7) })).ok, false);
});

test('a full device store serialises to less than a Durable Object value holds', async () => {
  // THE ARITHMETIC, not the sentence beside the constants. Both numbers exist
  // to keep one `storage.put` under Cloudflare's 128KiB, and a later change to
  // either that quietly crosses it would produce a fleet whose sign-in and push
  // both break, weeks after the change, on a box where nothing happened.
  const c = core({ newId: () => Math.random().toString(36).slice(2) });
  for (let i = 0; i < 150; i++) {
    const r = await c.registerDevice({ platform: 'android', token: `${i}`.padStart(400, 'x'), actor: `p${i}@example.com` });
    assert.equal(r.ok, true, `row ${i} should fit`);
  }
  assert.equal(c.devices.size, 150);
  const bytes = new TextEncoder().encode(JSON.stringify([...c.devices.values()])).length;
  assert.ok(bytes < 128 * 1024, `a full store is ${bytes} bytes, which does not fit in a DO value`);
});

test('a full store refuses a new phone rather than forgetting an old one', async () => {
  // THE DIFFERENCE FROM `mcpClients`, which bounds itself by evicting. A
  // dropped OAuth client re-registers within the second and nobody notices; a
  // dropped device row silently stops somebody's notifications, and this
  // product's whole argument is that the phone gets woken.
  const c = core({ newId: () => Math.random().toString(36).slice(2) });
  for (let i = 0; i < 150; i++) await c.registerDevice({ platform: 'android', token: `tok-${i}-`.padEnd(20, 'x'), clientId: `c${i}` });

  const r = await c.registerDevice({ platform: 'android', token: 'one-too-many-00000', clientId: 'c-new' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'devices_full');
  assert.equal(c.devices.size, 150, 'nothing was evicted to make room');
  assert.ok(c.events.some((e) => e.event === 'devices.full'), 'an operator can see that it filled');

  // AND A PHONE ALREADY HERE IS NEVER LOCKED OUT. Re-registering on the token
  // it holds replaces a row; registering a changed address frees its old row in
  // the sweep. Neither grows the store, so neither may be refused by a ceiling
  // that exists to bound growth.
  assert.equal((await c.registerDevice({ platform: 'android', token: 'tok-7-'.padEnd(20, 'x'), clientId: 'c7' })).ok, true);
  const moved = await c.registerDevice({ platform: 'android', token: 'c7-new-address-0000', clientId: 'c7' });
  assert.equal(moved.ok, true, 'a phone whose address changed is not a new phone');
  assert.equal(c.devices.size, 150);
});

test('losing an encryption key is recorded, since it cannot be prevented', async () => {
  // The key is deliberately never inherited — a reinstall loses the private
  // half, and carrying the public half forward would encrypt every future
  // notification to a key nobody holds. What was missing is that the row
  // reverts to plaintext with nothing anywhere saying so (#351), which is the
  // one shape a security property must not fail in.
  const c = core();
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const key = Buffer.from(raw).toString('base64url');
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64), clientId: 'phone-1', pushKey: key });
  assert.equal(c.events.some((e) => e.event === 'device.plaintext'), false, 'nothing to say yet');

  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64), clientId: 'phone-1' });
  assert.equal(c.devices.get('a'.repeat(64)).pushKey, undefined, 'the stale key was inherited');
  assert.ok(c.events.some((e) => e.event === 'device.plaintext'), 'and the downgrade is visible');
});

test('re-registering the same token updates rather than duplicating', async () => {
  // A reinstall hands back the same token. Two registrations would mean two
  // notifications for one phone.
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40), actor: 'telegram:2' });

  assert.equal(c.devices.size, 1);
  assert.equal([...c.devices.values()][0].actor, 'telegram:2');
});

test('a phone that changes its push address does not become two phones', async () => {
  // THE FCM TOKEN -> FID TRANSITION IN ONE TEST. Every phone crosses that line
  // once, on the update that changes what it registers, and the old address
  // does not stop working the moment the new one appears — FCM keeps accepting
  // a superseded registration token. Two live rows for one phone is every
  // notification delivered twice, which nobody reads as stale state.
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'old-fcm-token-'.padEnd(40, 'x'), clientId: 'phone-1' });
  await c.registerDevice({ platform: 'android', token: 'new-fid-'.padEnd(40, 'y'), clientId: 'phone-1' });

  assert.equal(c.devices.size, 1);
  assert.equal([...c.devices.values()][0].token.startsWith('new-fid'), true);
});

test('two phones on one account both keep their registration', async () => {
  // The guard above keys on the credential issued to a phone, not on the
  // person. Someone with a tablet and a phone is one actor and two devices.
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40), clientId: 'phone-1', actor: 'fleet:e@x.com' });
  await c.registerDevice({ platform: 'ios', token: 'b'.repeat(64), clientId: 'tablet-2', actor: 'fleet:e@x.com' });

  assert.equal(c.devices.size, 2);
});

test('an unidentified registration never deletes an existing one', async () => {
  // No clientId means the coordinator cannot tell "the same phone with a new
  // address" from "a different phone". Cannot-tell is not the same as
  // supersedes, and guessing here deletes somebody else's registration.
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });
  await c.registerDevice({ platform: 'android', token: 'b'.repeat(40) });

  assert.equal(c.devices.size, 2);
});

test('a nonsense platform or token is refused', async () => {
  const c = core();
  assert.equal((await c.registerDevice({ platform: 'blackberry', token: 'a'.repeat(40) })).ok, false);
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'short' })).ok, false);
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'x'.repeat(5000) })).ok, false);
  // Hex for APNs, base64url and a colon for FCM: nothing else is a token either issues.
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'z'.repeat(64) })).ok, false);
  assert.equal((await c.registerDevice({ platform: 'android', token: 'fid-one/../fid-two' })).ok, false);

  // A KEY THAT CANNOT BE IMPORTED IS REFUSED AT REGISTRATION, not at send
  // time. Accepting it would be a registration that fails on every
  // notification forever, and the moment to say so is while somebody is
  // looking at a settings screen — not silently, hours later, when a session
  // needs an answer.
  const bad = await c.registerDevice({ platform: 'ios', token: 'b'.repeat(64), pushKey: 'not-base64!!' });
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /base64/);
  // 65 bytes, right shape, not on the curve — the classic way to learn
  // somebody's private key one bit at a time. WebCrypto catches it on import,
  // which is exactly where it should be caught.
  const offCurve = new Uint8Array(65);
  offCurve[0] = 0x04;
  offCurve.fill(0x01, 1);
  const notAPoint = await c.registerDevice({
    platform: 'ios',
    token: 'c'.repeat(64),
    pushKey: Buffer.from(offCurve).toString('base64'),
  });
  assert.equal(notAPoint.ok, false);
  assert.match(String(notAPoint.error), /P-256/);

  assert.equal(c.devices.size, 0);
});

test('a device can be unregistered', async () => {
  const c = core();
  await c.registerDevice({ platform: 'ios', token: 'b'.repeat(64) });
  assert.equal(c.unregisterDevice('b'.repeat(64)).ok, true);
  assert.equal(c.devices.size, 0);
});

// --- an event reaching a phone ----------------------------------------------

test('a session waiting for input notifies every registered device', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });
  await c.registerDevice({ platform: 'ios', token: 'b'.repeat(64) });

  await c.onHostMessage('unabandoned', {
    kind: 'event',
    event: 'session.awaiting-input',
    name: 'bigjob',
    text: 'waiting for you to choose how to resume',
  });

  assert.equal(push.sends.length, 1);
  assert.equal(push.sends[0].devices.length, 2);
  assert.match(push.sends[0].message.title, /bigjob on unabandoned/);
  assert.match(push.sends[0].message.body, /choose how to resume/);
  // The data rides alongside so the app can open the session rather than just
  // opening.
  assert.equal(push.sends[0].message.data.name, 'bigjob');
  assert.equal(push.sends[0].message.data.event, 'session.awaiting-input');
});

test('an event nobody needs waking for is recorded but not pushed', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });

  await c.onHostMessage('unabandoned', { kind: 'event', event: 'session.started', name: 'api' });

  assert.equal(push.sends.length, 0, 'not everything that happens is worth a buzz');
  assert.equal(c.events.length, 1, 'but it is still worth recording');
});

test('one member’s boxes buzz a phone a bounded number of times an hour, and another member’s still arrive', async () => {
  // Unbounded before: 610 frames from one member's box naming a session it
  // did not hold were 598 pushes to the admin's phone, and on a relay fleet
  // the whole hour's budget, so member B's real question was refused (fifth
  // Workers audit). The bound is per person across boxes, since one member
  // may hold 25, and it must not cost an honest burst anything.
  const push = fakePusher();
  let clock = 1_700_000_000_000;
  const c = core({ push, now: () => clock });
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64) });
  for (const box of ['boxa1', 'boxa2', 'boxa3']) await admit(c, box, { enrolledBy: 'a@example.com' });
  await admit(c, 'boxb', { enrolledBy: 'b@example.com' });
  const fromA = () => push.sends.filter((s) => s.message.data.hostId.startsWith('boxa')).length;

  // Ten of A's sessions finishing in the same instant all arrive.
  for (let i = 0; i < 10; i++) await c.onHostMessage('boxa1', { kind: 'event', event: 'session.ended', name: `job-${i}` });
  assert.equal(fromA(), 10);
  // The same news again inside the quiet window is a repeat, not news.
  await c.onHostMessage('boxa1', { kind: 'event', event: 'session.ended', name: 'job-0' });
  assert.equal(fromA(), 10);

  // A flood spread over three boxes and fresh names is one person's allowance.
  for (let i = 0; i < 300; i++) {
    await c.onHostMessage(`boxa${(i % 3) + 1}`, { kind: 'event', event: 'session.awaiting-input', name: `flood-${i}`, text: 'flood' });
  }
  assert.equal(fromA(), 60, 'sixty in the hour from all of A’s boxes together');
  assert.equal(c.events.at(-1)?.name, 'flood-299', 'and the ring kept the latest of them all the same');

  await c.onHostMessage('boxb', { kind: 'event', event: 'session.awaiting-input', name: 'bjob', text: 'needs B' });
  assert.equal(push.sends.at(-1)?.message.data.name, 'bjob', 'B’s own box is not spent by A’s');

  clock += 60 * 60_000;
  await c.onHostMessage('boxa2', { kind: 'event', event: 'session.ended', name: 'later' });
  assert.equal(fromA(), 61, 'and the hour ends');
});

test('a box’s health changes spend the same hourly allowance as its sessions do', async () => {
  // Outside it before: #onHostState pushed every fault it had not said this
  // hour, and a fault carrying the box's own words was a new one per frame, so
  // a member's box held to sixty session pushes could send the admin's phone
  // as many health pushes as it had frames (sixth Workers audit). One count,
  // so a box's next way of saying something new is bounded too.
  const push = fakePusher();
  let clock = 1_700_000_000_000;
  const c = core({ push, now: () => clock });
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64) });
  for (const box of ['boxa1', 'boxa2']) await admit(c, box, { enrolledBy: 'a@example.com' });
  await admit(c, 'boxb', { enrolledBy: 'b@example.com' });
  const fromA = () => push.sends.filter((s) => s.message.data.hostId.startsWith('boxa')).length;
  const health = (/** @type {object} */ patch) => ({
    kind: 'health',
    health: { protocol: PROTOCOL_VERSION, labels: [], maxSessions: 4, running: 0, free: 4, sessions: [], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, ...patch },
  });

  await c.onHostMessage('boxa1', health({ claudeAccounts: 0 }));
  assert.equal(fromA(), 1, 'a box nobody can start a session on is news');
  for (let i = 0; i < 100; i++) {
    await c.onHostMessage('boxa1', { kind: 'event', event: 'session.awaiting-input', name: `flood-${i}`, text: 'flood' });
  }
  assert.equal(fromA(), 60, 'the fault was one of A’s sixty, not a sixty-first');

  await c.onHostMessage('boxa2', health({ hub: { reachable: false, reason: 'down' } }));
  assert.equal(fromA(), 60, 'and A’s other box’s fault waits for the hour like a session would');
  assert.equal(`${c.events.at(-1)?.hostId} ${c.events.at(-1)?.event}`, 'boxa2 host.degraded', 'though the ring has it');

  await c.onHostMessage('boxb', health({ claudeAccounts: 0 }));
  assert.equal(push.sends.at(-1)?.message.data.hostId, 'boxb', 'B’s box is not spent by A’s');
});

test('with no devices registered nothing is sent and nothing breaks', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.onHostMessage('h', { kind: 'event', event: 'session.ended', name: 'x' });
  assert.equal(push.sends.length, 0);
});

test('a push provider blowing up does not take the coordinator with it', async () => {
  const c = core({
    push: {
      async send() {
        throw new Error('FCM is having a day');
      },
    },
  });
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });

  await c.onHostMessage('h', { kind: 'event', event: 'session.error', name: 'x', text: 'boom' });

  assert.equal(c.events.length, 1, 'the event is still recorded');
});

test('events are bounded, because a coordinator is not a log server', async () => {
  const c = core();
  for (let i = 0; i < 500; i++) {
    await c.onHostMessage('h', { kind: 'event', event: 'session.started', name: `s${i}` });
  }
  assert.ok(c.events.length <= 200);
  assert.equal(c.events.at(-1)?.name, 's499', 'and it is the RECENT ones that are kept');
});

test('health arriving unsolicited is recorded, not treated as a stray reply', async () => {
  const c = core();
  c.hostConnected('unabandoned', () => {});

  await c.onHostMessage('unabandoned', {
    kind: 'health',
    health: { hostId: 'unabandoned', maxSessions: 5, running: 1, free: 4, labels: [], loadavg: [0, 0, 0], loggedIn: true, hub: { reachable: true } },
  });

  assert.equal(c.registry.get('unabandoned')?.state, 'healthy');
});

test('event text is turned into something a person would read', () => {
  assert.equal(describeEvent({ event: 'session.ended' }), 'finished');
  assert.equal(describeEvent({ event: 'session.rc-online' }), 'is ready to drive');
  assert.equal(describeEvent({ event: 'session.awaiting-input', text: 'pick one' }), 'pick one');
  assert.equal(describeEvent({ event: 'session.awaiting-input' }), 'is waiting for you');
});

// --- the senders ------------------------------------------------------------

test('with no credentials configured, push logs and says so', async () => {
  /** @type {string[]} */
  const lines = [];
  const pusher = pusherFromEnv({}, { info: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)) });

  const r = await pusher.send([{ token: 'a'.repeat(40), platform: 'ios' }], { title: 'x', body: 'y' });

  assert.equal(r.sent, 0);
  assert.match(lines.join('\n'), /not configured/);
});

test('a malformed service account falls back to logging rather than throwing', () => {
  // A coordinator that will not boot because push is misconfigured is worse
  // than one that cannot send notifications.
  /** @type {string[]} */
  const warned = [];
  const logger = { info() {}, warn: (/** @type {any} */ m) => warned.push(String(m)) };

  assert.ok(pusherFromEnv({ FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_FCM_SERVICE_ACCOUNT: 'not json' }, logger));
  assert.ok(pusherFromEnv({ FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_FCM_SERVICE_ACCOUNT: '{"project_id":"p"}' }, logger));

  // TWO WARNINGS EACH, and the second one is the point. The first names what is
  // wrong with the service account; the second says the fleet ended up with no
  // provider at all, which is the fact somebody waiting on a notification needs
  // and which used to be silent.
  assert.equal(warned.length, 4);
  assert.equal(warned.filter((w) => /no provider is configured/.test(w)).length, 2);
});

/** A service account with a real key, since fcmPusher signs before it sends. */
async function realServiceAccount() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return {
    client_email: 'svc@example.iam.gserviceaccount.com',
    project_id: 'p',
    private_key: `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----\n`,
  };
}

/** @param {string} status @param {number} code */
function fcmRejecting(status, code) {
  return async (/** @type {any} */ url) =>
    String(url).includes('oauth2')
      ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 })
      : new Response(JSON.stringify({ error: { status } }), { status: code });
}

test('an APNs token rejected by FCM is kept, not silently unregistered', async () => {
  // The failure this prevents: an iOS app registers with APNs directly and
  // posts the raw device token. FCM answers INVALID_ARGUMENT because that is
  // not an FCM registration token. Reporting it as dead made the coordinator
  // delete the registration — the phone unregistered itself, and the only
  // trace was a line saying a dead token was dropped.
  /** @type {string[]} */
  const warned = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn: (/** @type {any} */ m) => warned.push(String(m)) },
    fetchImpl: fcmRejecting('INVALID_ARGUMENT', 400),
  });

  const r = await pusher.send([{ token: 'a1b2c3d4e5f6', platform: 'ios' }], { title: 't', body: 'b' });
  assert.equal(r.sent, 0);
  assert.deepEqual(r.dead, [], 'a misconfigured token is not a dead one');
  // The message has to name the cause, because the symptom is silence.
  assert.match(warned.join('\n'), /INVALID_ARGUMENT/);
  assert.match(warned.join('\n'), /Firebase SDK|Messaging\.messaging/);
});

test('a genuinely unregistered token is still dropped', async () => {
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    fetchImpl: fcmRejecting('UNREGISTERED', 404),
  });

  const r = await pusher.send([{ token: 'gone-forever', platform: 'android' }], { title: 't', body: 'b' });
  assert.deepEqual(r.dead, ['gone-forever']);
});

test('a service account is read as raw JSON or as base64', () => {
  // Base64 exists because of systemd. An EnvironmentFile has no multi-line
  // values, and a service-account JSON arrives pretty-printed across a dozen
  // lines — so the only form that survives the box is one line of base64.
  const account = {
    project_id: 'p',
    client_email: 'e@example.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n',
  };
  const json = JSON.stringify(account);
  const b64 = Buffer.from(json, 'utf8').toString('base64');

  assert.deepEqual(parseServiceAccount(json), account);
  assert.deepEqual(parseServiceAccount(b64), account);
  // Still valid base64 after an editor, a YAML block or a copy-paste has
  // wrapped it.
  assert.deepEqual(parseServiceAccount(b64.replace(/(.{40})/g, '$1\n')), account);
  assert.deepEqual(parseServiceAccount(`  ${json}  `), account);
});

test('what systemd does to a raw-JSON service account is rejected, not half-read', () => {
  // The actual failure this guards: systemd expands C escapes inside a
  // double-quoted EnvironmentFile value, so the \n in private_key arrives as a
  // real newline — which is an illegal raw control character inside a JSON
  // string. Better to fall back to logging with an explanation than to throw
  // on a coordinator that was otherwise fine.
  const mangled = '{"project_id":"p","private_key":"-----BEGIN-----\n-----END-----"}';
  assert.equal(parseServiceAccount(mangled), null);

  /** @type {string[]} */
  const warned = [];
  const pusher = pusherFromEnv(
    { FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_FCM_SERVICE_ACCOUNT: mangled },
    { info() {}, warn: (/** @type {any} */ m) => warned.push(String(m)) },
  );
  assert.ok(pusher);
  // The message has to name the fix, since the symptom is silence.
  assert.match(warned.join('\n'), /base64/);
});

test('a base64 service account configures FCM end to end', () => {
  /** @type {string[]} */
  const infos = [];
  const encoded = Buffer.from(
    JSON.stringify({ project_id: 'proj-42', client_email: 'e', private_key: 'k' }),
    'utf8',
  ).toString('base64');
  pusherFromEnv({ FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_FCM_SERVICE_ACCOUNT: encoded }, { info: (/** @type {any} */ m) => infos.push(String(m)), warn() {} });
  assert.match(infos.join('\n'), /proj-42/);
});

test('the FCM JWT is signed with a real key and has the right shape', async () => {
  // Signing is where an FCM integration silently fails: Google returns an
  // opaque 400 and the cause is a header, a claim or the PEM parsing.
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----\n`;

  const jwt = await signJwtRS256({ iss: 'svc@example.iam.gserviceaccount.com', exp: 1, iat: 0 }, pem);

  const [header, claim, signature] = jwt.split('.');
  assert.equal(JSON.parse(Buffer.from(header, 'base64url').toString()).alg, 'RS256');
  assert.equal(JSON.parse(Buffer.from(claim, 'base64url').toString()).iss, 'svc@example.iam.gserviceaccount.com');

  const verified = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    pair.publicKey,
    Buffer.from(signature, 'base64url'),
    new TextEncoder().encode(`${header}.${claim}`),
  );
  assert.equal(verified, true, 'the signature must actually verify');
});

test('a PEM whose newlines survived an env var as backslash-n still parses', () => {
  // The single most common way an FCM service account is broken: the private
  // key goes through an environment variable and comes out with literal \\n.
  const real = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBg\n-----END PRIVATE KEY-----';
  const mangled = real.replace(/\n/g, '\\n');
  assert.deepEqual(pemToBytes(mangled), pemToBytes(real));
});

/** A real PKCS#8 key, because the sender signs before it ever fetches. */
async function realPem() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----\n`;
}

test('FCM reports dead tokens so they can be dropped rather than retried forever', async () => {
  const account = { client_email: 'a@b.iam.gserviceaccount.com', private_key: await realPem(), project_id: 'proj' };
  const pusher = fcmPusher(account, {
    now: () => 1000,
    // Skip the real OAuth exchange and the real key: this test is about how the
    // send loop treats each status.
    fetchImpl: /** @type {any} */ (async (url) => {
      if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }));
      const body = String(url).includes('messages:send') ? 'UNREGISTERED' : '';
      return new Response(body, { status: 404 });
    }),
    logger: { info() {}, warn() {} },
  });

  const r = await pusher.send([{ token: 'dead-token-aaaa', platform: 'android' }], { title: 't', body: 'b' });

  assert.equal(r.sent, 0);
  assert.deepEqual(r.dead, ['dead-token-aaaa']);
});

test('dead tokens are pruned from the registry', async () => {
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });
  await c.registerDevice({ platform: 'android', token: 'b'.repeat(40) });

  assert.equal(c.pruneDevices(['a'.repeat(40)]), 1);
  assert.equal(c.devices.size, 1);
});

test('the log pusher is a real sender, not a stub that pretends', async () => {
  const pusher = logPusher({ info() {} });
  const r = await pusher.send([{ token: 'x'.repeat(40), platform: 'ios' }], { title: 'a', body: 'b' });
  assert.deepEqual(r, { sent: 0, dead: [] });
});

// --- the test notification --------------------------------------------------

test('a test push reports what actually happened, not that it tried', async () => {
  // The whole value of this button is telling apart "delivered", "nobody is
  // registered" and "this coordinator only logs". A cheerful "sent!" in the
  // last two cases is worse than no button, because somebody then spends an
  // hour looking at the phone.
  const core = new CoordinatorCore({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    push: logPusher({ info() {} }),
  });

  const none = await core.testPush();
  assert.equal(none.ok, false);
  assert.equal(none.error?.code, 'no_devices');

  await core.registerDevice({ platform: 'ios', token: '4a7d1c9e0b3f5862'.repeat(4) });

  // logPusher reports sent: 0 — configured to log, so nothing was delivered.
  const logged = await core.testPush();
  assert.equal(logged.ok, false);
  assert.equal(logged.error?.code, 'not_delivered');
  assert.match(logged.text, /logging notifications/);
});

test('a test push that lands says so, and a dead token unregisters itself', async () => {
  /** @type {any[]} */
  const sent = [];
  const core = new CoordinatorCore({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    push: {
      async send(devices, message) {
        sent.push({ devices, message });
        return devices[0].token === 'dead-token-01' ? { sent: 0, dead: ['dead-token-01'] } : { sent: devices.length, dead: [] };
      },
    },
  });

  await core.registerDevice({ platform: 'android', token: 'alive-token-1' });
  const ok = await core.testPush();
  assert.equal(ok.ok, true);
  assert.equal(ok.sent, 1);
  assert.match(sent[0].message.body, /push is working/i);
  assert.equal(sent[0].message.data.event, 'test', 'the app can tell a test from a real event');

  await core.registerDevice({ platform: 'android', token: 'dead-token-01' });
  const gone = await core.testPush('dead-token-01');
  assert.equal(gone.ok, false);
  assert.match(gone.text, /dead/i);
  assert.equal(core.devices.has('dead-token-01'), false, 'a dead token is removed, not left to fail forever');
  assert.equal(core.devices.has('alive-token-1'), true, 'and the others are untouched');
});

test('a test push to one device does not wake the whole fleet', async () => {
  /** @type {any[]} */
  const seen = [];
  const core = new CoordinatorCore({
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    push: { async send(devices) { seen.push(devices.map((d) => d.token)); return { sent: devices.length, dead: [] }; } },
  });
  await core.registerDevice({ platform: 'ios', token: '0d'.repeat(32) });
  await core.registerDevice({ platform: 'ios', token: '5e'.repeat(32) });

  await core.testPush('0d'.repeat(32));
  assert.deepEqual(seen, [['0d'.repeat(32)]]);
});

// --- APNs -------------------------------------------------------------------

/** A .p8 as Apple hands it over, from a key generated here. */
async function apnsKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
  return {
    pair,
    pem: `-----BEGIN PRIVATE KEY-----\n${Buffer.from(pkcs8).toString('base64')}\n-----END PRIVATE KEY-----\n`,
  };
}

test('the APNs JWT is ES256, carries the key id, and verifies', async () => {
  // Getting this wrong is a 403 from Apple with a three-word reason, so it is
  // worth asserting against a real key rather than eyeballing the shape.
  const { pair, pem } = await apnsKey();
  const jwt = await signJwtES256({ iss: 'TEAMID1234', iat: 1_700_000_000 }, pem, 'KEYID5678');

  const [h, c, sig] = jwt.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  assert.equal(header.alg, 'ES256');
  assert.equal(header.kid, 'KEYID5678', 'the key id lives in the header, not the claim');
  assert.equal(JSON.parse(Buffer.from(c, 'base64url').toString()).iss, 'TEAMID1234');

  const signature = Buffer.from(sig, 'base64url');
  assert.equal(signature.length, 64, 'raw r||s, not DER — the mistake that makes Apple say InvalidProviderToken');
  assert.equal(
    await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, signature, new TextEncoder().encode(`${h}.${c}`)),
    true,
  );
});

test('an APNs push sends what Apple expects and drops a token Apple has buried', async () => {
  const { pem } = await apnsKey();
  /** @type {any[]} */
  const calls = [];
  const pusher = apnsPusher(
    { keyId: 'K', teamId: 'T', bundleId: 'network.thetech.fleetwright', privateKey: pem },
    {
      logger: { info() {}, warn() {} },
      deliver: async (token, payload, headers) => {
        calls.push({ token, payload: JSON.parse(payload), headers });
        return token === 'gone' ? { status: 410, body: '{"reason":"Unregistered"}' } : { status: 200, body: '' };
      },
    },
  );

  const r = await pusher.send(
    [{ token: 'alive', platform: 'ios' }, { token: 'gone', platform: 'ios' }],
    { title: 'cc-brave-otter', body: 'is waiting for you', data: { name: 'cc-brave-otter' } },
  );

  assert.equal(r.sent, 1);
  assert.deepEqual(r.dead, ['gone'], '410 means the app is gone, so the registration should not survive it');

  const first = calls[0];
  assert.equal(first.headers['apns-topic'], 'network.thetech.fleetwright', 'the topic is the bundle id');
  assert.equal(first.headers['apns-push-type'], 'alert');
  assert.equal(first.headers['apns-priority'], '10');
  assert.match(first.headers.authorization, /^bearer eyJ/);
  assert.equal(first.payload.aps.alert.title, 'cc-brave-otter');
  assert.equal(first.payload.name, 'cc-brave-otter', 'data rides alongside aps so the app can deep-link');
});

test('a Live Activity update goes to the activity topic as its own push type, and an ended one’s token comes back dead', async () => {
  // Apple rejects a `liveactivity` push to the bare bundle id and never
  // delivers an `alert` to an activity token, so both of these are the
  // difference between a bar that moves and one that silently never does.
  const { pem } = await apnsKey();
  /** @type {any[]} */
  const calls = [];
  const pusher = apnsPusher(
    { keyId: 'K', teamId: 'T', bundleId: 'network.thetech.fleetwright', privateKey: pem },
    {
      logger: { info() {}, warn() {} },
      now: () => Date.UTC(2026, 11, 10, 12),
      deliver: async (token, payload, headers) => {
        calls.push({ token, payload: JSON.parse(payload), headers });
        return token === 'ended' ? { status: 400, body: '{"reason":"ExpiredToken"}' } : { status: 200, body: '' };
      },
    },
  );
  const r = await /** @type {any} */ (pusher).activity(['live', 'ended'], { event: 'end', state: { step: 5, of: 5 }, dismissAt: Date.UTC(2026, 11, 10, 12, 15), priority: 5 });
  assert.deepEqual(r, { sent: 1, dead: ['ended'] });
  assert.equal(calls[0].headers['apns-topic'], 'network.thetech.fleetwright.push-type.liveactivity');
  assert.equal(calls[0].headers['apns-push-type'], 'liveactivity');
  assert.equal(calls[0].headers['apns-priority'], '5', 'the bar moving spent Apple’s priority-10 budget');
  assert.deepEqual(calls[0].payload.aps, { timestamp: Date.UTC(2026, 11, 10, 12) / 1000, event: 'end', 'content-state': { step: 5, of: 5 }, 'dismissal-date': Date.UTC(2026, 11, 10, 12, 15) / 1000 });
});

test('the bearer token is reused rather than minted per notification', async () => {
  // Apple rate-limits providers that regenerate too often, and a fleet event
  // can fan out to every phone at once.
  const { pem } = await apnsKey();
  const seen = new Set();
  const pusher = apnsPusher(
    { keyId: 'K', teamId: 'T', bundleId: 'b', privateKey: pem },
    {
      logger: { info() {}, warn() {} },
      deliver: async (_t, _p, headers) => {
        seen.add(headers.authorization);
        return { status: 200, body: '' };
      },
    },
  );
  await pusher.send([{ token: 'a', platform: 'ios' }, { token: 'b', platform: 'ios' }], { title: 't', body: 'b' });
  await pusher.send([{ token: 'c', platform: 'ios' }], { title: 't', body: 'b' });
  assert.equal(seen.size, 1);
});

test('iOS goes to APNs and everything else goes to FCM', async () => {
  // The bug this whole sender exists for: an APNs device token handed to FCM,
  // rejected, and the registration deleted. Routing is what makes that
  // impossible rather than unlikely.
  /** @type {string[]} */
  const toApns = [];
  /** @type {string[]} */
  const toFcm = [];
  const pusher = routingPusher({
    ios: { async send(devices) { toApns.push(...devices.map((d) => d.token)); return { sent: devices.length, dead: [] }; } },
    other: { async send(devices) { toFcm.push(...devices.map((d) => d.token)); return { sent: devices.length, dead: ['bad'] }; } },
  });

  const r = await pusher.send(
    [
      { token: 'iphone', platform: 'ios' },
      { token: 'pixel', platform: 'android' },
      { token: 'browser', platform: 'web' },
    ],
    { title: 't', body: 'b' },
  );

  assert.deepEqual(toApns, ['iphone']);
  assert.deepEqual(toFcm, ['pixel', 'browser']);
  assert.equal(r.sent, 3);
  assert.deepEqual(r.dead, ['bad'], 'dead tokens from either side come back together');
});

test('half a set of APNs credentials is refused rather than half-configured', () => {
  /** @type {string[]} */
  const warned = [];
  const logger = { info() {}, warn: (/** @type {any} */ m) => warned.push(String(m)) };
  const pusher = pusherFromEnv({ FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_APNS_KEY_ID: 'K', FLEETWRIGHT_APNS_TEAM_ID: 'T' }, logger);
  assert.ok(pusher);
  assert.match(warned.join('\n'), /all three/);
});

test('push is off unless it is switched on, credentials or not', async () => {
  // It used to turn itself on whenever the credentials happened to be present.
  // Fine for one deployment, wrong for a fork: those credentials are ours and
  // they address our app's device tokens, so acquiring them by copying a config
  // would mean a fork notifying our users' phones. Turning push on is a line
  // somebody wrote.
  const { pusherFromEnv: fromEnv } = await import('../src/fleet/push.js');
  /** @type {string[]} */
  const said = [];
  const logger = { info: (/** @type {any} */ m) => said.push(String(m)), warn: (/** @type {any} */ m) => said.push(String(m)) };

  const off = fromEnv({ FLEETWRIGHT_FCM_SERVICE_ACCOUNT: '{"project_id":"p"}' }, logger);
  assert.ok(off, 'a disabled fleet still gets a sender — it logs rather than sends');
  // SAID OUT LOUD. Silence is how a fleet discovers on the day it matters that
  // push was never wired up.
  assert.match(said.join('\n'), /disabled \(FLEETWRIGHT_PUSH is not set\)/);

  // "0" and "false" are truthy strings in JavaScript, and a config where
  // FLEETWRIGHT_PUSH = "0" turned push ON would be a config nobody can read.
  for (const value of ['0', 'false', 'no', 'off', '']) {
    said.length = 0;
    fromEnv({ FLEETWRIGHT_PUSH: value, FLEETWRIGHT_FCM_SERVICE_ACCOUNT: '{"project_id":"p"}' }, logger);
    assert.match(said.join('\n'), /disabled/, `FLEETWRIGHT_PUSH=${JSON.stringify(value)} enabled push`);
  }

  said.length = 0;
  fromEnv({ FLEETWRIGHT_PUSH: '1', FLEETWRIGHT_FCM_SERVICE_ACCOUNT: '{"project_id":"p"}' }, logger);
  assert.equal(/disabled/.test(said.join('\n')), false, 'switched on and still disabled');
});

test('switched on with no provider is the loudest case, not the quietest', async () => {
  // THE ONE COMBINATION THAT SAID NOTHING, and it is the state every fork
  // deploying this repository's committed wrangler.toml lives in: the switch is
  // on and no credentials exist.
  //
  // The silence was assembled out of three reasonable silences — the switch
  // only logged on its unset branch, and neither provider warns when its
  // credentials are simply absent, because absent is the ordinary case for the
  // provider you are not using. That is how this failure always happens.
  const { pusherFromEnv: fromEnv } = await import('../src/fleet/push.js');
  /** @type {string[]} */
  const said = [];
  fromEnv({ FLEETWRIGHT_PUSH: '1' }, {
    info: (/** @type {any} */ m) => said.push(String(m)),
    warn: (/** @type {any} */ m) => said.push(String(m)),
  });

  const text = said.join('\n');
  assert.match(text, /no provider is configured/);
  // NAMES THE VARIABLES, because the person reading this log is the one who can
  // set them, and "push is not configured" sends them to a document.
  assert.match(text, /FLEETWRIGHT_APNS_KEY/);
  assert.match(text, /FLEETWRIGHT_FCM_SERVICE_ACCOUNT/);
  // And says how to make it stop, so a fleet that meant it is not nagged into
  // ignoring the line that will matter later.
  assert.match(text, /Unset FLEETWRIGHT_PUSH if that is deliberate/);
});

test('our deployment switches it on, and the switch is a var rather than a secret', () => {
  // A [vars] entry, not `wrangler secret put`: it authorises nothing and
  // configures something, and Cloudflare keeps vars and secrets in ONE
  // namespace — so a name that is both is a deploy that clobbers the secret.
  // Ours, which is wrangler.production.toml — the default config deliberately
  // sets no vars at all. See test/fork-safe-config.test.js.
  const toml = readFileSync(new URL('../worker/wrangler.production.toml', import.meta.url), 'utf8');
  const settings = toml.replace(/^\s*#.*$/gm, '');
  assert.match(settings, /FLEETWRIGHT_PUSH = "1"/, 'our own deployment has push off');
  assert.ok(
    settings.indexOf('[vars]') < settings.indexOf('FLEETWRIGHT_PUSH'),
    'FLEETWRIGHT_PUSH fell out of [vars] — a table header above it moved it out of scope',
  );
});

// --- one device, one failure --------------------------------------------------

test('a device whose envelope cannot be sealed does not stop the others being sent', async () => {
  // envelopeFor runs INSIDE the per-device loop, and it is the one step that
  // can throw on a stored value rather than on the network: a pushKey that
  // imported at registration and does not now. Before the loop was guarded,
  // that throw left the loop, every later device was never tried, and the
  // only trace was one warning — a fleet-wide silence caused by one row (#351).
  /** @type {string[]} */
  const delivered = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
      if (String(url).includes('oauth2')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      }
      delivered.push(JSON.parse(init.body).message.token);
      return new Response('{}', { status: 200 });
    },
  });
  const r = await pusher.send(
    [
      { platform: 'android', token: 'first-fine-token' },
      // A key that is not a key: sealTo throws on it.
      { platform: 'android', token: 'bad-key-token', pushKey: 'not-a-public-key' },
      { platform: 'android', token: 'third-fine-token' },
    ],
    { title: 'Fleetwright', body: 'x', data: { event: 'test', name: '', hostId: '', url: '' } },
  );
  assert.deepEqual(delivered, ['first-fine-token', 'third-fine-token'], 'the bad row is skipped, not fatal');
  assert.equal(r.sent, 2);
});

test('a sender for one platform blowing up does not stop the other platform', async () => {
  /** @type {string[]} */
  const seen = [];
  const pusher = routingPusher({
    ios: { async send() { throw new Error('APNs is having a day'); } },
    other: { async send(devices) { seen.push(...devices.map((d) => d.token)); return { sent: devices.length, dead: [] }; } },
    logger: { warn() {} },
  });
  const r = await pusher.send(
    [{ platform: 'ios', token: 'i'.repeat(64) }, { platform: 'android', token: 'a'.repeat(40) }],
    { title: 't', body: 'b', data: { event: 'test', name: '', hostId: '', url: '' } },
  );
  assert.deepEqual(seen, ['a'.repeat(40)]);
  assert.equal(r.sent, 1);
});

test('unspent pins are bounded, like every other transient store', async () => {
  const { Enrollment } = await import('../src/fleet/coordinator/enrollment.js');
  const e = new Enrollment({ now: () => 1_000 });
  const first = e.mint({ purpose: 'host' }).code;
  for (let i = 0; i < 205; i++) e.mint({ purpose: 'host' });
  assert.ok(e.pending.size <= 200, `${e.pending.size} pins waiting`);
  assert.equal(e.pending.has(first), false, 'the oldest is the one that goes');
});

// --- a token belongs to the credential that registered it --------------------

test('a member cannot re-register somebody else’s push token', async () => {
  // Rows are keyed by push token, so any member who learned another phone's
  // token could re-register it under their own credential: the victim's row
  // replaced, revoking the victim no longer removing it, revoking the attacker
  // silently killing the victim's push (#351).
  const c = core();
  await c.registerDevice({ platform: 'ios', token: 'e'.repeat(64), clientId: 'victim', actor: 'fleet:v@x.com' });
  const r = await c.registerDevice({ platform: 'ios', token: 'e'.repeat(64), clientId: 'attacker', actor: 'fleet:a@x.com' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not_yours');
  const row = c.devices.get('e'.repeat(64));
  assert.equal(row?.clientId, 'victim', 'the row is untouched');
  assert.equal(row?.actor, 'fleet:v@x.com');
  // The victim's own re-registration still updates it.
  assert.equal((await c.registerDevice({ platform: 'ios', token: 'e'.repeat(64), clientId: 'victim' })).ok, true);
});

test('a push token has one spelling, so an alias of somebody else’s is not a new phone', async () => {
  // The check above compares map keys, and the APNs sender puts the token in a
  // URL path, where `zz/../<token>` loses its dot segments and `<token>#zz` its
  // fragment. Both were new keys with the victim's delivery address, so a
  // member who learned a colleague's token registered an alias of it and sent
  // that colleague's phone their own notifications, which the colleague could
  // neither test nor remove.
  const c = core();
  const victim = '9b1f3c7e5a2d4806'.repeat(4);
  await c.registerDevice({ platform: 'ios', token: victim, clientId: 'victim', actor: 'fleet:v@x.com' });
  for (const alias of [`zz/../${victim}`, `${victim}#zz`, `${victim}?zz`, `${victim}/`, ` ${victim}`]) {
    const r = await c.registerDevice({ platform: 'ios', token: alias, clientId: 'attacker', actor: 'fleet:a@x.com' });
    assert.equal(r.ok, false, `${JSON.stringify(alias)} was accepted`);
  }
  // The same bytes in capitals are the same phone, so the same row, and its owner's.
  const upper = await c.registerDevice({ platform: 'ios', token: victim.toUpperCase(), clientId: 'attacker', actor: 'fleet:a@x.com' });
  assert.equal(upper.code, 'not_yours');
  assert.deepEqual([...c.devices.keys()], [victim]);
});

test('an APNs token goes in the URL as one path segment', async () => {
  // Registration accepts only hex now, but rows stored before it did are
  // loaded as they were, and the relay passes on whatever a fleet sends it. A
  // token that is a path in disguise must stay a token Apple refuses, not
  // become the address of a phone it was never registered as.
  const { pem } = await apnsKey();
  const victim = '9b1f3c7e5a2d4806'.repeat(4);
  const real = globalThis.fetch;
  /** @type {string[]} */
  const urls = [];
  globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ url) => {
    urls.push(String(url));
    return new Response('{"reason":"BadDeviceToken"}', { status: 400 });
  });
  try {
    const pusher = apnsPusher({ keyId: 'K', teamId: 'T', bundleId: 'network.thetech.fleetwright', privateKey: pem }, { logger: { info() {}, warn() {} } });
    await pusher.send([{ token: `zz/../${victim}`, platform: 'ios' }, { token: `${victim}#zz`, platform: 'ios' }], { title: 't', body: 'b', data: {} });
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(urls.length, 2);
  for (const url of urls) assert.notEqual(new URL(url).pathname, `/3/device/${victim}`, url);
});

test('an admin-token re-registration keeps the row revocable', async () => {
  // A registration made with the admin token carries no clientId. If it
  // replaced a phone's row wholesale, revokeClient could never remove that
  // phone again — the unrevocable admin row the same issue names. The row
  // keeps the credential it had.
  const c = core();
  await c.registerDevice({ platform: 'android', token: 'p'.repeat(40), clientId: 'phone-1', actor: 'fleet:p@x.com' });
  const r = await c.registerDevice({ platform: 'android', token: 'p'.repeat(40) });
  assert.equal(r.ok, true);
  assert.equal(c.devices.get('p'.repeat(40))?.clientId, 'phone-1');
  assert.equal(c.devices.get('p'.repeat(40))?.actor, 'fleet:p@x.com');
  assert.equal(c.revokeClient('phone-1').devices, 1, 'and revoking the phone still removes it');
});

// --- nothing is delivered late, and a newer word replaces an older one ---------

test('an APNs push expires, collapses per session, and says when it was sent', async () => {
  const { pem } = await apnsKey();
  /** @type {any[]} */
  const calls = [];
  const pusher = apnsPusher(
    { keyId: 'K', teamId: 'T', bundleId: 'network.thetech.fleetwright', privateKey: pem },
    {
      logger: { info() {}, warn() {} },
      now: () => 1_700_000_000_000,
      deliver: async (token, payload, headers) => {
        calls.push({ token, payload: JSON.parse(payload), headers });
        return { status: 200, body: '' };
      },
    },
  );
  await pusher.send([{ token: 'alive', platform: 'ios' }], { title: 't', body: 'b', data: { name: 'cc-brave-otter', event: 'session.awaiting-input' } });
  const { headers, payload } = calls[0];
  // An hour, in Apple's units: seconds since the epoch.
  assert.equal(headers['apns-expiration'], String(1_700_000_000 + 3600));
  assert.equal(headers['apns-collapse-id'], 'cc-brave-otter');
  assert.equal(payload.sentAt, '1700000000000');
});

test('an FCM push carries a ttl, a collapse key, and when it was sent', async () => {
  /** @type {any[]} */
  const bodies = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    now: () => 1_700_000_000_000,
    fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
      if (String(url).includes('oauth2')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      }
      bodies.push(JSON.parse(init.body).message);
      return new Response('{}', { status: 200 });
    },
  });
  await pusher.send([{ platform: 'android', token: 'a'.repeat(40) }], { title: 't', body: 'b', data: { name: 'cc-brave-otter', event: 'session.awaiting-input' } });
  const m = bodies[0];
  assert.equal(m.android.ttl, '3600s');
  assert.equal(m.android.collapse_key, 'cc-brave-otter');
  assert.equal(m.data.sentAt, '1700000000000');
  // A test notification names no session and collapses with nothing.
  await pusher.send([{ platform: 'android', token: 'a'.repeat(40) }], { title: 't', body: 'b', data: { event: 'test', name: '', hostId: '', url: '' } });
  assert.equal(bodies[1].android.collapse_key, undefined);
});

// --- a phone with no key -----------------------------------------------------
//
// What a keyless phone is sent crosses Apple or Google, and a relay when there
// is one, in the clear, and an admin's phone is sent every session's. Its
// prompt id and digits were what a forged push to a phone WITH a key needed
// (docs/security.md, G15), so they are sealed or not sent, and the answer
// category with them: a keyless phone gets a notification that opens the app.

/** A session asking, as #notify sends it, and a phone's public push key. */
const ASKING = {
  title: 'cc-brave-otter on deb132',
  body: 'Do you want to run npm install?',
  category: 'fleet.prompt.permission',
  data: { event: 'session.awaiting-input', name: 'cc-brave-otter', hostId: 'deb132', url: '', promptId: 'p-01J8', promptKind: 'permission', answers: 'a:1,b:3' },
};
const PUSH_KEY = JSON.parse(readFileSync(new URL('./fixtures/parity/push-envelope.json', import.meta.url), 'utf8')).recipient.pushKey;
const ANSWERING = /promptId|promptKind|answers|p-01J8|a:1,b:3/;

test('by APNs, a phone with no push key is sent the question with no buttons and nothing a button acts on', async () => {
  /** @type {Record<string, any>} */
  const calls = {};
  const pusher = apnsPusher(
    { keyId: 'K', teamId: 'T', bundleId: 'network.thetech.fleetwright', privateKey: (await apnsKey()).pem },
    {
      logger: { info() {}, warn() {} },
      now: () => 1_700_000_000_000,
      deliver: async (token, payload) => { calls[token] = JSON.parse(payload); return { status: 200, body: '' }; },
    },
  );
  await pusher.send([{ token: 'keyless', platform: 'ios' }, { token: 'keyed', platform: 'ios', pushKey: PUSH_KEY }], ASKING);

  const keyless = calls.keyless;
  assert.equal(keyless.aps.category, undefined, 'iOS draws the answer buttons on a phone that has nothing to answer with');
  assert.doesNotMatch(JSON.stringify(keyless), ANSWERING, 'a prompt id or the digits went out unsealed');
  // Still the notification: what is asked, where, and a tap that opens it.
  assert.deepEqual(keyless.aps.alert, { title: ASKING.title, body: ASKING.body });
  assert.equal(keyless.name, 'cc-brave-otter');
  assert.equal(keyless.hostId, 'deb132');

  // A phone with a key still gets its buttons, with everything they act on sealed.
  const keyed = calls.keyed;
  assert.equal(keyed.aps.category, 'fleet.prompt.permission');
  assert.equal(keyed.aps['mutable-content'], 1);
  assert.deepEqual(Object.keys(keyed).sort(), ['aps', 'e']);
});

test('by FCM, a phone with no push key is sent the question for the tray to draw, with nothing a button acts on', async () => {
  /** @type {any[]} */
  const bodies = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    now: () => 1_700_000_000_000,
    fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
      if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      bodies.push(JSON.parse(init.body).message);
      return new Response('{}', { status: 200 });
    },
  });
  await pusher.send([{ platform: 'android', token: 'k'.repeat(40) }, { platform: 'android', token: 'p'.repeat(40), pushKey: PUSH_KEY }], ASKING);
  const [keyless, keyed] = bodies;

  assert.doesNotMatch(JSON.stringify(keyless), ANSWERING, 'a prompt id or the digits went out unsealed');
  assert.equal(keyless.data.category, undefined, 'Android draws the answer buttons on a phone that has nothing to answer with');
  assert.equal(keyless.apns.payload.aps.category, undefined, 'and iOS does, through the bridge');
  // The tray draws it, and a tap opens the app on the session.
  assert.deepEqual(keyless.notification, { title: ASKING.title, body: ASKING.body });
  assert.equal(keyless.data.name, 'cc-brave-otter');

  assert.equal(keyed.notification, undefined);
  assert.deepEqual(Object.keys(keyed.data).sort(), ['category', 'e']);
  assert.equal(keyed.apns.payload.aps.category, 'fleet.prompt.permission');
});

// --- back at its prompt --------------------------------------------------------
//
// The host says `session.ready` on every return to the CLI's own prompt. The
// ring keeps all of them; the phone is told about two kinds and no others.

test('a session started from a profile coming back to its prompt is the "done" the phone gets', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64) });

  await c.onHostMessage('deb132', { kind: 'event', event: 'session.ready', name: 'nightly-1', text: 'is back at its prompt', profile: 'nightly' });

  assert.equal(push.sends.length, 1);
  assert.match(push.sends[0].message.title, /nightly-1 on deb132/);
  assert.equal(push.sends[0].message.body, 'is back at its prompt');
  assert.equal(push.sends[0].message.data.event, 'session.ready');
  // The name travels on the ring; the content never left the box.
  assert.equal(c.events[0].profile, 'nightly');
});

test('a session handed its task in words coming back is the same "done", and only that it had one travels', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64) });

  await c.onHostMessage('deb132', { kind: 'event', event: 'session.ready', name: 'build-1', text: 'is back at its prompt', tasked: true });

  assert.equal(push.sends.length, 1, 'a job handed over coming back is what the phone is for');
  assert.equal(c.events[0].tasked, true);
  // A flag, not the words: an event carrying `tasked: "rm -rf"` keeps nothing of it.
  await c.onHostMessage('deb132', { kind: 'event', event: 'session.ready', name: 'build-2', text: 'is back at its prompt', tasked: 'rm -rf' });
  assert.equal(c.events.at(-1)?.tasked, undefined);
});

test('a turn in a conversation somebody is driving by hand is recorded and not pushed', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'ios', token: 'a'.repeat(64) });

  await c.onHostMessage('deb132', { kind: 'event', event: 'session.ready', name: 'chat', text: 'is back at its prompt' });

  assert.equal(push.sends.length, 0, 'a buzz per turn is how the one that matters gets switched off');
  assert.equal(c.events.length, 1, 'still on the ring, for fleet_events and the console');
  assert.equal(c.events[0].profile, undefined);
});

test('on a temporary machine, coming back to the prompt is a bill still running, and says so', async () => {
  const push = fakePusher();
  const c = core({ push });
  await c.registerDevice({ platform: 'android', token: 'a'.repeat(40) });
  c.registry.connect('runner-7', () => {}, { ephemeral: true });

  await c.onHostMessage('runner-7', { kind: 'event', event: 'session.ready', name: 'build', text: 'is back at its prompt' });

  assert.equal(push.sends.length, 1, 'no profile, but the machine is paid for by the minute');
  assert.match(push.sends[0].message.body, /^is back at its prompt\. This is a temporary machine, and it keeps running, and costing, until it is stopped or its time is up\.$/);
  assert.match(String(c.events[0].text), /temporary machine/, 'the ring says it too');
});

test('back at its prompt reads as a sentence', () => {
  assert.equal(describeEvent({ event: 'session.ready' }), 'is back at its prompt');
  assert.equal(describeEvent({ event: 'session.ready', text: 'is back at its prompt. This is a temporary machine' }), 'is back at its prompt. This is a temporary machine');
});

test('setup progress reaches an Android app data-only, so the tray never draws a step over its progress bar', async () => {
  // Reported by the Android layer of the hypervisor round: the app keeps one
  // ongoing notification with a progress bar, but an unencrypted push with a
  // `notification` block is drawn by the tray while the app is in the
  // background and never reaches it, which is the whole time progress matters.
  /** @type {any[]} */
  const bodies = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    fetchImpl: async (/** @type {any} */ url, /** @type {any} */ init) => {
      if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      bodies.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    },
  });
  const device = [{ token: 'android-1', platform: 'android' }];
  await pusher.send(device, { title: 'Adding a hypervisor', body: 'Step 2 of 8', drawnByApp: true, data: { kind: 'xosetup', step: '1' } });
  await pusher.send(device, { title: 'Session waiting', body: 'is waiting for you' });

  const [progress, ordinary] = bodies.map((b) => b.message);
  assert.equal('notification' in progress, false, 'the app draws it');
  assert.equal(progress.data.title, 'Adding a hypervisor', 'and so the words travel in data');
  assert.equal(progress.data.kind, 'xosetup');
  assert.ok(ordinary.notification, 'everything else keeps the tray’s own delivery');
});

test('a notification the app has work behind wakes it on iOS, alongside the alert, and on Android arrives as data', async () => {
  // A pool's own machine asking to join: the phone that made it lets it in
  // by itself from the push (core.js #pushHolderAsk). iOS runs the app for it
  // only when asked with content-available, and still shows the alert for a
  // phone it did not wake; Android runs the app for any data-only message.
  /** @type {any[]} */
  const bodies = [];
  const pusher = fcmPusher(await realServiceAccount(), {
    logger: { info() {}, warn() {} },
    fetchImpl: async (/** @type {any} */ url, /** @type {any} */ init) => {
      if (String(url).includes('oauth2')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      bodies.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    },
  });
  const ask = { title: 'holder-0a1b2c is ready to join', body: 'The pool’s own machine for xo.lan.', category: 'fleet.holder.join', drawnByApp: true, wake: true, data: { kind: 'holder-join', hostId: 'holder-0a1b2c' } };
  await pusher.send([{ token: 'ios-1', platform: 'ios' }, { token: 'android-1', platform: 'android' }], ask);
  await pusher.send([{ token: 'ios-1', platform: 'ios' }], { title: 'Session waiting', body: 'is waiting for you' });
  const [ios, android, plain] = bodies.map((b) => b.message);
  assert.equal(ios.apns.payload.aps['content-available'], 1, 'iOS is asked to wake the app');
  assert.equal(ios.apns.payload.aps.category, 'fleet.holder.join', 'with Let it in on the alert');
  assert.equal('notification' in android, false, 'Android gets it as data, which runs the app');
  assert.equal(android.data.kind, 'holder-join');
  assert.equal(plain.apns.payload.aps['content-available'], undefined, 'nothing else wakes the app');

  /** @type {any[]} */
  const calls = [];
  const direct = apnsPusher(
    { keyId: 'K1', teamId: 'T1', bundleId: 'network.thetech.fleetwright', privateKey: (await apnsKey()).pem },
    { logger: { info() {}, warn() {} }, deliver: async (/** @type {string} */ token, /** @type {string} */ payload) => { calls.push(JSON.parse(payload)); return { status: 200, body: '' }; } },
  );
  await direct.send([{ token: 'ios-2', platform: 'ios' }], ask);
  assert.equal(calls[0].aps['content-available'], 1, 'and straight to APNs the same');
  assert.equal(calls[0].aps.category, 'fleet.holder.join');
  assert.ok(calls[0].aps.alert, 'alongside the alert, never instead of it');
});
