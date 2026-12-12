// An admin's grant of operator access, as the coordinator keeps it (protocol
// 29, src/fleet/protocol/operator-grant.js), and `forgetfleet`, the verb a
// deleted fleet's object sends its boxes.
//
// THE VECTOR, test/fixtures/parity/operator-grant.json, is one grant signed
// once with a device key written beside it. Both phones build the same bytes
// (OperatorGrantTests.swift, OperatorGrantTest.kt), so this holds it to the
// code the coordinator runs: the bytes are grantInput's, it verifies under
// its key and not another, and any one field changed breaks it. The checks
// that are not about the signature need grants the fixture does not carry, so
// those are signed here with a key made for the test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { checkGrant, grantInput, grantShape, GRANT_DURATIONS_MS } from '../src/fleet/protocol/operator-grant.js';
import { buildIntent, FORGET_FLEET_PROTOCOL, PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { keyId, COORDINATOR_UNSIGNED_VERBS } from '../src/fleet/protocol/intent-signature.js';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { toolsFor } from '../src/mcp/tools.js';

const VECTOR = JSON.parse(readFileSync(new URL('./fixtures/parity/operator-grant.json', import.meta.url), 'utf8'));
const TEXT = 'That grant is not one this fleet can keep.';

/** What the coordinator of the vector's fleet would pass for the admin who made it. */
const atVector = (/** @type {Record<string, any>} */ over = {}) => ({
  grant: VECTOR.grant,
  sig: VECTOR.signature,
  kid: VECTOR.kid,
  key: VECTOR.deviceKey,
  fleetId: VECTOR.grant.fleet,
  by: VECTOR.grant.by,
  now: VECTOR.now,
  ...over,
});

test('the vector is what a phone signs, and its own fleet keeps it from the admin who made it', async () => {
  assert.equal(grantInput(VECTOR.grant), VECTOR.signingInput);
  // Written out, so a phone can compare a string before it compares a signature.
  const g = VECTOR.grant;
  assert.equal(
    VECTOR.signingInput,
    `agent-fleet/v1/operator-grant\n{"by":"${g.by}","fleet":"${g.fleet}","from":${g.from},"level":"${g.level}","nonce":"${g.nonce}","until":${g.until},"v":1}`,
  );
  assert.equal(await keyId(VECTOR.deviceKey), VECTOR.kid);
  assert.deepEqual(await checkGrant(atVector()), { ok: true, grant: VECTOR.grant });
});

test('one changed field, another device’s key, or a key that is not the one named, and the grant is not kept', async () => {
  for (const c of VECTOR.changed) {
    // Each change is also checked against what it would otherwise fail on
    // first, so the refusal is the signature's and not the fleet's or the
    // address's.
    const grant = { ...VECTOR.grant, [c.field]: c.value };
    const r = await checkGrant(atVector({ grant, fleetId: grant.fleet, by: grant.by }));
    assert.deepEqual(r, { ok: false, code: 'bad_grant', text: TEXT, why: 'signature' }, c.why);
  }
  const otherKid = await keyId(VECTOR.otherKey);
  assert.equal(/** @type {any} */ (await checkGrant(atVector({ key: VECTOR.otherKey, kid: otherKid }))).why, 'signature');
  // The key sent is not the key its id names.
  assert.equal(/** @type {any} */ (await checkGrant(atVector({ key: VECTOR.otherKey }))).why, 'key');
});

test('a grant for another fleet, from somebody else, out of time or for a length nobody offers is refused in one sentence', async () => {
  const device = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: device.publicJwk.x, y: device.publicJwk.y };
  const kid = await keyId(key);
  const now = Date.parse('2027-03-01T09:00:00Z');
  const signed = async (/** @type {Record<string, any>} */ over = {}) => {
    const grant = { v: 1, fleet: 'a1b2c3d4e5f6g7h8i9j0', level: 'fix', from: now, until: now + 86_400_000, by: 'ada@example.com', nonce: 'n0nce-for-a-test-01', ...over };
    return { grant, sig: await sign(device.privateJwk, grantInput(/** @type {any} */ (grant))), kid, key };
  };
  const base = { fleetId: 'a1b2c3d4e5f6g7h8i9j0', by: 'ada@example.com', now };
  assert.equal((await checkGrant({ ...(await signed()), ...base })).ok, true);
  // The admin's address in another case is the same admin.
  assert.equal((await checkGrant({ ...(await signed()), ...base, by: 'Ada@Example.com' })).ok, true);

  /** @type {Array<[string, Record<string, any>, Record<string, any>]>} */
  const refused = [
    ['fleet', {}, { fleetId: 'b7n2c9d4f1g6h3j8k5mq' }],
    ['fleet', {}, { fleetId: null }],
    ['by', {}, { by: 'bea@example.com' }],
    ['from', { from: now - 6 * 60_000, until: now - 6 * 60_000 + 3_600_000 }, {}],
    ['from', { from: now + 6 * 60_000, until: now + 6 * 60_000 + 3_600_000 }, {}],
    ['shape', { until: now + 2 * 3_600_000 }, {}],
    ['shape', { level: 'all' }, {}],
    ['shape', { by: 'Ada@example.com' }, {}],
    ['shape', { nonce: 'short' }, {}],
  ];
  for (const [why, grantOver, checkOver] of refused) {
    const r = await checkGrant({ ...(await signed(grantOver)), ...base, ...checkOver });
    assert.deepEqual(r, { ok: false, code: 'bad_grant', text: TEXT, why }, `${why}: ${JSON.stringify({ grantOver, checkOver })}`);
  }
  // Five minutes either way of the coordinator's clock is still now.
  assert.equal((await checkGrant({ ...(await signed({ from: now - 5 * 60_000, until: now - 5 * 60_000 + 3_600_000 })), ...base })).ok, true);
  // An hour, a day, a week, and nothing else.
  assert.deepEqual([...GRANT_DURATIONS_MS], [3_600_000, 86_400_000, 604_800_000]);
  // A signature that is not one, and a key that is not a P-256 key.
  assert.equal(/** @type {any} */ (await checkGrant({ ...(await signed()), ...base, sig: 'x' })).why, 'signature');
  assert.equal(/** @type {any} */ (await checkGrant({ ...(await signed()), ...base, key: { ...key, crv: 'P-384' } })).why, 'key');
});

