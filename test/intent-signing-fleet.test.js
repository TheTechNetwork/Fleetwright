// The fleet in every signature (protocol 27, CONTRACT-T §15.10).
//
//   node --test test/intent-signing-fleet.test.js
//
// One coordinator may hold several fleets, and two of them may each have a
// box called `pi`. A device that knows its fleet signs its id beside the box's
// name (v2), and a checker tries its own fleet first and none second (v1).
// test/fixtures/parity/intent-signing-fleet.json holds both sets of bytes for
// the same intents and delegations: the host and both phones build against it,
// and this file holds it to what the box's own function makes. Its v1 strings
// were captured from the code before the fleet existed, so a v1 byte that
// moves fails here before it fails at every box.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import {
  checkDelegation, checkIntentSignature, delegationSigningInput, grantShape, intentSigningInput, keyId,
} from '../src/fleet/protocol/intent-signature.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/parity/intent-signing-fleet.json', import.meta.url), 'utf8'));
const { a: FLEET_A, b: FLEET_B } = fixture.fleets;
const NINA = 'nina@example.test';

test('the fixture’s v1 bytes are what a fleet-less signer makes, and its v2 bytes what one that knows the fleet makes', () => {
  assert.ok(fixture.cases.length >= 4 && fixture.delegations.length >= 2, 'the fixture lost its cases');
  for (const c of fixture.cases) {
    assert.equal(intentSigningInput(c.intent, c.host), c.v1, c.why);
    assert.equal(intentSigningInput(c.intent, c.host, null), c.v1, `no fleet is v1: ${c.why}`);
    assert.equal(intentSigningInput(c.intent, c.host, c.fleet), c.v2, c.why);
  }
  for (const d of fixture.delegations) {
    assert.equal(delegationSigningInput(d.grant), d.v1, d.why);
    assert.equal(delegationSigningInput({ ...d.grant, fleet: d.fleet }), d.v2, d.why);
    // The grant a phone sends with the fleet is one a box takes in shape, fleet and all.
    assert.equal(grantShape({ ...d.grant, fleet: d.fleet })?.fleet, d.fleet, d.why);
  }
  // The isolation pair: one intent, one box name, two fleets, two byte strings.
  const [inA, inB] = fixture.cases;
  assert.deepEqual([inA.intent, inA.host, inA.fleet], [inB.intent, inB.host, FLEET_A]);
  assert.equal(inB.fleet, FLEET_B);
  assert.notEqual(inA.v2, inB.v2);
});

async function phone() {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) };
  const kid = await keyId(key);
  return { privateJwk, kid, directory: new Map([[NINA, [{ kid, key, label: 'Nina’s iPhone' }]]]) };
}

test('isolation 12, the protocol half: a signature for box pi in fleet a does not hold at box pi in fleet b', async () => {
  const nina = await phone();
  const intent = { actor: NINA, id: 'intent-0012', issuedAt: 1_800_000_000_000, verb: 'stop', params: { name: 'build' } };
  const sig = await sign(nina.privateJwk, intentSigningInput(intent, 'pi', FLEET_A));
  const at = (/** @type {string|null} */ fleet, host = 'pi') => checkIntentSignature({ intent, sig, kid: nina.kid, host, directory: nina.directory, fleet });

  assert.deepEqual(await at(FLEET_A), { verdict: 'signed', label: 'Nina’s iPhone', held: 'v2' });
  assert.equal((await at(FLEET_B)).verdict, 'bad-signature', 'a signature for fleet a held in fleet b');
  // A checker that knows no fleet cannot say it was made for it.
  assert.equal((await at(null)).verdict, 'bad-signature');
  assert.equal((await at(FLEET_A, 'pi-2')).verdict, 'bad-signature');

  // A signature made before 27 holds anywhere its box's name does, as it always did, and says so.
  const v1 = await sign(nina.privateJwk, intentSigningInput(intent, 'pi'));
  for (const fleet of [FLEET_A, FLEET_B, null]) {
    assert.deepEqual(await checkIntentSignature({ intent, sig: v1, kid: nina.kid, host: 'pi', directory: nina.directory, fleet }), { verdict: 'signed', label: 'Nina’s iPhone', held: 'v1' });
  }
});

test('and a delegation made in fleet a covers nothing in fleet b, whatever fleet the grant says it is for', async () => {
  const nina = await phone();
  const now = 1_800_000_000_000;
  const grant = { v: 1, id: 'deleg-isolation-0012', actor: NINA, verbs: ['stop'], hosts: ['pi'], match: {}, issuedAt: now, expires: now + 3_600_000 };
  const intent = { actor: NINA, verb: 'stop', params: { name: 'build' } };
  const made = { ...grant, fleet: FLEET_A };
  const sig = await sign(nina.privateJwk, delegationSigningInput(made));
  const at = (/** @type {any} */ g, /** @type {string|null} */ fleet) => checkDelegation({ intent, delegation: { grant: g, sig, kid: nina.kid }, host: 'pi', directory: nina.directory, now, fleet });

  assert.deepEqual(await at(made, FLEET_A), { verdict: 'delegated', label: 'Nina’s iPhone', id: grant.id, held: 'v2' });
  assert.equal((await at(made, FLEET_B)).verdict, 'bad-signature', 'a grant made in fleet a held in fleet b');
  // Relabelled on the way to say fleet b, or with its fleet taken off, it is still the bytes fleet a signed.
  assert.equal((await at({ ...grant, fleet: FLEET_B }, FLEET_B)).verdict, 'bad-signature');
  assert.equal((await at(grant, FLEET_B)).verdict, 'bad-signature');
  assert.equal((await at(made, null)).verdict, 'bad-signature');

  // A grant made before 27 holds as it did.
  const old = await sign(nina.privateJwk, delegationSigningInput(grant));
  assert.equal((await checkDelegation({ intent, delegation: { grant, sig: old, kid: nina.kid }, host: 'pi', directory: nina.directory, now, fleet: FLEET_B })).held, 'v1');
});

test('a grant whose fleet is not a fleet’s id is refused whole, not read as one made without', () => {
  const now = 1_800_000_000_000;
  const grant = { v: 1, id: 'deleg-shape-00000001', actor: NINA, verbs: ['stop'], hosts: ['pi'], match: {}, issuedAt: now, expires: now + 60_000 };
  for (const fleet of ['bbb', FLEET_A.toUpperCase(), `${FLEET_A}x`, FLEET_A.slice(1), 'k3v9q2m7x4t8w1p6r5z-', '', 42, null]) {
    assert.equal(grantShape({ ...grant, fleet }), null, JSON.stringify(fleet));
  }
  assert.equal(grantShape(grant)?.fleet, undefined);
});
