// Sign in with Apple's one notification address, for every fleet
// (src/fleet/coordinator/apple-notify.js, worker/src/apple.js).
//
// Apple takes one server-to-server endpoint per App ID. In tenant mode it is
// the auth host's, which checks Apple's signature once and tells every fleet
// in the directory that is not deleted to sign the person out. Through the
// Worker's front door, with Apple's keys stood in for as identity.test.js
// does it: a key of our own, served where Apple's would be fetched.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { forgetJwks } from '../src/fleet/coordinator/oidc.js';
import { APPLE_WITHDRAWAL_HEADER, fanOutAppleNotification } from '../src/fleet/coordinator/apple-notify.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { deployment as deploymentOf, AUDIENCE, DOMAIN, LEGACY } from './helpers/tenant-deployment.js';

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

const AUTH = `auth.${DOMAIN}`;

/**
 * Apple, as far as a notification's signature goes: a key served at Apple's
 * key address, and a notification signed with it. Only Apple's own URLs are
 * answered here; everything else goes where it was going.
 *
 * @param {import('node:test').TestContext} t
 */
async function apple(t) {
  forgetJwks();
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const keys = [{ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'a1', alg: 'RS256', use: 'sig' }];
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ input, /** @type {any} */ init) => {
    const url = String(typeof input === 'string' ? input : input.url);
    if (url === 'https://appleid.apple.com/.well-known/openid-configuration') {
      return new Response(JSON.stringify({ issuer: 'https://appleid.apple.com', jwks_uri: 'https://appleid.apple.com/auth/keys' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://appleid.apple.com/auth/keys') return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    return real(input, init);
  });
  t.after(() => { globalThis.fetch = real; forgetJwks(); });
  const b64 = (/** @type {any} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  /** @param {Record<string, unknown>} claims */
  const signed = async (claims) => {
    const h = b64({ alg: 'RS256', kid: 'a1', typ: 'JWT' });
    const c = b64(claims);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${c}`));
    return `${h}.${c}.${Buffer.from(sig).toString('base64url')}`;
  };
  /**
   * A notification of `type` about `who`, IN APPLE'S DOCUMENTED SHAPE
   * ("Processing changes for Sign in with Apple accounts"): `iat` and `jti`
   * and no `exp`, and events of `type`, `sub` and `event_time`. A
   * withdrawal carries no email; only the email-forwarding ones do.
   * @param {string} type @param {{ sub: string, email?: string }} who @param {{ iat?: number, jti?: string }} [o]
   */
  const note = (type, who, { iat = Math.floor(Date.now() / 1000), jti = crypto.randomUUID() } = {}) => signed({
    iss: 'https://appleid.apple.com', aud: AUDIENCE, iat, jti,
    events: JSON.stringify({ type, sub: who.sub, event_time: Date.now(), ...(who.email ? { email: who.email } : {}) }),
  });
  /**
   * Signed in to `host` with Apple, as `email` with Apple user id `sub`: the
   * credential keeps the id, which is how a withdrawal finds the person.
   * @param {any} d @param {string} host @param {string} email @param {string} sub
   */
  const signIn = async (d, host, email, sub) => {
    if (!String(d.env.FLEETWRIGHT_AUTH_ISSUERS).includes('appleid')) d.env.FLEETWRIGHT_AUTH_ISSUERS = `${d.env.FLEETWRIGHT_AUTH_ISSUERS},https://appleid.apple.com`;
    const now = Math.floor(Date.now() / 1000);
    const idToken = await signed({ iss: 'https://appleid.apple.com', aud: AUDIENCE, sub, email, email_verified: 'true', iat: now, exp: now + 600, jti: crypto.randomUUID() });
    const r = await d.call(host, '/api/session', { method: 'POST', body: { idToken } });
    return { ...r, token: r.body?.token ?? '' };
  };
  return { note, signIn };
}

/** Yumi, as Apple names her: by her Apple user id, which is all a withdrawal carries. */
const YUMI_APPLE = { sub: '000123.0a1b2c3d4e5f.0456' };

/**
 * Two fleets yumi@b.test is in, signed in to both with Apple.
 * @param {(d: any, host: string, email: string, sub: string) => Promise<any>} signIn
 */
async function twoFleets(signIn) {
  const d = await deploymentOf(issuer);
  await d.directory.create('koji', 'yumi@b.test');
  const KOJI = `koji.${DOMAIN}`;
  const atYumi = await signIn(d, d.YUMI, 'yumi@b.test', YUMI_APPLE.sub);
  const atKoji = await signIn(d, KOJI, 'yumi@b.test', YUMI_APPLE.sub);
  assert.deepEqual([atYumi.status, atKoji.status], [200, 200], JSON.stringify([atYumi.body, atKoji.body]));
  /** Whether this credential still opens this fleet. @param {string} host @param {string} token */
  const opens = async (host, token) => (await d.call(host, '/api/hosts', { token })).status === 200;
  return { d, KOJI, atYumi, atKoji, opens };
}

test('a withdrawal at Apple, posted once to the auth host, signs the person out of every fleet', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atYumi, atKoji, opens } = await twoFleets(signIn);
  assert.ok(await opens(d.YUMI, atYumi.token) && await opens(KOJI, atKoji.token));
  const r = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await opens(d.YUMI, atYumi.token), false, 'still signed in to yumi');
  assert.equal(await opens(KOJI, atKoji.token), false, 'still signed in to koji');
  // AND WITH THE AUTH HOST SET, the auth host's own routing (auth-host.js)
  // answers everything else there, and this path is still Apple's: it is
  // taken first, before the auth host's refusals would call it nobody's.
  d.env.FLEETWRIGHT_AUTH_HOST = AUTH;
  const again = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('account-delete', YUMI_APPLE) } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const other = await d.call(AUTH, '/apple/something-else', { method: 'POST', body: {} });
  assert.equal(other.status, 404, 'the auth host answered a path that is not Apple\'s as Apple\'s');
});

