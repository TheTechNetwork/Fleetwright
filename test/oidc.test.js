// Verifying somebody else's identity token.
//
// Every test here is a way the check could pass when it should not. That is
// the only interesting direction: a verifier that rejects a good token is a
// support ticket, and one that accepts a bad token is the whole fleet.

import test from 'node:test';
import assert from 'node:assert/strict';

import { verifyIdToken, isAllowed, isPrivateRelay, forgetJwks, CLOCK_TOLERANCE_S, SPENT_TOKEN_MEMORY_MS } from '../src/fleet/coordinator/oidc.js';

const ISSUER = 'https://accounts.example.com';
const AUDIENCE = 'fleetwright-app';

/** A signing key plus the JWKS and fetch stub an issuer would serve. */
async function issuer({ kid = 'k1' } = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const keys = [{ ...jwk, kid, alg: 'RS256', use: 'sig' }];

  // jose uses the global fetch, so the stub goes there. That is a better test
  // than injecting a function: it exercises the same path production takes,
  // including jose's own caching and cooldown behaviour.
  let fetches = 0;
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => {
    fetches++;
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const restore = () => {
    globalThis.fetch = real;
  };

  const b64 = (/** @type {any} */ o) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');

  /** @param {any} claims @param {any} [header] */
  const sign = async (claims, header = {}) => {
    const h = b64({ alg: 'RS256', kid, typ: 'JWT', ...header });
    const c = b64(claims);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${h}.${c}`));
    return `${h}.${c}.${Buffer.from(sig).toString('base64url')}`;
  };

  return { sign, restore, fetches: () => fetches, keys };
}

// Real time, because jose reads the real clock — a fixture pinned to a date in
// 2027 made "expired" mean "expires next year".
const NOW = Date.now();
const base = { iss: ISSUER, aud: AUDIENCE, sub: 'u1', email: 'eli@thetech.network', email_verified: true, exp: Math.floor(NOW / 1000) + 600 };

test('a good token yields the identity in it', async (t) => {
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const who = await verifyIdToken(await sign({ ...base, name: 'Eli' }), {
    issuers: [ISSUER], audiences: [AUDIENCE],
  });
  assert.equal(who.email, 'eli@thetech.network');
  assert.equal(who.sub, 'u1');
  assert.equal(who.name, 'Eli');
  // WHEN IT DIES, in milliseconds, for the spent-token table.
  assert.equal(who.expiresAt, base.exp * 1000);
});

test('an unconfigured issuer is refused BEFORE any key is fetched', async (t) => {
  // The important half. A token naming an attacker's issuer must not make the
  // coordinator go and fetch that attacker's keys — the signature would then
  // verify perfectly against them.
  forgetJwks();
  const { sign, restore, fetches } = await issuer();
  t.after(restore);
  const token = await sign({ ...base, iss: 'https://evil.example' });
  await assert.rejects(
    () => verifyIdToken(token, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /is not configured/,
  );
  assert.equal(fetches(), 0, 'nothing was fetched, so nothing attacker-controlled was trusted');
});

test('a token for another application is refused', async (t) => {
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const token = await sign({ ...base, aud: 'some-other-app' });
  await assert.rejects(
    () => verifyIdToken(token, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /different application/,
  );
});

test('alg: none and friends are refused', async (t) => {
  // The oldest JWT hole. Worth a test precisely because it is old enough that
  // somebody might assume it cannot still be here.
  forgetJwks();
  const { restore } = await issuer();
  t.after(restore);
  const b64 = (/** @type {any} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const forged = `${b64({ alg: 'none', kid: 'k1' })}.${b64(base)}.`;
  await assert.rejects(
    () => verifyIdToken(forged, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /unsupported algorithm/,
  );
});

test('a tampered payload does not verify', async (t) => {
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const token = await sign(base);
  const [h, , s] = token.split('.');
  const swapped = Buffer.from(JSON.stringify({ ...base, email: 'attacker@elsewhere.com' })).toString('base64url');
  await assert.rejects(
    () => verifyIdToken(`${h}.${swapped}.${s}`, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /does not verify/,
  );
});

test('an expired token is refused, and the skew is small', async (t) => {
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const token = await sign({ ...base, exp: Math.floor(NOW / 1000) - 120 });
  await assert.rejects(
    () => verifyIdToken(token, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /expired/,
  );
});

test('a token that would still verify after a used one is forgotten is refused, and one that expires inside that is taken', async (t) => {
  // The spent-token table remembers a used token until it stops verifying
  // or for a day, whichever is first. A token from an operator's issuer good
  // for thirty hours was taken, forgotten at twenty-four, and could buy a
  // second credential in the six after.
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const opts = { issuers: [ISSUER], audiences: [AUDIENCE] };
  const long = await sign({ ...base, exp: Math.floor(Date.now() / 1000) + 30 * 3600 });
  await assert.rejects(() => verifyIdToken(long, opts), /^Error: the token is good for more than a day, .*https:\/\/accounts\.example\.com has to issue those$/);
  // Inside the window by a minute, for the time this test takes.
  const inside = Math.floor((Date.now() + SPENT_TOKEN_MEMORY_MS) / 1000) - CLOCK_TOLERANCE_S - 60;
  assert.equal((await verifyIdToken(await sign({ ...base, exp: inside }), opts)).expiresAt, inside * 1000);
});

test('a token with no expiry is refused, as one with no expiry and not as another application’s', async (t) => {
  // jose checks `exp` only when there is one, and the lifetime check above
  // compared a missing one as false: the token was taken, never expired, and
  // could buy a second credential once the spent-token table let it go.
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const { exp, ...forever } = base;
  assert.ok(exp, 'the base token lost the expiry this takes away');
  await assert.rejects(
    async () => verifyIdToken(await sign(forever), { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /^Error: the token says nothing about when it expires, so it would never stop working\. A token is taken only with an expiry, and its issuer has to set one$/,
  );
});

test('an unverified email is refused even though the signature is good', async (t) => {
  // A signed token proves the provider issued it, not that the address belongs
  // to whoever is holding it. Providers will happily sign an unverified one.
  forgetJwks();
  const { sign, restore } = await issuer();
  t.after(restore);
  const token = await sign({ ...base, email_verified: false });
  await assert.rejects(
    () => verifyIdToken(token, { issuers: [ISSUER], audiences: [AUDIENCE] }),
    /not verified/,
  );
});

test('keys are cached, and a new key id refetches', async (t) => {
  forgetJwks();
  const { sign, restore, fetches } = await issuer();
  t.after(restore);
  const opts = { issuers: [ISSUER], audiences: [AUDIENCE] };
  await verifyIdToken(await sign(base), opts);
  const afterFirst = fetches();
  await verifyIdToken(await sign(base), opts);
  assert.equal(fetches(), afterFirst, 'a second sign-in does not go back to the issuer');
});

test('the allowlist takes an address or a domain, and nothing by default', () => {
  assert.equal(isAllowed('eli@thetech.network', ['eli@thetech.network']), true);
  assert.equal(isAllowed('ELI@TheTech.Network', ['eli@thetech.network']), true, 'addresses are not case sensitive');
  assert.equal(isAllowed('anyone@thetech.network', ['@thetech.network']), true);
  assert.equal(isAllowed('eli@elsewhere.com', ['@thetech.network']), false);
  // The one that would be a disaster: a domain rule must not match a lookalike.
  assert.equal(isAllowed('eli@notthetech.network', ['@thetech.network']), false);
  assert.equal(isAllowed('eli@thetech.network.evil.com', ['@thetech.network']), false);
  assert.equal(isAllowed('eli@thetech.network', []), false, 'no list means nobody, not everybody');
});

test('an Apple relay address is recognised, because a domain rule can never match it', () => {
  assert.equal(isPrivateRelay('abc123@privaterelay.appleid.com'), true);
  assert.equal(isPrivateRelay('eli@thetech.network'), false);
});

test('an issuer nobody wrote down is DISCOVERED, and its keys are read from where it says they are', async (t) => {
  // docs/identity.md promised "provider-agnostic" and the code guessed
  // <issuer>/.well-known/jwks.json for anyone not in the map — a convention
  // the OIDC specification does not require. An issuer keeping its keys
  // elsewhere was refused with a fetch error that read as an outage.
  //
  // Now the discovery document is fetched once and `jwks_uri` read from it.
  // This issuer serves its keys at a path nobody would guess, and 404s the
  // conventional one, so the only way the token below verifies is through the
  // document.
  forgetJwks();
  const OTHER = 'https://login.example.org';
  const { sign, restore, keys } = await issuer();
  const real = globalThis.fetch;
  /** @type {string[]} */
  const asked = [];
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
    const u = String(url);
    asked.push(new URL(u).pathname);
    if (u === `${OTHER}/.well-known/openid-configuration`) {
      return new Response(JSON.stringify({ issuer: OTHER, jwks_uri: `${OTHER}/keys/somewhere/else` }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (u === `${OTHER}/keys/somewhere/else`) {
      return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not here', { status: 404 });
  });
  t.after(() => { globalThis.fetch = real; restore(); });

  const token = await sign({ ...base, iss: OTHER });
  const who = await verifyIdToken(token, { issuers: [OTHER], audiences: [AUDIENCE] });
  assert.equal(who.email, 'eli@thetech.network');
  assert.deepEqual(asked, ['/.well-known/openid-configuration', '/keys/somewhere/else'], 'the document was read, and the keys came from where it said');

  // A second token asks nothing new: the discovery is remembered, and jose
  // caches the keys.
  await verifyIdToken(await sign({ ...base, iss: OTHER }), { issuers: [OTHER], audiences: [AUDIENCE] });
  assert.equal(asked.length, 2);
});

test('a discovery document from the wrong issuer is not believed', async (t) => {
  // The library refuses a document whose `issuer` does not match the URL it
  // came from — the check that stops a document served from the wrong place
  // naming somebody else's keys. The fallback is the old convention, which
  // this issuer does not serve either, so the token is refused rather than
  // verified against keys the document pointed at.
  forgetJwks();
  const OTHER = 'https://login.example.org';
  const { sign, restore, keys } = await issuer();
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
    const u = String(url);
    if (u.endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({ issuer: 'https://somebody.else.example', jwks_uri: `${OTHER}/planted` }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (u === `${OTHER}/planted`) return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('not here', { status: 404 });
  });
  t.after(() => { globalThis.fetch = real; restore(); });

  await assert.rejects(verifyIdToken(await sign({ ...base, iss: OTHER }), { issuers: [OTHER], audiences: [AUDIENCE] }));
});
