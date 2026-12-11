// Who may become a sender in v2: only a key the relay's owner signed an
// invite for, once, for one app, while the invite is current. Every check on
// an invite (CONTRACT.md, "Registering a sender"), through the real Worker.
//
//   npm test -- test/invites.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { canonical } from '../src/signing.js';
import { credentials, forgeInvite, keyPair, mint, proof, relay, serveKey, withApp, withProviders } from './support/relay.mjs';

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const DAY = 24 * 3600_000;
const DOMAIN = 'fleet.example.org';

/** A relay whose owner key is `owner`, and a sender key with an invite for it. */
async function setUp() {
  const owner = await keyPair();
  const key = await keyPair();
  const r = relay(credentials({ RELAY_INVITE_KEY: owner.public }));
  return { owner, key, r };
}

/** @param {ReturnType<typeof relay>} r @param {string} invite @param {string} key @param {Record<string, unknown>} [more] */
const begin = (r, invite, key, more = {}) => r.call('POST', '/v2/senders', { app: 'fleetwright', invite, key, domain: DOMAIN, ...more });

test('an invite from the owner\'s key begins a registration, the shared signing fixture\'s included', async (t) => {
  // The fixture is what Fleetwright's coordinator builds its strings
  // against: an invite in it that this relay refused would be two copies of
  // the construction that disagree.
  const fixture = JSON.parse(readFileSync(new URL('../../test/fixtures/push-apn-relay/v2/signing.json', import.meta.url), 'utf8')).signing;
  const invite = fixture.cases.find((/** @type {any} */ c) => c.context === 'invite' && c.payload.app === 'fleetwright');
  t.mock.timers.enable({ apis: ['Date'], now: invite.payload.issuedAt + 60_000 });
  const r = relay(credentials({ RELAY_INVITE_KEY: fixture.keys.owner.public }));
  const begun = await r.call('POST', '/v2/senders', { app: 'fleetwright', invite: invite.wire, key: invite.payload.key, domain: invite.payload.domain });
  assert.equal(begun.status, 202, JSON.stringify(begun.body));
  assert.deepEqual(Object.keys(begun.body).sort(), ['challenge', 'expiresAt', 'ok']);
  assert.equal(begun.body.expiresAt, invite.payload.issuedAt + 60_000 + 10 * 60_000);
});

test('an invite is refused, and nothing kept, when it is not the owner\'s, not current, or not for this app, key or domain', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, key, r } = await setUp();
  const stranger = await keyPair();
  const other = await keyPair();
  withApp(t, { id: 'other-app', ios: { bundle: 'com.example.other', apnsEnvironment: 'production' }, senders: 'invite' });
  const fields = { v: 1, app: 'fleetwright', domain: DOMAIN, key: key.public, kid: owner.kid, nonce: 'AAAAAAAAAAAAAAAAAAAAAA' };
  const now = { issuedAt: NOON - DAY, expires: NOON + 6 * DAY };
  const cases = [
    { name: 'signed by another key', invite: (await mint(stranger, { key: key.public, domain: DOMAIN })).invite, code: 'invite_invalid', status: 403 },
    { name: 'expired', invite: (await mint(owner, { key: key.public, domain: DOMAIN, days: 7, now: NOON - 7 * DAY })).invite, code: 'invite_expired', status: 403 },
    { name: 'made to last 31 days', invite: await forgeInvite(owner, { ...fields, issuedAt: NOON - DAY, expires: NOON - DAY + 31 * DAY }), code: 'invite_expired', status: 403 },
    { name: 'issued 10 minutes from now', invite: await forgeInvite(owner, { ...fields, issuedAt: NOON + 10 * 60_000, expires: NOON + DAY }), code: 'invite_expired', status: 403 },
    { name: 'for another app', invite: (await mint(owner, { app: 'other-app', key: key.public })).invite, code: 'invite_wrong_app', status: 403 },
    { name: 'for another key', invite: (await mint(owner, { key: other.public, domain: DOMAIN })).invite, code: 'invite_wrong_key', status: 403 },
    // A valid signature over bytes that are not the payload's canonical
    // JSON: the same fields, spelled with a space. Only one byte string is
    // ever valid for an invite.
    {
      name: 'in a spelling other than its canonical one',
      invite: await forgeInvite(owner, { ...fields, ...now }, canonical({ ...fields, ...now }).replace('"v":1', '"v": 1')),
      code: 'invite_invalid',
      status: 403,
    },
  ];
  for (const c of cases) {
    const got = await begin(r, c.invite, key.public);
    assert.equal(got.status, c.status, `${c.name}: ${JSON.stringify(got.body)}`);
    assert.equal(got.body.error.code, c.code, c.name);
  }
  const wrongKid = await begin(r, cases[0].invite, key.public);
  assert.match(wrongKid.body.error.text, new RegExp(`kid ${stranger.kid}; this relay's is ${owner.kid}`), 'the refusal does not name both kids');
  assert.deepEqual([...r.storage.rows.keys()], [], 'a refused invite left something behind');
});