test('a notification that does not verify signs nobody out, and nobody can tell a fleet to from outside', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atYumi, atKoji, opens } = await twoFleets(signIn);
  const forged = (await note('consent-revoked', YUMI_APPLE)).replace(/\.[^.]+$/, '.AAAA');
  for (const payload of [forged, 'not-a-jwt', '']) {
    const r = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload } });
    assert.equal(r.status, 401, payload);
  }
  // HOUSEKEEPING, signed, is not a withdrawal.
  assert.equal((await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('email-disabled', YUMI_APPLE) } })).status, 200);
  // THE INTERNAL PATH, with the header the front door writes, from outside
  // and past the credential gate: the front door deletes the header, and the
  // fleet does nothing.
  const sneak = await d.call(d.YUMI, '/internal/apple-withdrawal', { method: 'POST', token: atYumi.token, headers: { [APPLE_WITHDRAWAL_HEADER]: JSON.stringify({ ...YUMI_APPLE, email: 'yumi@b.test', type: 'consent-revoked' }) } });
  assert.notEqual(sneak.status, 200);
  assert.ok(await opens(d.YUMI, atYumi.token) && await opens(KOJI, atKoji.token), 'somebody was signed out');
});

test('a deleted fleet is skipped, a fleet that does not take it is asked again and then named with a 502, and each fleet\'s own address still answers', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atYumi, opens } = await twoFleets(signIn);
  await d.directory.create('gone', 'yumi@b.test');
  const gone = /** @type {any} */ (await d.directory.get('gone'));
  await d.directory.setStatus('gone', 'deleted');
  assert.equal((/** @type {any} */ (await d.directory.get('gone')))?.status, 'deleted');
  // The deleted fleet's object would fail if it were asked: it is not asked.
  const asked = [];
  const fleets = d.env.FLEET;
  d.env.FLEET = { idFromName: fleets.idFromName, get: (/** @type {string} */ n) => (asked.push(n), fleets.get(n)) };
  const r = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!asked.includes(gone.doName), 'a deleted fleet was asked');
  assert.equal(await opens(KOJI, (await d.signIn(KOJI, 'yumi@b.test')).token), true, 'a fresh sign-in after the withdrawal works');
  void atYumi;

  // A FLEET THAT FAILS ONCE, evicted mid-request, is asked again and takes it.
  let tries = 0;
  d.env.FLEET = { idFromName: fleets.idFromName, get: (/** @type {string} */ n) => (n === d.yumi.doName ? { fetch: async (/** @type {any} */ r) => { tries += 1; if (tries === 1) throw new Error('evicted'); return fleets.get(n).fetch(r); } } : fleets.get(n)) };
  const once = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.deepEqual([once.status, tries], [200, 2], JSON.stringify(once.body));
  // ONE THAT FAILS EVERY TIME is given up on after three tries: 502.
  tries = 0;
  d.env.FLEET = { idFromName: fleets.idFromName, get: (/** @type {string} */ n) => (n === d.yumi.doName ? { fetch: async () => { tries += 1; throw new Error('evicted'); } } : fleets.get(n)) };
  const failed = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.deepEqual([failed.status, tries], [502, 3]);
  d.env.FLEET = fleets;

  // A FLEET'S OWN ADDRESS, and the legacy one, until Apple's setting moves.
  const fresh = await signIn(d, d.YUMI, 'yumi@b.test', YUMI_APPLE.sub);
  const own = await d.call(d.YUMI, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.equal(own.status, 200);
  assert.equal(await opens(d.YUMI, fresh.token), false);
  assert.equal((await d.call(LEGACY, '/apple/notifications', { method: 'POST', body: { payload: 'not-a-jwt' } })).status, 401);
});

