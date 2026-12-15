// The presses both phones are tested against are presses of what this
// coordinator sends.
//
//   node --test test/push-forgery-parity.test.js
//
// test/fixtures/parity/push-forgery.json is four presses of an answer button,
// forged, replayed, genuine, and on a phone with no key, with the verdict each
// phone must reach (docs/security.md, G15). NotificationAnswersTests.swift and
// NotificationAnswersTest.kt run the phones' own rule against it. This is the
// third leg, as push-envelope-parity.test.js is for push-envelope.json: the
// envelope in the file is one envelopeFor seals today, and the rest of the
// file is what test/helpers/make-push-forgery-vectors.mjs builds around it,
// so "the phone refuses the fixture" means "the phone refuses a forgery of
// what the coordinator sends".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { openWith } from '../src/fleet/push-crypto.js';
import { envelopeFor } from '../src/fleet/push.js';
import { MESSAGE, SENT_AT, forgeryFixture, sealMessage } from './helpers/make-push-forgery-vectors.mjs';

const read = (/** @type {string} */ name) => JSON.parse(readFileSync(new URL(`./fixtures/parity/${name}`, import.meta.url), 'utf8'));
const fixture = read('push-forgery.json');
const { recipient } = read('push-envelope.json');

/** What a button acts on: which question, what kind, and the digits. */
const ANSWER_FIELDS = ['promptId', 'promptKind', 'answers'];

async function privateKey() {
  const { d, x, y } = recipient;
  return crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d, x, y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

test('the forgery fixture’s envelope opens to what envelopeFor seals for its message today', async () => {
  const key = await privateKey();
  const today = await openWith(key, recipient.pushKey, await sealMessage());
  assert.deepEqual(await openWith(key, recipient.pushKey, fixture.envelope), today);
  assert.deepEqual(fixture.plaintext, today);
  // An answerable prompt, or the phones' refusals would pass by having
  // nothing to refuse.
  for (const field of ANSWER_FIELDS) assert.ok(today.data[field], `the fixture seals no ${field}`);
});

test('the rest of the forgery fixture is what its maker builds around that envelope', async () => {
  // Made again with a fresh seal, and the two seals named alike: every case,
  // word and verdict has to come out the same.
  const fresh = await sealMessage();
  const again = JSON.parse(JSON.stringify(forgeryFixture(fresh)).replaceAll(fresh, '<envelope>'));
  const kept = JSON.parse(JSON.stringify(fixture).replaceAll(fixture.envelope, '<envelope>'));
  assert.deepEqual(kept, again);
});

test('a phone with no key is not sent what the fixture’s forger reads off one', async () => {
  // The forged case presses with a prompt id and digits a relay read on the
  // way to a keyless phone. That was envelopeFor's doing, and it is what
  // stopped: the coordinator half of the same finding.
  const wire = await envelopeFor({}, MESSAGE, { now: () => SENT_AT });
  for (const field of ANSWER_FIELDS) assert.equal(field in wire.data, false, `${field} goes to a phone with no key in the clear`);
  const forged = fixture.cases.find((/** @type {any} */ c) => c.name === 'forged');
  assert.equal(forged.userInfo.promptId, MESSAGE.data.promptId, 'the forged case no longer presses with a live prompt id');
});