test('without the owner\'s key configured, every registration is refused as not configured', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const owner = await keyPair();
  const key = await keyPair();
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
  for (const secrets of [credentials(), credentials({ RELAY_INVITE_KEY: '' }), credentials({ RELAY_INVITE_KEY: 'not a key' })]) {
    const r = relay(secrets);
    const got = await begin(r, invite, key.public);
    assert.equal(got.status, 503);
    assert.equal(got.body.error.code, 'invites_not_configured');
    assert.deepEqual(r.calls, [], 'the shared object was asked about a registration that could not happen');
  }
});

test('an invite registers one sender: a second registration with it is refused as used, and a failed domain check does not use it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, key, r } = await setUp();
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
  await withProviders(async (seen) => {
    // Two registrations begun from one invite, as a coordinator that
    // restarted part-way would.
    const first = await begin(r, invite, key.public);
    const second = await begin(r, invite, key.public);
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);

    // The host is not answering yet: the check fails, the invite stays unused.
    seen.dns.set(DOMAIN, ['93.184.215.14']);
    const failed = await r.call('POST', '/v2/senders/verify', await proof(key, { app: 'fleetwright', challenge: first.body.challenge, domain: DOMAIN, invite }));
    assert.equal(failed.status, 422);
    assert.equal(failed.body.error.code, 'domain_check_failed');
    assert.deepEqual([...r.storage.rows.keys()].filter((k) => k.startsWith('i:') || k.startsWith('s:')), [], 'a failed check used the invite');

    // Fixed, and verified again with the same challenge.
    serveKey(seen, DOMAIN, first.body.challenge, key.public);
    const done = await r.call('POST', '/v2/senders/verify', await proof(key, { app: 'fleetwright', challenge: first.body.challenge, domain: DOMAIN, invite }));
    assert.equal(done.status, 201, JSON.stringify(done.body));

    serveKey(seen, DOMAIN, second.body.challenge, key.public);
    const again = await r.call('POST', '/v2/senders/verify', await proof(key, { app: 'fleetwright', challenge: second.body.challenge, domain: DOMAIN, invite }));
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'invite_used');
    assert.equal((await begin(r, invite, key.public)).body.error.code, 'invite_used');
    assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('s:')).length, 1, 'one invite made two senders');
  });
});