test('single mode is as it was: one fleet, its own address, and no auth host', async (t) => {
  const { note, signIn } = await apple(t);
  const d = await deploymentOf(issuer, { FLEETWRIGHT_TENANT_DOMAIN: undefined, FLEETWRIGHT_LEGACY_HOST: undefined, FLEETWRIGHT_LEGACY_TENANT: undefined, FLEETWRIGHT_LEGACY_OBJECT: undefined });
  const host = 'fleet.single.test';
  const eli = await signIn(d, host, 'eli@a.test', '000999.eli');
  assert.equal(eli.status, 200, JSON.stringify(eli.body));
  // No auth host in single mode: a request naming one is the fleet's own, which knows no such path.
  const r = await d.call(host, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', { sub: '000999.eli' }) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await d.call(host, '/api/hosts', { token: eli.token })).status, 401);
});

test('a withdrawal names the person by Apple id alone: found by the id their sign-in kept, and one signed in before ids were kept is not reached', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atYumi, atKoji, opens } = await twoFleets(signIn);
  // MO SIGNED IN BEFORE IDS WERE KEPT: a credential with no Apple id.
  await d.call(d.YUMI, '/api/settings/allow', { method: 'PUT', token: atYumi.token, body: { allow: ['@b.test'] } });
  const mo = await d.signIn(d.YUMI, 'mo@b.test');
  assert.equal(mo.status, 200, JSON.stringify(mo.body));
  // YUMI WITHDRAWS, in Apple's shape, no email: signed out of both fleets,
  // every credential of hers, by the id her Apple sign-ins kept.
  const r = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await opens(d.YUMI, atYumi.token), false, 'a withdrawal with no email signed nobody out of yumi');
  assert.equal(await opens(KOJI, atKoji.token), false, 'a withdrawal with no email signed nobody out of koji');
  // AN ID NOBODY'S SIGN-IN KEPT: answered 200, Apple is told nothing is
  // wrong, and nobody is signed out; Mo, from before, is not reached.
  const stranger = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', { sub: '000777.mo' }) } });
  assert.equal(stranger.status, 200);
  assert.equal(await opens(d.YUMI, mo.token), true);
  // THE FLEET'S OWN ADDRESS finds her the same way.
  const fresh = await signIn(d, KOJI, 'yumi@b.test', YUMI_APPLE.sub);
  assert.equal((await d.call(KOJI, '/apple/notifications', { method: 'POST', body: { payload: await note('account-deleted', YUMI_APPLE) } })).status, 200);
  assert.equal(await opens(KOJI, fresh.token), false, 'a fleet\'s own address did not find her by her Apple id');
});