test('a grant is read in its one shape, and nothing unsigned rides along', () => {
  assert.deepEqual(grantShape({ ...VECTOR.grant, extra: 'x' }), VECTOR.grant);
  assert.equal(grantShape({ ...VECTOR.grant, v: 2 }), null);
  assert.equal(grantShape([VECTOR.grant]), null);
  assert.equal(grantShape(null), null);
});

test('forgetfleet is the coordinator’s alone: refused from a caller, offered by no tool, taken unsigned, and never built for a box under 29', async () => {
  assert.equal(FORGET_FLEET_PROTOCOL, 29);
  assert.ok(PROTOCOL_VERSION >= FORGET_FLEET_PROTOCOL);
  const core = new CoordinatorCore({ logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const r = await core.dispatch({ verb: 'forgetfleet', params: { fleet: VECTOR.grant.fleet }, actor: 'eli@example.com', requester: { email: 'eli@example.com', admin: true } });
  assert.deepEqual(r, { ok: false, error: { code: 'coordinator_only' }, text: 'forgetfleet is sent by the coordinator when this fleet is deleted. It cannot be called.' });
  assert.equal(toolsFor({ allow: ['forgetfleet'] }).some((t) => t.verb === 'forgetfleet'), false);
  assert.ok(COORDINATOR_UNSIGNED_VERBS.includes('forgetfleet'));
  const at = { id: 'forgetfleet-1', verb: 'forgetfleet', params: { fleet: VECTOR.grant.fleet }, issuedAt: VECTOR.now };
  assert.throws(() => buildIntent({ ...at, speaks: 28 }), /speaks protocol 28 and forgetfleet\.fleet needs 29/);
  assert.equal(buildIntent({ ...at, speaks: 29 }).params.fleet, VECTOR.grant.fleet);
  assert.throws(() => buildIntent({ ...at, params: { fleet: 'not-an-id' }, speaks: 29 }));
});