test('the proof is the invited key\'s, over this registration on this relay, made now', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, key, r } = await setUp();
  const other = await keyPair();
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
  await withProviders(async (seen) => {
    const begun = await begin(r, invite, key.public);
    const challenge = begun.body.challenge;
    serveKey(seen, DOMAIN, challenge, key.public);
    const what = { app: 'fleetwright', challenge, domain: DOMAIN, invite };
    const refused = [
      { name: 'another key\'s signature', body: await proof({ ...other, public: key.public }, what), code: 'proof_invalid' },
      { name: 'made for another relay', body: await proof(key, { ...what, host: 'push.elsewhere.example.net' }), code: 'proof_invalid' },
      { name: 'six minutes old', body: await proof(key, { ...what, ts: NOON - 6 * 60_000 }), code: 'stale' },
      { name: 'for a challenge nobody issued', body: await proof(key, { ...what, challenge: 'C'.repeat(43) }), code: 'challenge_unknown' },
    ];
    for (const c of refused) {
      const got = await r.call('POST', '/v2/senders/verify', c.body);
      assert.equal(got.body.error.code, c.code, c.name);
    }
    assert.equal(seen.fetched.length, 0, 'the domain was asked before the proof was');
    // The challenge expires ten minutes after it was issued.
    t.mock.timers.setTime(NOON + 10 * 60_000);
    const late = await r.call('POST', '/v2/senders/verify', await proof(key, what));
    assert.equal(late.body.error.code, 'challenge_unknown');
  });
});

test('a registration whose answer was lost is answered again: the same challenge and a fresh proof give the same sender, spending and checking nothing twice', async (t) => {
  // A coordinator that sent its proof and never saw the 201 asks again. Were
  // the challenge gone, it would be stranded: its challenge unknown, its
  // invite used, and a sender on the relay it does not know the id of.
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, key, r } = await setUp();
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN });
  await withProviders(async (seen) => {
    const begun = await begin(r, invite, key.public);
    const what = { app: 'fleetwright', challenge: begun.body.challenge, domain: DOMAIN, invite };
    serveKey(seen, DOMAIN, begun.body.challenge, key.public);
    const first = await r.call('POST', '/v2/senders/verify', await proof(key, what));
    assert.equal(first.status, 201, JSON.stringify(first.body));

    t.mock.timers.setTime(NOON + 60_000);
    const again = await r.call('POST', '/v2/senders/verify', await proof(key, what));
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.sender, first.body.sender);
    assert.equal(seen.fetched.length, 1, 'the domain was checked again');
    assert.equal([...r.storage.rows.keys()].filter((k) => k.startsWith('s:')).length, 1, 'asking again made a second sender');
    assert.equal(r.storage.rows.get('n:register:all')?.used, 1, 'asking again was counted as another sender made');

    // Only to the key's holder: anybody else's proof gets nothing.
    const other = await keyPair();
    assert.equal((await r.call('POST', '/v2/senders/verify', await proof({ ...other, public: key.public }, what))).body.error.code, 'proof_invalid');
    // And only while the challenge would have been good.
    t.mock.timers.setTime(NOON + 10 * 60_000);
    assert.equal((await r.call('POST', '/v2/senders/verify', await proof(key, what))).body.error.code, 'challenge_unknown');
  });
});

test('an invite that expires while its registration is pending registers nobody', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOON });
  const { owner, key, r } = await setUp();
  // Minted seven days less five minutes ago: current when the registration
  // begins, expired six minutes later, inside the challenge's ten.
  const { invite } = await mint(owner, { key: key.public, domain: DOMAIN, days: 7, now: NOON - 7 * DAY + 5 * 60_000 });
  await withProviders(async (seen) => {
    const begun = await begin(r, invite, key.public);
    assert.equal(begun.status, 202, JSON.stringify(begun.body));
    serveKey(seen, DOMAIN, begun.body.challenge, key.public);
    t.mock.timers.setTime(NOON + 6 * 60_000);
    const got = await r.call('POST', '/v2/senders/verify', await proof(key, { app: 'fleetwright', challenge: begun.body.challenge, domain: DOMAIN, invite }));
    assert.equal(got.status, 403, JSON.stringify(got.body));
    assert.equal(got.body.error.code, 'invite_expired');
    assert.deepEqual([...r.storage.rows.keys()].filter((k) => k.startsWith('s:') || k.startsWith('i:')), [], 'an expired invite made a sender');
  });
});
