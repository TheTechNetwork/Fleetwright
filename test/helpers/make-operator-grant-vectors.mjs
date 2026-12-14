// Makes test/fixtures/parity/operator-grant.json, and prints it.
//
// NOT RUN BY ANY TEST. An ECDSA signature takes a fresh number each time, and
// every run makes a new device key, so no two runs print the same thing; the
// fixture is what was printed once. What a test can hold, and
// test/operator-grant.test.js does, is that the grant verifies under the key
// written beside it with the coordinator's own code
// (src/fleet/protocol/operator-grant.js), that its bytes are the ones that
// code builds, and that any one changed field or the other key refuses it.
// The phones hold their own bytes to `signingInput` here. Kept so anybody can
// see how it was made:
//
//   node test/helpers/make-operator-grant-vectors.mjs > test/fixtures/parity/operator-grant.json
//
// AS A PHONE MAKES ONE (DeviceSigning.swift, DeviceSigning.kt): the grant is
// signed over grantInput(grant) with the device's signing key, and sent with
// the key's public half and its id.

import { generateKeyPair, sign } from '../../src/fleet/crypto.js';
import { grantInput } from '../../src/fleet/protocol/operator-grant.js';
import { keyId } from '../../src/fleet/protocol/intent-signature.js';

const device = await generateKeyPair();
const other = await generateKeyPair();
const pub = (/** @type {any} */ k) => ({ kty: k.kty, crv: k.crv, x: k.x, y: k.y });

const from = Date.parse('2027-01-10T12:00:00Z');
const grant = {
  v: 1,
  fleet: 'k3v9q2m7x4t8w1p6r5zc',
  level: 'look',
  from,
  until: from + 3_600_000,
  by: 'eli@example.com',
  nonce: 'q7Zr2XbL9mN4pT6vW8yA1c',
};

const out = {
  why:
    'One operator grant as an admin’s phone signs it (src/fleet/protocol/operator-grant.js, protocol 29): Look, for an hour, in the fleet whose id is `fleet`, by eli@example.com, signed with the device key whose public half is `deviceKey` and whose id is `kid`. The coordinator keeps it as evidence (POST /api/operator). `otherKey` is another device’s, under which it must not verify. `now` is the moment it arrives. Every entry in `changed` is the grant with one field changed, and none of them verifies. test/operator-grant.test.js holds this file to the coordinator’s code; OperatorGrantTests.swift and OperatorGrantTest.kt hold the phones’ bytes to `signingInput`. An ECDSA signature is different each time it is made, so it cannot be made again here; test/helpers/make-operator-grant-vectors.mjs is how it was made.',
  context: 'operator-grant',
  deviceKey: pub(device.publicJwk),
  kid: await keyId(pub(device.publicJwk)),
  otherKey: pub(other.publicJwk),
  grant,
  signingInput: grantInput(/** @type {any} */ (grant)),
  signature: await sign(device.privateJwk, grantInput(/** @type {any} */ (grant))),
  now: from + 30_000,
  changed: [
    { why: 'Look and fix', field: 'level', value: 'fix' },
    { why: 'another fleet', field: 'fleet', value: 'b7n2c9d4f1g6h3j8k5mq' },
    { why: 'a week', field: 'until', value: from + 604_800_000 },
    { why: 'somebody else', field: 'by', value: 'mallory@example.com' },
  ],
};
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
