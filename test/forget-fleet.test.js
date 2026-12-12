// The minter's word that a fleet was deleted, as a box checks it before it
// takes `forgetfleet` (src/fleet/protocol/forget-fleet.js, protocol 29).
//
//   node --test test/forget-fleet.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { checkFarewell, farewellShape, forgetInput, FAREWELL_SKEW_MS } from '../src/fleet/protocol/forget-fleet.js';

const FLEET = 'k3v9q2m7x4t8w1p6r5zc';
const NOW = Date.UTC(2027, 0, 14, 19);

async function signed(forget = { v: /** @type {1} */ (1), fleet: FLEET, at: NOW }) {
  const minter = await generateKeyPair();
  return { minter, raw: { forget, signature: await sign(minter.privateJwk, forgetInput(forget)) } };
}

test('a box takes the farewell its pinned minter signed for its own fleet, as an object or as JSON', async () => {
  const { minter, raw } = await signed();
  assert.equal(await checkFarewell({ raw, pinnedKey: minter.publicJwk, fleetId: FLEET, now: NOW }), true);
  assert.equal(await checkFarewell({ raw: JSON.stringify(raw), pinnedKey: minter.publicJwk, fleetId: FLEET, now: NOW }), true);
  // It stays true: a deleted fleet's id is never anybody's again.
  assert.equal(await checkFarewell({ raw, pinnedKey: minter.publicJwk, fleetId: FLEET, now: NOW + 365 * 86_400_000 }), true);
});

test('another minter, another fleet, a changed statement, a future one, or none at all is not a farewell', async () => {
  const { minter, raw } = await signed();
  const other = await generateKeyPair();
  assert.equal(await checkFarewell({ raw, pinnedKey: other.publicJwk, fleetId: FLEET, now: NOW }), false, 'another minter');
  assert.equal(await checkFarewell({ raw, pinnedKey: minter.publicJwk, fleetId: 'b7n2c9d4f1g6h3j8k5mq', now: NOW }), false, 'another fleet');
  assert.equal(await checkFarewell({ raw, pinnedKey: minter.publicJwk, fleetId: null, now: NOW }), false, 'a box in no fleet');
  assert.equal(await checkFarewell({ raw, pinnedKey: null, fleetId: FLEET, now: NOW }), false, 'no key pinned');
  const changed = { ...raw, forget: { ...raw.forget, at: NOW + 1 } };
  assert.equal(await checkFarewell({ raw: changed, pinnedKey: minter.publicJwk, fleetId: FLEET, now: NOW }), false, 'changed after signing');
  const later = await signed({ v: 1, fleet: FLEET, at: NOW + FAREWELL_SKEW_MS + 60_000 });
  assert.equal(await checkFarewell({ raw: later.raw, pinnedKey: later.minter.publicJwk, fleetId: FLEET, now: NOW }), false, 'made in the future');
  assert.equal(farewellShape('not json'), null);
  assert.equal(farewellShape({ forget: { v: 2, fleet: FLEET, at: NOW }, signature: raw.signature }), null);
});
