// The tag the coordinator works out for a person, which must be the one a
// box writes for them (src/core/accounts.js ownerTag): a person's own
// engine sign-in is shown to whoever's tag it carries, so a tag that
// differed would show it to nobody, or to somebody else.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { sha256Hex, personOwner } from '../src/fleet/coordinator/owner-tag.js';
import { ownerTag } from '../src/core/accounts.js';

test('its SHA-256 is SHA-256, across block boundaries and multi-byte text', () => {
  for (let n = 0; n < 200; n++) {
    const text = randomBytes(n).toString('latin1') + 'é✓'.repeat(n % 4);
    assert.equal(sha256Hex(text), createHash('sha256').update(text).digest('hex'), `length ${n}`);
  }
});

test('a person’s owner is the box’s own tag for them, however the address is written, and nobody has none', () => {
  for (const email of ['dana@example.com', ' Dana@Example.COM ', 'a.b+c@sub.example.org']) {
    assert.equal(personOwner(email), `person.${ownerTag(`fleet:${email}`)}`, email);
  }
  assert.deepEqual([personOwner(null), personOwner(''), personOwner('not an address')], [null, null, null]);
});
