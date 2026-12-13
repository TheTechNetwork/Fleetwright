// Makes test/fixtures/parity/relocate-move.json, and prints it.
//
// NOT RUN BY ANY TEST. An ECDSA signature takes a fresh number each time, and
// every run makes a new minter key, so no two runs print the same thing; the
// fixture is what was printed once. What a test can hold, and
// test/relocate.test.js does, is that the move verifies under the key written
// beside it with the box's own code (src/fleet/protocol/relocate.js), that its
// bytes are the ones that code builds, and that any one changed field or the
// other key refuses it. Kept so anybody can see how it was made:
//
//   node test/helpers/make-relocate-vectors.mjs > test/fixtures/parity/relocate-move.json
//
// AS THE MINTER MAKES ONE (worker/src/minter.js, `/relocate`): the move is
// signed over moveInput(move) with the minter's signing key, whose public
// half is what `/.well-known/fleetwright-minter` serves as `signing`.

import { generateKeyPair, sign } from '../../src/fleet/crypto.js';
import { moveInput } from '../../src/fleet/protocol/relocate.js';

const minter = await generateKeyPair();
const other = await generateKeyPair();
const pub = (/** @type {any} */ k) => ({ kty: k.kty, crv: k.crv, x: k.x, y: k.y });

const move = {
  v: 1,
  fleet: 'k3v9q2m7x4t8w1p6r5zc',
  from: 'https://fleet.thetech.network',
  to: 'https://bbb.fltwrt.com',
  notBefore: Date.parse('2027-01-04T00:00:00Z'),
  notAfter: Date.parse('2027-02-03T00:00:00Z'),
};

const out = {
  why:
    'One move as the minter signs it (worker/src/minter.js `/relocate`, src/fleet/protocol/relocate.js): the fleet `bbb` leaving https://fleet.thetech.network for https://bbb.fltwrt.com, signed with the minter’s signing key, whose public half is `minterKey` (what /.well-known/fleetwright-minter serves as `signing`). A box checks it against the key it pinned, and a phone against the key its current address serves, which must equal the key `to` serves; `otherKey` is a different minter’s, under which it must not verify. `now` is a moment inside the window. Every entry in `changed` is the move with one field changed, and none of them verifies. test/relocate.test.js holds this file to the box’s own code; MoveVerifyTests.swift and MoveVerifyTest.kt hold the phones to it. An ECDSA signature is different each time it is made, so it cannot be made again here; test/helpers/make-relocate-vectors.mjs is how it was made.',
  context: 'relocate',
  minterKey: pub(minter.publicJwk),
  otherKey: pub(other.publicJwk),
  move,
  signingInput: moveInput(/** @type {any} */ (move)),
  signature: await sign(minter.privateJwk, moveInput(/** @type {any} */ (move))),
  now: Date.parse('2027-01-10T12:00:00Z'),
  changed: [
    { why: 'another address', field: 'to', value: 'https://evil.fltwrt.com' },
    { why: 'another fleet', field: 'fleet', value: 'b7n2c9d4f1g6h3j8k5mq' },
    { why: 'another old address', field: 'from', value: 'https://other.thetech.network' },
    { why: 'a later end', field: 'notAfter', value: Date.parse('2027-02-04T00:00:00Z') },
  ],
};
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