test('the fan-out needs no Worker: given fleets and a way to tell one, it verifies once and says what to answer Apple', async (t) => {
  const { note } = await apple(t);
  /** @type {Array<[string, any]>} */
  const told = [];
  const o = {
    audiences: [AUDIENCE],
    fleets: async () => ['yumi', 'koji'],
    tell: async (/** @type {string} */ f, /** @type {any} */ w) => (told.push([f, w]), f !== 'down'),
  };
  assert.deepEqual(await fanOutAppleNotification(await note('consent-revoked', YUMI_APPLE), o), { status: 200, failed: [] });
  const w = { sub: YUMI_APPLE.sub, email: null, type: 'consent-revoked' };
  assert.deepEqual(told, [['yumi', w], ['koji', w]]);
  assert.equal((await fanOutAppleNotification('forged.jwt.here', o)).status, 401);
  assert.equal(told.length, 2, 'a fleet was told on a notification that did not verify');
  const down = await fanOutAppleNotification(await note('account-delete', YUMI_APPLE), { ...o, fleets: async () => ['yumi', 'down'] });
  assert.equal(down.status, 502);
  assert.match(down.failed.join(), /down/);
});

test('the same notification twice acts once, an old one is refused, account-deleted is a withdrawal, and what does not verify spends the no-fleet bucket', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atYumi, atKoji, opens } = await twoFleets(signIn);
  /** @type {string[]} */
  const asked = [];
  const fleets = d.env.FLEET;
  d.env.FLEET = { idFromName: fleets.idFromName, get: (/** @type {string} */ n) => ({ fetch: async (/** @type {Request} */ r) => (asked.push(new URL(r.url).pathname), fleets.get(n).fetch(r)) }) };
  // APPLE'S OWN SPELLING, account-deleted (developer forums, thread 808898).
  const once = await note('account-deleted', YUMI_APPLE, { jti: 'same-jti' });
  assert.equal((await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: once } })).status, 200);
  const told = asked.filter((p) => p === '/internal/apple-withdrawal').length;
  assert.ok(told >= 2, `told ${told} fleets`);
  assert.equal(await opens(d.YUMI, atYumi.token) || await opens(KOJI, atKoji.token), false);
  // THE SAME ONE AGAIN, by its jti: answered, and no fleet is told.
  const again = await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: once } });
  assert.equal(again.status, 200);
  assert.equal(asked.filter((p) => p === '/internal/apple-withdrawal').length, told, 'a notification sent again was acted on again');
  // OLDER THAN A DAY: refused, since its jti could have been forgotten.
  const old = await note('consent-revoked', YUMI_APPLE, { iat: Math.floor(Date.now() / 1000) - 25 * 3600 });
  assert.equal((await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: old } })).status, 401);
  // WHAT DID NOT VERIFY spends the no-fleet bucket, and then is refused 429.
  let left = 2;
  d.env.SIGNIN_RATE_LIMIT = { limit: async () => ({ success: (left -= 1) >= 0 }) };
  const said = [];
  for (let i = 0; i < 4; i += 1) said.push((await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: 'not-a-jwt' } })).status);
  assert.deepEqual(said, [401, 401, 429, 429]);
  // A real one is not held to it.
  assert.equal((await d.call(AUTH, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } })).status, 200);
  d.env.FLEET = fleets;
});

test('a FLEETWRIGHT_AUTH_HOST naming a fleet does not make that fleet\'s own /apple/notifications the fan-out', async (t) => {
  const { note, signIn } = await apple(t);
  const { d, KOJI, atKoji, opens } = await twoFleets(signIn);
  // MISTYPED as a fleet's own address: main refuses it as the auth host
  // (tenants.js authHostOf), and the fleet's own path stays the fleet's own.
  d.env.FLEETWRIGHT_AUTH_HOST = d.YUMI;
  const own = await d.call(d.YUMI, '/apple/notifications', { method: 'POST', body: { payload: await note('consent-revoked', YUMI_APPLE) } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(await opens(KOJI, atKoji.token), true, 'a fleet\'s own notification address signed the person out of another fleet');
});
