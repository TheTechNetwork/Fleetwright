// A move to a fleet's new address, as a box checks it (protocol 28,
// src/fleet/protocol/relocate.js): the minter's signature first, then the
// fleet, the window, where the box is now and where it is asked to go.
//
// THE VECTOR, test/fixtures/parity/relocate-move.json, is one move signed once
// with a minter key written beside it. Both phones check the same file
// (MoveVerifyTests.swift, MoveVerifyTest.kt), so this holds it to the code a
// box runs: the bytes are moveInput's, it verifies under its key and not
// another, and any one field changed breaks it. The checks after the
// signature need moves the fixture does not carry, so those are signed here
// with a key made for the test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { checkMove, moveInput, moveShape, relocateTargets, MOVE_WINDOW_MAX_MS } from '../src/fleet/protocol/relocate.js';
import { buildIntent, RELOCATE_PROTOCOL, PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { intentSigningInput } from '../src/fleet/protocol/intent-signature.js';
import { toolsFor } from '../src/mcp/tools.js';

const VECTOR = JSON.parse(readFileSync(new URL('./fixtures/parity/relocate-move.json', import.meta.url), 'utf8'));

/** What a box at the vector's old address, in its fleet, would pass. */
const atVector = (/** @type {Record<string, any>} */ over = {}) => ({
  move: VECTOR.move,
  signature: VECTOR.signature,
  pinnedKey: VECTOR.minterKey,
  fleetId: VECTOR.move.fleet,
  current: VECTOR.move.from,
  now: VECTOR.now,
  ...over,
});

test('the vector is what the minter signs, and a box at its old address in its fleet takes it', async () => {
  assert.equal(moveInput(VECTOR.move), VECTOR.signingInput);
  // Written out, so a phone can compare a string before it compares a signature.
  assert.equal(
    VECTOR.signingInput,
    `agent-fleet/v1/relocate\n{"fleet":"${VECTOR.move.fleet}","from":"${VECTOR.move.from}","notAfter":${VECTOR.move.notAfter},"notBefore":${VECTOR.move.notBefore},"to":"${VECTOR.move.to}","v":1}`,
  );
  assert.deepEqual(await checkMove(atVector()), { ok: true, move: VECTOR.move });
});

test('one changed field, or another minter’s key, and the move is not signed', async () => {
  for (const c of VECTOR.changed) {
    const r = await checkMove(atVector({ move: { ...VECTOR.move, [c.field]: c.value } }));
    assert.equal(r.ok, false, c.why);
    assert.equal(/** @type {any} */ (r).code, 'relocate_unsigned', c.why);
  }
  const other = await checkMove(atVector({ pinnedKey: VECTOR.otherKey }));
  assert.deepEqual(other, { ok: false, code: 'relocate_unsigned', text: "This move is not signed by the fleet's minter, so this machine stays where it is." });
  // A box that pinned no minter key believes no move.
  assert.equal(/** @type {any} */ (await checkMove(atVector({ pinnedKey: null }))).code, 'relocate_unsigned');
});

test('each check after the signature refuses in its own words', async () => {
  const minter = await generateKeyPair();
  const signed = async (/** @type {Record<string, any>} */ over = {}) => {
    const move = { ...VECTOR.move, ...over };
    return { move, signature: await sign(minter.privateJwk, moveInput(move)), pinnedKey: minter.publicJwk };
  };
  const base = { fleetId: VECTOR.move.fleet, current: VECTOR.move.from, now: VECTOR.now };

  // Signed for fleet a, at a box in fleet b; and at a box that knows no fleet.
  const forA = await signed();
  assert.deepEqual(await checkMove({ ...forA, ...base, fleetId: 'b7n2c9d4f1g6h3j8k5mq' }), {
    ok: false, code: 'relocate_fleet', text: 'This move is for another fleet than the one this machine is in.',
  });
  // Not "another fleet": the box does not know its own (C-5).
  assert.deepEqual(await checkMove({ ...forA, ...base, fleetId: null }), {
    ok: false,
    code: 'relocate_fleet_unknown',
    text: 'This machine has not been told which fleet it is in, so it takes no move for any fleet and stays where it is.',
  });

  // Before its window and after it.
  const early = await checkMove({ ...forA, ...base, now: VECTOR.move.notBefore - 1 });
  assert.deepEqual(early, {
    ok: false, code: 'relocate_window', text: 'This move was signed for 2027-01-04 00:00 UTC to 2027-02-03 00:00 UTC, and it is not that now.',
  });
  assert.equal(/** @type {any} */ (await checkMove({ ...forA, ...base, now: VECTOR.move.notAfter + 1 })).code, 'relocate_window');

  // From an address the box is not at. A trailing slash on the box's own is the same address.
  assert.deepEqual(await checkMove({ ...forA, ...base, current: 'https://elsewhere.example' }), {
    ok: false, code: 'relocate_from', text: 'This move is from https://fleet.thetech.network, and this machine is at https://elsewhere.example.',
  });
  assert.equal((await checkMove({ ...forA, ...base, current: 'https://fleet.thetech.network/' })).ok, true);

  // To an address that is not one label under fltwrt.com, unless the box lists it.
  const away = await signed({ to: 'https://fleet.example.org' });
  assert.deepEqual(await checkMove({ ...away, ...base }), {
    ok: false, code: 'relocate_to', text: 'https://fleet.example.org is not an address this machine moves to. FLEETWRIGHT_RELOCATE_TO lists any others.',
  });
  assert.equal((await checkMove({ ...away, ...base, allowTo: relocateTargets('https://fleet.example.org/') })).ok, true);
  const deeper = await signed({ to: 'https://a.b.fltwrt.com' });
  assert.equal(/** @type {any} */ (await checkMove({ ...deeper, ...base })).code, 'relocate_to');
  // `none` refuses every move, one under fltwrt.com included.
  assert.equal(/** @type {any} */ (await checkMove({ ...forA, ...base, allowTo: relocateTargets('none') })).code, 'relocate_to');
});

test('a move is read from the wire in its one shape, and nothing unsigned rides along', () => {
  const wire = JSON.stringify({ move: { ...VECTOR.move, extra: 'x' }, signature: VECTOR.signature, also: 1 });
  assert.deepEqual(moveShape(wire), { move: VECTOR.move, signature: VECTOR.signature });
  assert.equal(moveShape('not json'), null);
  assert.equal(moveShape(JSON.stringify({ move: { ...VECTOR.move, v: 2 }, signature: VECTOR.signature })), null);
  assert.equal(moveShape(JSON.stringify({ move: { ...VECTOR.move, from: 'http://fleet.thetech.network' }, signature: VECTOR.signature })), null);
  // A window longer than thirty days is not one the minter signs.
  const long = { ...VECTOR.move, notAfter: VECTOR.move.notBefore + MOVE_WINDOW_MAX_MS + 1 };
  assert.equal(moveShape({ move: long, signature: VECTOR.signature }), null);
});

test('a box under 28 is never built a relocate, and the move stays out of what a phone signs', () => {
  assert.equal(RELOCATE_PROTOCOL, 28);
  assert.ok(PROTOCOL_VERSION >= RELOCATE_PROTOCOL);
  const move = JSON.stringify({ move: VECTOR.move, signature: VECTOR.signature });
  const at = { id: 'relocate-1', verb: 'relocate', params: { move }, actor: 'eli@example.com', issuedAt: VECTOR.now };
  assert.throws(() => buildIntent({ ...at, speaks: 27 }), /speaks protocol 27 and relocate\.move needs 28/);
  assert.equal(buildIntent({ ...at, speaks: 28 }).params.move, move);
  // An admin's phone signs that it asked; the minter signs where to.
  assert.equal(intentSigningInput(at, 'pi'), intentSigningInput({ ...at, params: {} }, 'pi'));
});

test('no MCP tool moves a machine', () => {
  assert.equal(toolsFor({ allow: ['relocate'] }).some((t) => t.verb === 'relocate'), false);
});
