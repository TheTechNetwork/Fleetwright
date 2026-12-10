// The first admin is the person named for the fleet, and only them.
//
// It was whoever signed in first (decided against 2026-12-10): on a fleet
// whose allowlist is a domain, any colleague who opened the app before the
// owner did was the admin, and the admin token was the other way to be one.
// FLEETWRIGHT_FIRST_ADMIN now names an address. Its verified sign-in is made
// admin; anybody else's is a member, first or not. On a fleet that has had an
// admin the same setting recovers one, once, and says so in the activity.
//
// Driven through the real sign-in route of the Durable Object, with ID tokens
// from a stub issuer on loopback, because the rule is three things meeting:
// who may sign in, who is made admin, and what the object keeps across an
// eviction. Each has a unit of its own; this is where they meet.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { Fleet } from '../worker/src/fleet-do.js';
import { startIssuer } from './helpers/stub-issuer.js';

const AUDIENCE = 'first-admin-test';
/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

/** The parts of DurableObjectState sign-in touches. */
function fakeState() {
  /** @type {Map<string, any>} */
  const storage = new Map();
  return {
    storage: {
      get: async (/** @type {string} */ k) => storage.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => { storage.set(k, JSON.parse(JSON.stringify(v))); },
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    getTags: undefined,
    setAlarm: () => {},
  };
}

/** A deployment's settings, sign-in pointed at the stub. @param {Record<string, string>} more */
const settings = (more) => ({ FLEETWRIGHT_AUTH_ISSUERS: issuer.url, FLEETWRIGHT_AUTH_AUDIENCES: AUDIENCE, ...more });

/** Sign `email` in through POST /api/session, as a phone does. @param {Fleet} f @param {string} email */
async function signIn(f, email) {
  const res = await f.fetch(new Request('https://fleet.example/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: await issuer.token(email, AUDIENCE) }),
  }));
  return { status: res.status, body: /** @type {any} */ (await res.json()) };
}

/** @param {Fleet} f @param {string} kind */
const recorded = (f, kind) => f.core.snapshot().events.filter((/** @type {any} */ e) => e.event === kind);

test('somebody allowed who signs in first is a member; the person named is the admin after them', async () => {
  const f = new Fleet(/** @type {any} */ (fakeState()), settings({ FLEETWRIGHT_FIRST_ADMIN: 'A@x.test', FLEETWRIGHT_AUTH_ALLOW: '@x.test' }));

  const early = await signIn(f, 'b@x.test');
  assert.equal(early.status, 200, JSON.stringify(early.body));
  assert.equal(early.body.client.admin, false, 'the first person in was made the admin without being named');

  // Named in any case, signed in in lower: an address is one person.
  const named = await signIn(f, 'a@x.test');
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.equal(named.body.client.admin, true, 'the named first admin came in a member because somebody beat them to it');
  assert.equal(recorded(f, 'client.admin').length, 1);
  assert.equal(recorded(f, 'client.admin')[0].actor, 'a@x.test');
});

test('the named address may sign in by being named, and nobody else is let in by it', async () => {
  // An empty allowlist admits nobody. Naming somebody the first admin and then
  // refusing them because the allowlist was left empty would make the setting
  // a trap on exactly the fresh deploy it exists for.
  const f = new Fleet(/** @type {any} */ (fakeState()), settings({ FLEETWRIGHT_FIRST_ADMIN: 'owner@x.test' }));
  const owner = await signIn(f, 'owner@x.test');
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(owner.body.client.admin, true);
  const stranger = await signIn(f, 'stranger@x.test');
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.error.code, 'not_allowed');
});

test('naming somebody on a fleet that has an admin recovers one, once, across an eviction', async () => {
  const state = fakeState();
  const founded = new Fleet(/** @type {any} */ (state), settings({ FLEETWRIGHT_FIRST_ADMIN: 'a@x.test', FLEETWRIGHT_AUTH_ALLOW: '@x.test' }));
  assert.equal((await signIn(founded, 'a@x.test')).body.client.admin, true);

  // Whoever deploys names c@x.test and deploys: the same storage, a new object.
  const recovering = new Fleet(/** @type {any} */ (state), settings({ FLEETWRIGHT_FIRST_ADMIN: 'c@x.test', FLEETWRIGHT_AUTH_ALLOW: '@x.test' }));
  // Somebody else signing in meanwhile is not the one named.
  assert.equal((await signIn(recovering, 'b@x.test')).body.client.admin, false);
  const c = await signIn(recovering, 'c@x.test');
  assert.equal(c.body.client.admin, true, 'the named address was not made an admin');
  const events = recorded(recovering, 'admin.recovered');
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'c@x.test');

  // Signed out, the object evicted, the setting still in place: signing in
  // again is the admin they now are, and nothing is recovered a second time.
  const credential = c.body.token;
  const out = await recovering.fetch(new Request(`https://fleet.example/api/clients/${c.body.client.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${credential}` },
  }));
  assert.equal(out.status, 200);
  const later = new Fleet(/** @type {any} */ (state), settings({ FLEETWRIGHT_FIRST_ADMIN: 'c@x.test', FLEETWRIGHT_AUTH_ALLOW: '@x.test' }));
  const again = await signIn(later, 'c@x.test');
  assert.equal(again.body.client.admin, true);
  assert.equal(recorded(later, 'admin.recovered').length, 1, 'the setting recovered an admin a second time');
  assert.equal(later.core.firstAdminUsed, 'c@x.test', 'the object did not keep that the setting was spent');
});
