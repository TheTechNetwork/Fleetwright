// The coordinator's push relay signatures, held to the bytes the relay checks.
//
//   node --test test/push-relay-signing.test.js
//
// ONE FIXTURE, TWO COPIES OF THE CONSTRUCTION (CONTRACT-T §16.3). The relay
// signs and verifies with push-relay/src/signing.js; the coordinator signs with
// src/fleet/relay/client.js, and neither imports the other, because they deploy
// apart and the relay moves to its own repository. Both are checked against
// test/fixtures/push-apn-relay/v2/signing.json: the relay's
// scripts/check-fixtures.mjs rebuilds every text there and verifies every
// signature, and this file makes the coordinator produce each one. A change
// to either copy that moves one byte fails one of the two.
//
// ECDSA signatures are random, so the coordinator's own signature over a case
// is never the fixture's. What pins the bytes is that it VERIFIES over the
// fixture's text with the fixture's public key: a signature over any other
// text would not.

import test from 'node:test';
import assert from 'node:assert/strict';

import { canonicalJson, fingerprint, verify } from '../src/fleet/crypto.js';
import { RELAY_SIGNING, inviteFields, publicOf, registerProof, signRequest } from '../src/fleet/relay/client.js';
import { SIGNING } from './helpers/fake-push-relay.js';

/** @param {any} privateJwk */
const publicHalf = ({ d: _d, ...rest }) => rest;
const keyOf = (/** @type {string} */ name) => SIGNING.keys[name];
const casesOf = (/** @type {string} */ context) => SIGNING.cases.filter((/** @type {any} */ c) => c.context === context);

test('the fixture keys are the coordinator’s own forms: the 87-character point and the kid', async () => {
  for (const name of ['owner', 'sender']) {
    const k = keyOf(name);
    assert.equal(publicOf(k.privateJwk), k.public, `${name}: public`);
    assert.equal(await fingerprint(publicHalf(k.privateJwk)), k.kid, `${name}: kid`);
  }
  assert.equal(RELAY_SIGNING, SIGNING.prefix);
});

test('an invite decodes to the fields the owner signed, in the text the relay verifies', async () => {
  const cases = casesOf('invite');
  assert.ok(cases.length >= 2, 'the fixture lost its invite cases');
  for (const c of cases) {
    // The coordinator reads an invite only for its own checks (registrar.js);
    // these are the fields it reads, and the owner's signature is over them.
    assert.deepEqual(inviteFields(c.wire), c.payload, c.name);
    assert.equal(`${RELAY_SIGNING}invite\n${canonicalJson(c.payload)}`, c.text, c.name);
    assert.ok(await verify(publicHalf(keyOf(c.signedBy).privateJwk), c.signature, c.text), c.name);
  }
  assert.equal(inviteFields('invite1.not-json.' + 'A'.repeat(86)), null);
  assert.equal(inviteFields('Bearer x.y'), null);
});

test('the registration proof is the sender key’s signature over exactly the fixture’s text', async () => {
  const cases = casesOf('register');
  assert.ok(cases.length >= 2, 'the fixture lost its register cases');
  for (const c of cases) {
    const proof = await registerProof(c.payload, keyOf(c.signedBy).privateJwk);
    assert.match(proof, /^[A-Za-z0-9_-]{86}$/, c.name);
    assert.ok(await verify(publicHalf(keyOf(c.signedBy).privateJwk), proof, c.text), `${c.name}: the proof is over other bytes`);
  }
});

test('a signed request’s header is the fixture’s, and its signature covers the digest of the exact body', async () => {
  const cases = casesOf('request');
  assert.ok(cases.length >= 3, 'the fixture lost its request cases');
  for (const c of cases) {
    const p = c.payload;
    const header = await signRequest({
      privateJwk: keyOf(c.signedBy).privateJwk,
      sender: p.sender,
      method: p.method,
      path: p.path,
      host: p.host,
      bodyBytes: new TextEncoder().encode(c.bodyText),
      ts: p.ts,
      nonce: p.nonce,
    });
    const cut = header.lastIndexOf('.');
    assert.equal(header.slice(0, cut), c.header.slice(0, c.header.lastIndexOf('.')), c.name);
    assert.ok(await verify(publicHalf(keyOf(c.signedBy).privateJwk), header.slice(cut + 1), c.text), `${c.name}: the signature is over other bytes`);
  }
});
