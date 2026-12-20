// Each person's credentials, kept once, for the boxes they approve.
//
//   node --test test/vault.test.js
//
// Driven through the minting Worker's real entry and its Durable Object, with
// GitHub and Cloudflare stood in, a box played by a real P-256 key, and a
// phone played by seal.js. What it holds the vault to is the design in
// src/fleet/minter/vault.js: only the person changes their vault, only a box
// they approved by its key is given anything, a box is never given a refresh
// token, and two boxes asking at once rotate one refresh token once.
import test from 'node:test';
import assert from 'node:assert/strict';

import { newDepositKey, newSealKey, seal, open, atRestAad, vaultAtRestAad, ENGINE_SIGNIN_AAD, VAULT_REQUEST_AAD, VAULT_REPLY_AAD, VAULT_BOX_AAD, GITHUB_REQUEST_AAD, GITHUB_REPLY_AAD, DEPOSIT_AAD } from '../src/fleet/seal.js';
import { generateKeyPair, sign, signingInput, fingerprint, verify } from '../src/fleet/crypto.js';
import minterWorker, { ClaudeLogins, KEY_PATH } from '../worker/src/minter.js';
import { boxKeyHash, CLAUDE_CHECKS_PER_WINDOW } from '../src/fleet/minter/vault.js';
import { vaultBoxAnswerInput } from '../src/fleet/protocol/vault-answer.js';
import { describeRenewals, renewalVerdict, freshClaude, claudeRenewals as renewalsKept, CLAUDE_USAGE_URL } from '../src/fleet/minter/claude-login.js';
import { USAGE_URL } from '../src/core/usage.js';
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { Sidecar, VAULT_CHANGED_ASK_MS } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { SessionWatcher } from '../src/fleet/host/watcher.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { vaultEnvFor, vaultSecret, vaultClaudeFile, vaultExpiryFor } from '../src/core/vault-store.js';
import { runnerAuthFor } from '../src/core/runner-login.js';
import { pickCredentialSource } from '../src/core/podman.js';
import { buildCommand } from '../src/core/claude.js';
import { PROTOCOL_VERSION, VERBS } from '../src/fleet/protocol/intents.js';
import { delegationSigningInput, intentSigningInput, signinAnswerInput, SESSION_VERBS } from '../src/fleet/protocol/intent-signature.js';
import { keyListFrom } from '../src/fleet/host/intent-keys.js';
import { RESULT_FOOTER } from '../src/fleet/protocol/tasks.js';
import { startStubHub } from './helpers/stub-hub.js';
import { signinBox, TOKEN } from './helpers/stub-signin-podman.js';
import { standInClaude, revokeClaude, forbidClaude, claudeRenewals, claudeSignInFor, cancelClaudeSignIns, claudeUsageAsks } from './helpers/stand-in-claude.js';
// What the minter's own test of its signed answer to a box needs, on lines of
// their own: the host layer's tests add the two imports above as well, and
// the same line changed two ways is a merge nobody can take.
import { answerVaultBox } from '../src/fleet/minter/vault.js';
import { sealedDigest } from '../src/fleet/protocol/vault-answer.js';
import { importDepositKey } from '../src/fleet/seal.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';

const json = (/** @type {number} */ status, /** @type {any} */ body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ELI = 'eli@example.com';
/** A second person, whose GitHub sign-in is due for renewal on every ask, so a renewal skipped is a renewal counted. */
const DANA = 'dana@example.com';
const DANA_REFRESH = `ghr_dana${'5'.repeat(60)}`;
const REFRESH_1 = `ghr_one${'1'.repeat(60)}`;
const REFRESH_2 = `ghr_two${'2'.repeat(60)}`;
const PHONE_REFRESH = `ghr_phone${'3'.repeat(60)}`;
const COORDINATOR_REFRESH = `ghr_coordinator${'4'.repeat(60)}`;

/** A minter with its own storage, and GitHub and Cloudflare stood in. @param {Record<string, string>} [extra] */
async function minter(extra = {}) {
  const deposit = await newDepositKey();
  const rows = new Map();
  /** @type {Record<string, any>} */
  const env = {
    FLEETWRIGHT_MINTER_DEPOSIT_KEY: deposit.secret,
    FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST',
    FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'gh-secret',
    FLEETWRIGHT_CLOUDFLARE_CLIENT_ID: 'cf-client',
    FLEETWRIGHT_CLOUDFLARE_CLIENT_SECRET: 'cf-secret',
    ...extra,
  };
  // A COPY ON EVERY READ, as a Durable Object's storage gives: the same row
  // read twice is two objects, so nothing here can compare rows by reference.
  // The renewal did, and every renewal looked like one a deposit overtook.
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => { rows.set(k, structuredClone(v)); },
    // As a Durable Object's storage lists, in key order.
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  let instance = new ClaudeLogins({ storage }, env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => instance.fetch(new Request(u, i)) }) };

  /** Who each token belongs to, as GitHub would say. @type {Record<string, { id: number, login: string }>} */
  const users = { ghu_eli_phone: { id: 42, login: 'eli' }, ghu_eli_phone2: { id: 42, login: 'eli' }, ghu_eli_coordinator: { id: 42, login: 'eli' }, ghu_eli_box: { id: 42, login: 'eli' }, gho_eli_other_app: { id: 42, login: 'eli' }, ghu_mallory: { id: 7, login: 'mallory' }, ghu_dana_phone: { id: 43, login: 'dana' }, ghu_dana_box: { id: 43, login: 'dana' } };
  const calls = { refresh: 0, dana: 0 };
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const claude = standInClaude(url, init);
    if (claude) return claude;
    const u = new URL(String(url));
    if (u.href === 'https://api.github.com/user') {
      const who = users[String(init.headers?.authorization || '').replace(/^Bearer /, '')];
      return who ? json(200, who) : json(401, {});
    }
    if (u.href === 'https://github.com/login/oauth/access_token') {
      // A renewal is sent as JSON (connectors.js has always), a code exchange as a form.
      const raw = String(init.body);
      const f = raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw).entries());
      if (f.client_secret !== 'gh-secret') return json(200, { error: 'incorrect_client_credentials' });
      // The phone renewing, and a refresh token the coordinator's own exchange kept.
      if (f.grant_type === 'refresh_token' && f.refresh_token === PHONE_REFRESH) return json(200, { access_token: 'ghu_eli_phone2', expires_in: 28800, refresh_token: REFRESH_2 });
      if (f.grant_type === 'refresh_token' && f.refresh_token === COORDINATOR_REFRESH) return json(200, { access_token: 'ghu_eli_coordinator', expires_in: 28800 });
      if (f.grant_type === 'refresh_token' && f.refresh_token === DANA_REFRESH) {
        calls.dana += 1;
        return json(200, { access_token: 'ghu_dana_box', expires_in: 60 });
      }
      if (f.grant_type === 'refresh_token') {
        calls.refresh += 1;
        // Slow on purpose, so two boxes asking at once are both inside it.
        await new Promise((r) => setTimeout(r, 20));
        return f.refresh_token === REFRESH_1
          ? json(200, { access_token: 'ghu_eli_box', expires_in: 28800, refresh_token: REFRESH_2 })
          : json(200, { error: 'bad_refresh_token' });
      }
      if (f.code === 'mallorycode1') return json(200, { access_token: 'ghu_mallory', expires_in: 28800, refresh_token: REFRESH_2 });
      // The phone's own sign-in (src/fleet/minter/github.js), not the vault's.
      if (f.code === 'phonecode12' && f.code_verifier === 'p'.repeat(64)) return json(200, { access_token: 'ghu_eli_phone', expires_in: 28800, refresh_token: PHONE_REFRESH });
      if (f.code === 'danaphone12' && f.code_verifier === 'p'.repeat(64)) return json(200, { access_token: 'ghu_dana_phone', expires_in: 28800 });
      if (f.code === 'danacode123' && f.code_verifier === 'v'.repeat(64)) return json(200, { access_token: 'ghu_dana_box', expires_in: 60, refresh_token: DANA_REFRESH });
      return f.code === 'goodcode123' && f.code_verifier === 'v'.repeat(64)
        ? json(200, { access_token: 'ghu_eli_box', expires_in: 60, refresh_token: REFRESH_1 })
        : json(200, { error: 'bad_verification_code' });
    }
    if (u.href === 'https://dash.cloudflare.com/oauth2/token') {
      const f = Object.fromEntries(new URLSearchParams(String(init.body)).entries());
      if (f.client_secret === 'cf-secret' && f.grant_type === 'refresh_token' && f.refresh_token === 'cf_refresh') {
        return json(200, { access_token: 'cf_access2', expires_in: 3600, refresh_token: 'cf_refresh2' });
      }
      return f.client_secret === 'cf-secret' && f.code === 'cfcode1234'
        ? json(200, { access_token: 'cf_access', expires_in: 3600, refresh_token: 'cf_refresh' })
        : json(400, { error: 'invalid_grant' });
    }
    // THE MINTER'S OWN KEYS, AT THE FLEET'S ADDRESS, where a box pins the one
    // it checks the vault's answers and the key list with (intent-keys.js).
    if (u.href === `https://fleet.test${KEY_PATH}`) return minterWorker.fetch(new Request(u.href), env);
    return real(url, init);
  });

  /** Set, this minter answers a box as one from before it signed its answers did: sealed, and nothing more. */
  const older = { minter: false };
  /** This minter's signing key, made the first time anything asks and kept in its own storage (worker/src/minter.js, signingKey). */
  const signingKey = async () => {
    await minterWorker.fetch(new Request(`https://fleet.test${KEY_PATH}`), env);
    return rows.get('signing:key');
  };
  /** @param {string} path @param {any} body @param {object|null} [fleet]  the fleet the coordinator names, or none */
  const call = async (path, body, fleet = null) => {
    const headers = fleet ? { [FLEET_HEADER]: JSON.stringify(fleet) } : {};
    const r = /** @type {any} */ (await (await minterWorker.fetch(new Request(`https://minter.internal${path}`, { method: 'POST', headers, body: JSON.stringify(body) }), env)).json());
    if (path === '/vault/box' && r?.ok === true && r.sealed) {
      const { epk, iv, ct } = r.sealed;
      if (older.minter) r.sealed = { epk, iv, ct };
      // THE MINTER'S SIGNATURE ON ITS ANSWER TO A BOX, STOOD IN FOR. The
      // minter's half (answerVaultBox signing what it seals) is the minter
      // layer's pull request and is not on this branch, and a box now takes
      // nothing from an answer without it. So an answer that comes back
      // unsigned is signed here exactly as that layer signs one: with this
      // minter's own signing key, over vaultBoxAnswerInput.
      //
      // LEFT IN PLACE ON PURPOSE, AND WHAT REMOVES IT. This branch is based
      // on main without the minter's change, which is pull request 1823
      // (branch claude/intelligent-cori-0sfasc-r3-minter; it carries the
      // same src/fleet/protocol/vault-answer.js, byte for byte). When 1823
      // is on main beside this, every answer arrives signed, the branch
      // below never runs, and it and `older` above become the whole of what
      // an unsigned answer is in this file: delete this `else if` then.
      else if (!r.sealed.signature) {
        const over = { host: await boxKeyHash(body.request.hostKey), at: body.request.at, reply: body.request.reply, sealed: r.sealed };
        r.sealed = { epk, iv, ct, signature: await sign(await signingKey(), await vaultBoxAnswerInput(over)) };
      }
    }
    return r;
  };

  /** Each person's phone's GitHub sign-in, finished through the minter as PhoneGitHub does it, once. @type {Map<string, string>} */
  const signedIn = new Map();
  /** @param {string} to @param {string} [email] */
  const signIn = async (to, email = ELI) => {
    const held = signedIn.get(email);
    if (held) return held;
    const reply = await newSealKey();
    const code = email === DANA ? 'danaphone12' : 'phonecode12';
    const sealed = await seal({ to, aad: GITHUB_REQUEST_AAD, payload: { v: 1, grant: 'code', code, verifier: 'p'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback', at: Date.now(), reply: reply.publicKey } });
    const r = await call('/github/token', { sealed });
    assert.equal(r.ok, true, r.text);
    const token = String((await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: GITHUB_REPLY_AAD, sealed: r.sealed })).accessToken);
    signedIn.set(email, token);
    return token;
  };
  /** A renewal through the minter, as PhoneGitHub makes one. @param {string} refreshToken */
  const renew = async (refreshToken) => {
    const reply = await newSealKey();
    const sealed = await seal({ to: deposit.publicKey, aad: GITHUB_REQUEST_AAD, payload: { v: 1, grant: 'refresh', refreshToken, at: Date.now(), reply: reply.publicKey } });
    const r = await call('/github/token', { sealed });
    assert.equal(r.ok, true, r.text);
    return String((await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: GITHUB_REPLY_AAD, sealed: r.sealed })).accessToken);
  };

  /**
   * A phone's request, sealed as the phone seals it: Eli's, or `person`'s,
   * through the fleet `fleet` names, and made for that fleet inside the seal
   * unless `sealFleet` says otherwise (null: a phone from before it named one).
   * What was sent comes back as `sent`, to be sent again.
   * @param {Record<string, unknown>} body
   * @param {{ email?: string, as?: string, at?: number, to?: string, github?: string, person?: string, admin?: boolean, fleet?: { id: string }, sealFleet?: string|null }} [o]
   */
  const phone = async (body, o = {}) => {
    const reply = await newSealKey();
    const person = o.person ?? ELI;
    const github = o.github ?? (await signIn(o.to ?? deposit.publicKey, person));
    const made = 'sealFleet' in o ? o.sealFleet : o.fleet?.id;
    const sealed = await seal({ to: o.to ?? deposit.publicKey, aad: VAULT_REQUEST_AAD, payload: { v: 1, github, email: person, at: o.at ?? Date.now(), reply: reply.publicKey, ...(made ? { fleet: made } : {}), ...body } });
    // `admin` is the coordinator's word for who administers the fleet, beside the seal.
    const sent = { sealed, email: o.as ?? o.email ?? person, ...(o.admin === undefined ? {} : { admin: o.admin }) };
    const r = await call('/vault/device', sent, o.fleet);
    if (r.ok) r.answer = await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: VAULT_REPLY_AAD, sealed: r.sealed });
    r.sent = sent;
    return r;
  };

  /** A box asking, signed with its key, with who is in the fleet beside it when `members` is given, and naming the fleet it pinned when `inFleet` is. @param {{ publicJwk: any, privateJwk: any }} keys @param {{ at?: number, tamper?: boolean, members?: unknown, accepts?: string[], fleet?: object, inFleet?: string }} [o] */
  const box = async (keys, o = {}) => {
    const reply = await newSealKey();
    const request = { v: 1, hostKey: { kty: 'EC', crv: 'P-256', x: keys.publicJwk.x, y: keys.publicJwk.y }, at: o.at ?? Date.now(), reply: reply.publicKey, ...(o.accepts ? { accepts: o.accepts } : {}), ...(o.inFleet ? { fleet: o.inFleet } : {}) };
    const signature = await sign(keys.privateJwk, signingInput('vault-box', o.tamper ? { ...request, at: request.at + 1 } : request));
    const r = await call('/vault/box', { request, signature, ...('members' in o ? { members: o.members } : {}) }, o.fleet);
    if (r.ok) r.answer = await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: VAULT_BOX_AAD, sealed: r.sealed });
    return r;
  };

  /** A box asking for the fleet's device keys, signed with its key, with who is in the fleet beside it, and naming its fleet when `inFleet` is. @param {{ publicJwk: any, privateJwk: any }} keys @param {{ members?: unknown, tamper?: boolean, fleet?: object, inFleet?: string }} [o] */
  const keysFor = async (keys, o = {}) => {
    const request = { v: 1, hostKey: { kty: 'EC', crv: 'P-256', x: keys.publicJwk.x, y: keys.publicJwk.y }, at: Date.now(), ...(o.inFleet ? { fleet: o.inFleet } : {}) };
    const signature = await sign(keys.privateJwk, signingInput('vault-keys', o.tamper ? { ...request, at: request.at + 1 } : request));
    return call('/vault/keys', { request, signature, members: o.members ?? [ELI] }, o.fleet);
  };

  /** A Claude login deposited as fleetwright-claude-login and the phones seal one, and the coordinator relays it. @param {string} github @param {string|null} claude @param {Record<string, unknown>} [extra] */
  const deposit_ = async (github, claude, extra = {}) =>
    call('/claude/deposit', { sealed: await seal({ to: deposit.publicKey, aad: DEPOSIT_AAD, payload: { v: 1, github, claude, at: Date.now(), ...extra } }), email: ELI });

  /** The coordinator's minter binding, as fleet-do.js makes it. */
  const binding = { vault: (/** @type {string} */ route, /** @type {any} */ ask) => call(`/vault/${route}`, ask), claude: (/** @type {string} */ route, /** @type {any} */ ask) => call(`/claude/${route}`, ask) };
  /** The key, as a phone looks it up at the fleet's address. */
  const lookup = async () => /** @type {any} */ (await (await minterWorker.fetch(new Request(`https://fleet.test${KEY_PATH}`), env)).json());
  /** The object starting again on the storage it had, as after an eviction. */
  const restart = () => { instance = new ClaudeLogins({ storage }, env); };
  /** The minting Worker as a coordinator's service binding reaches it (fleet-do.js, env.MINTER). */
  const service = { fetch: (/** @type {string} */ u, /** @type {any} */ i) => minterWorker.fetch(new Request(u, i), env) };
  /** The vault's object renewing a sign-in for a runner's hand-out, as claude.js asks it to. @param {string} id */
  const fresh = (id) => instance.fetch(new Request('https://logins.internal/claude/fresh', { method: 'POST', body: JSON.stringify({ id }) })).then((r) => r.json());
  return { phone, send: call, box, older, keys: keysFor, deposit: deposit_, depositKey: deposit, fresh, signIn: () => signIn(deposit.publicKey), signInAs: (/** @type {string} */ email) => signIn(deposit.publicKey, email), renew, rows, calls, binding, service, lookup, restart, restore: () => { globalThis.fetch = real; } };
}

test('a person keeps their credentials once, and only a box they approved by its key is given them', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const stranger = await generateKeyPair();

  // KEPT: a named secret, the Claude login, and GitHub by signing in.
  assert.equal((await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await m.phone({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'c'.repeat(40)}` })).ok, true);
  const signedIn = await m.phone({ op: 'connect', provider: 'github', code: 'goodcode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' });
  assert.equal(signedIn.ok, true, signedIn.text);
  assert.equal(signedIn.answer.account, 'eli');
  assert.equal((await m.phone({ op: 'connect', provider: 'cloudflare', code: 'cfcode1234', verifier: 'w'.repeat(64), redirectUri: 'https://fleet.test/oauth/cloudflare/callback' })).ok, true);

  // NOTHING YET: a box nobody approved is given nothing, and says so.
  const before = await m.box(office);
  assert.equal(before.ok, true);
  assert.deepEqual(before.answer.accounts, []);

  // APPROVED BY ITS KEY, and the fingerprint the phone shows is the one the box prints.
  const granted = await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' });
  assert.equal(granted.ok, true, granted.text);
  assert.equal(granted.answer.fingerprint, await fingerprint(office.publicJwk));

  // THE LIST NAMES, AND NEVER SHOWS A VALUE.
  const list = await m.phone({ op: 'list' });
  // AND SAYS, OUTSIDE THE SEAL, WHICH ANSWERS CHANGED SOMETHING A BOX HOLDS,
  // so the coordinator can tell the boxes to ask now: a list changed nothing.
  assert.equal(list.changed, undefined);
  assert.equal(granted.changed, true);
  assert.equal(signedIn.changed, true);
  assert.deepEqual(list.answer.items.map((/** @type {any} */ i) => i.name), ['claude', 'cloudflare', 'github', 'secret:NPM_TOKEN']);
  assert.equal(list.answer.grants.length, 1);
  assert.equal(list.answer.grants[0].label, 'office-box');
  assert.equal(list.answer.grants[0].email, ELI);
  assert.ok(!JSON.stringify(list).includes('npm_abc') && !JSON.stringify(list).includes(REFRESH_1));

  // AT REST, nothing readable.
  assert.ok(![...m.rows.values()].some((v) => JSON.stringify(v).includes('npm_abc') || JSON.stringify(v).includes(REFRESH_1)));

  // THE APPROVED BOX gets every item for that person, access tokens only.
  const given = await m.box(office);
  assert.equal(given.ok, true, given.text);
  assert.equal(given.answer.accounts.length, 1);
  const eli = given.answer.accounts[0];
  assert.equal(eli.email, ELI);
  const byName = Object.fromEntries(eli.items.map((/** @type {any} */ i) => [i.name, i.value]));
  assert.equal(byName['secret:NPM_TOKEN'], 'npm_abc');
  assert.equal(byName.cloudflare, 'cf_access');
  assert.match(byName.claude, /^sk-ant-oat01-/);
  assert.ok(byName.github.startsWith('ghu_'));
  assert.ok(!JSON.stringify(given.answer).includes(REFRESH_1) && !JSON.stringify(given.answer).includes('cf_refresh'), 'a box is never given a refresh token');

  // ANOTHER BOX, a forged signature, an old request: nothing.
  assert.deepEqual((await m.box(stranger)).answer.accounts, []);
  assert.equal((await m.box(office, { tamper: true })).error?.code, 'bad_signature');
  assert.equal((await m.box(office, { at: Date.now() - 11 * 60_000 })).error?.code, 'stale');

  // REVOKED: the box is given nothing from then on, and a replayed approval
  // older than the removal cannot put it back.
  const grantedAt = Date.now() - 1000;
  const key = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: office.publicJwk.x, y: office.publicJwk.y });
  assert.equal((await m.phone({ op: 'revoke', key })).ok, true);
  assert.deepEqual((await m.box(office)).answer.accounts, []);
  assert.equal((await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' }, { at: grantedAt })).error?.code, 'stale');
});

test('the vault signs each answer it makes to a box, over that box, that request and that sealed part, with the key a box pins', async (t) => {
  // What an outside review did: a box's request carries the key its answer is
  // sealed to in the clear, so whoever carried the request could seal an
  // answer of their own, and a box that only opened it took that for the
  // vault's. A seal says who can read; this is what says who wrote.
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const hostKey = { kty: 'EC', crv: 'P-256', x: String(office.publicJwk.x), y: String(office.publicJwk.y) };
  assert.equal((await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' })).ok, true);
  /** One request from the box, as its sidecar makes it, and the minter's answer as the coordinator is handed it. */
  const ask = async () => {
    const reply = await newSealKey();
    const request = { v: 1, hostKey, at: Date.now(), reply: reply.publicKey, accepts: ['members'] };
    const answer = await m.binding.vault('box', { request, signature: await sign(office.privateJwk, signingInput('vault-box', request)), members: [ELI] });
    return { reply, request, answer };
  };
  const { reply, request, answer } = await ask();
  assert.equal(answer.ok, true, answer.text);
  // THE KEY A BOX PINS, from the fleet's own address, and the one its key list is signed with.
  const pinned = (await m.lookup()).signing;
  const host = await boxKeyHash(hostKey);
  const over = { host, at: request.at, reply: request.reply, sealed: answer.sealed };
  assert.match(String(answer.sealed.signature), /^[A-Za-z0-9_-]{86}$/);
  assert.equal(await verify(pinned, answer.sealed.signature, await vaultBoxAnswerInput(over)), true);
  // THE BYTES, spelled out once so a box written elsewhere can be held to them.
  assert.equal(
    await vaultBoxAnswerInput(over),
    `agent-fleet/v1/vault-box-answer\n{"at":${request.at},"host":"${host}","reply":"${request.reply}","sealed":"${await sealedDigest(answer.sealed)}","v":1}`,
  );
  assert.match(await sealedDigest(answer.sealed), /^[0-9a-f]{64}$/);
  // EVERY PART OF IT COUNTS: another box, another request, another sealed part.
  // The sealed part is changed by swapping its last character for a different
  // one. Overwriting the last two with "AA" changed nothing whenever they
  // already were, about one run in a few hundred, and the check then failed
  // on a "change" that had changed nothing.
  const ct = String(answer.sealed.ct);
  const changedCt = `${ct.slice(0, -1)}${ct.endsWith('A') ? 'B' : 'A'}`;
  assert.notEqual(changedCt, ct);
  const stranger = await generateKeyPair();
  const other = await newSealKey();
  for (const [what, changed] of /** @type {Array<[string, any]>} */ ([
    ['host', { ...over, host: await boxKeyHash({ kty: 'EC', crv: 'P-256', x: String(stranger.publicJwk.x), y: String(stranger.publicJwk.y) }) }],
    ['at', { ...over, at: request.at + 1 }],
    ['reply', { ...over, reply: other.publicKey }],
    ['sealed', { ...over, sealed: { ...answer.sealed, ct: changedCt } }],
    ['sealed', { ...over, sealed: await seal({ to: request.reply, aad: VAULT_BOX_AAD, payload: { at: Date.now(), accounts: [] } }) }],
  ])) {
    assert.equal(await verify(pinned, answer.sealed.signature, await vaultBoxAnswerInput(changed)), false, `a changed ${what} still passes`);
  }
  // AN ANSWER TO ONE REQUEST IS NOT AN ANSWER TO THE NEXT, though both are this box's and both are genuine.
  const next = await ask();
  assert.equal(await verify(pinned, answer.sealed.signature, await vaultBoxAnswerInput({ host, at: next.request.at, reply: next.request.reply, sealed: answer.sealed })), false);
  // A BOX FROM BEFORE THE SIGNATURE opens what it is sent by the three strings it knows, and is given what it was.
  const inside = /** @type {any} */ (await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: VAULT_BOX_AAD, sealed: answer.sealed }));
  assert.deepEqual(inside.accounts[0].items.map((/** @type {any} */ i) => [i.name, i.value]), [['secret:NPM_TOKEN', 'npm_abc']]);
  // AND THE SENTENCE BESIDE IT says nothing of a signature while there is one.
  assert.equal(answer.text, 'This box holds credentials for 1 person.');

  // A MINTER THAT CANNOT SIGN STILL ANSWERS, and says the answer is unsigned,
  // so a box from before the check is served and one that checks knows why
  // it was not.
  const deposit = await newDepositKey();
  const rows = new Map();
  const store = { get: async (/** @type {string} */ k) => structuredClone(rows.get(k)), put: async (/** @type {string} */ k, /** @type {any} */ v) => { rows.set(k, structuredClone(v)); } };
  const bare = { depositKey: () => importDepositKey(deposit.secret), store: /** @type {any} */ (store) };
  const signed = { request, signature: await sign(office.privateJwk, signingInput('vault-box', request)) };
  const none = /** @type {any} */ (await answerVaultBox(signed, bare));
  assert.deepEqual([none.ok, none.sealed.signature], [true, undefined]);
  assert.equal(none.text, 'Nobody has approved this box to hold their credentials. This answer is not signed, because this minter holds no signing key. A box that checks the vault’s signature will not use it.');
  const broken = /** @type {any} */ (await answerVaultBox(signed, { ...bare, signingKey: async () => { throw new Error('Unexpected token \'Z\', "Zm9vYmFyc2"... is not valid JSON'); } }));
  assert.deepEqual([broken.ok, broken.sealed.signature], [true, undefined]);
  // WHY IT DOES NOT LOAD stays in the minter's log: this sentence goes to the
  // coordinator and a box's log, and an error from reading a key can quote
  // the start of the key (`JSON.parse` names the first ten characters).
  assert.equal(broken.text, 'Nobody has approved this box to hold their credentials. This answer is not signed, because its signing key does not load (the minting Worker’s log says why). A box that checks the vault’s signature will not use it.');
});

test('only the person changes their vault, and not by replaying what they sent', async (t) => {
  const m = await minter();
  t.after(m.restore);
  // The fleet account the coordinator says sent it must be the one inside the seal.
  assert.equal((await m.phone({ op: 'list' }, { as: 'mallory@example.com' })).error?.code, 'not_you');
  // A GitHub sign-in to somebody else's account is not filed under this one.
  const theirs = await m.phone({ op: 'connect', provider: 'github', code: 'mallorycode1', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' });
  assert.equal(theirs.error?.code, 'not_yours');
  // A change older than the one held is refused, so a replay cannot undo a forget.
  const at = Date.now();
  assert.equal((await m.phone({ op: 'put', name: 'secret:A', value: 'one' }, { at })).ok, true);
  assert.equal((await m.phone({ op: 'forget', name: 'secret:A' }, { at: at + 1 })).ok, true);
  assert.equal((await m.phone({ op: 'put', name: 'secret:A', value: 'one' }, { at })).error?.code, 'stale');
  // Names a vault does not keep, and values that are not values.
  assert.equal((await m.phone({ op: 'put', name: 'github', value: 'ghp_x' })).error?.code, 'bad_name');
  assert.equal((await m.phone({ op: 'put', name: 'secret:has space', value: 'x' })).error?.code, 'bad_name');
  assert.equal((await m.phone({ op: 'put', name: 'claude', value: 'not a token' })).error?.code, 'bad_token');
  assert.equal((await m.phone({ op: 'grant', hostKey: { kty: 'RSA' } })).error?.code, 'bad_key');
});

test('the GitHub token the vault hands a box opens no vault and changes no Claude login, after the box is removed', async (t) => {
  // FOUND IN AUDIT (minter/vault-identity-any-github-token). Whose vault a
  // request opened was whoever GitHub said owned the token inside it, and the
  // vault hands its GitHub token to every box it approves. So a box removed
  // from the phone, or a session on it, approved a key of its own with that
  // token and was given the whole vault again, for good.
  const m = await minter();
  t.after(m.restore);
  const claude = `sk-ant-oat01-${'c'.repeat(40)}`;
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' });
  await m.phone({ op: 'put', name: 'claude', value: claude });
  assert.equal((await m.phone({ op: 'connect', provider: 'github', code: 'goodcode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' })).ok, true);
  const removed = await generateKeyPair();
  await m.phone({ op: 'grant', hostKey: removed.publicJwk, label: 'old-box' });
  const handed = (await m.box(removed)).answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'github').value;
  assert.equal((await m.phone({ op: 'revoke', key: await boxKeyHash({ kty: 'EC', crv: 'P-256', x: removed.publicJwk.x, y: removed.publicJwk.y }) })).ok, true);

  // ANOTHER MEMBER, and the person's own fleet account, sealing that token.
  const planted = await generateKeyPair();
  for (const as of ['mallory@example.com', ELI]) {
    const r = await m.phone({ op: 'grant', hostKey: planted.publicJwk, label: 'planted', email: as }, { github: handed, as });
    assert.equal(r.error?.code, 'not_a_device', r.text);
  }
  // A token of the person's from another app opens nothing either.
  assert.equal((await m.phone({ op: 'list' }, { github: 'gho_eli_other_app' })).error?.code, 'not_a_device');
  assert.deepEqual((await m.box(planted)).answer.accounts, [], 'no key was approved');
  assert.deepEqual((await m.phone({ op: 'list' })).answer.grants, []);

  // NOR THE CLAUDE LOGIN: not replaced, not forgotten.
  assert.equal((await m.deposit(handed, null)).error?.code, 'not_a_device');
  assert.equal((await m.deposit(handed, `sk-ant-oat01-${'m'.repeat(40)}`)).error?.code, 'not_a_device');
  assert.ok((await m.phone({ op: 'list' })).answer.items.some((/** @type {any} */ i) => i.name === 'claude'));
  // The phone's own sign-in still deposits, and its renewal is still the phone's.
  assert.equal((await m.deposit(await m.signIn(), claude)).ok, true);
  assert.equal((await m.phone({ op: 'list' }, { github: await m.renew(PHONE_REFRESH) })).ok, true);
  // A refresh token kept anywhere else still renews here, into no device's token.
  assert.equal((await m.phone({ op: 'list' }, { github: await m.renew(COORDINATOR_REFRESH) })).error?.code, 'not_a_device');
});

test('a box finishing somebody’s GitHub sign-in cannot make it their device, before an eviction or after (G11)', async (t) => {
  // FOUND IN THE EIGHTH AUDIT. A box holding the client secret mints its own
  // PKCE verifier for a person's Connect and is handed the code to finish
  // with. One of the operator's boxes, where everybody's connects can be
  // placed, sealed that code and its verifier to the minter as a phone's
  // sign-in instead, with a fleet credential of its own, and the minter
  // recorded it as the person's device: from there it approved a key of its
  // own against their vault.
  const m = await minter();
  t.after(m.restore);
  const OPS = 'ops@example.com';
  const ORIGIN = 'https://fleet.test';
  const rows = new Map();
  const state = {
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => rows.set(k, JSON.parse(JSON.stringify(v))),
    },
    blockConcurrencyWhile: (/** @type {() => any} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
  };
  const env = { FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'gh-secret', MINTER: m.service };
  const fleet = new Fleet(/** @type {any} */ (state), /** @type {any} */ (env));
  await new Promise((r) => setTimeout(r, 10)); // its own restore, first

  // Eli connects GitHub on the operator's box, which offered its challenge.
  const offered = fleet.core.offerOauth({ ok: true, connections: { catalogue: [{ provider: 'github', codeChallenge: 'c'.repeat(43) }] } }, 'ops-box', ELI, ORIGIN);
  const flowState = new URL(offered.connections.catalogue[0].url).searchParams.get('state');
  /** @type {any[]} */
  const handed = [];
  fleet.core.dispatch = /** @type {any} */ (async (/** @type {any} */ intent) => { handed.push(intent); return { ok: true, text: 'Connected GitHub.' }; });
  assert.equal((await fleet.core.finishGithubAuthorization({ code: 'goodcode123', state: flowState, origin: ORIGIN, requester: { email: ELI } })).ok, true);
  assert.equal(handed[0]?.verb, 'exchange');

  // The box, with the code it was handed and the verifier it minted, as
  // somebody else's fleet account.
  const key = String((await m.lookup()).key);
  /** @param {any} core @param {string} code @param {string} verifier @param {string} as */
  const deviceSignIn = async (core, code, verifier, as) => {
    const reply = await newSealKey();
    const sealed = await seal({ to: key, aad: GITHUB_REQUEST_AAD, payload: { v: 1, grant: 'code', code, verifier, redirectUri: `${ORIGIN}/oauth/github/callback`, at: Date.now(), reply: reply.publicKey } });
    return /** @type {any} */ (await core.githubDeviceToken({ email: as }, { sealed }));
  };
  const now = await deviceSignIn(fleet.core, handed[0].params.code, 'v'.repeat(64), OPS);
  assert.equal(now.error?.code, 'box_sign_in', now.text);

  // AND AFTER AN EVICTION, which the box can simply wait for: constructed
  // over the same storage, as the object is.
  await new Promise((r) => setImmediate(r));
  const after = new Fleet(/** @type {any} */ (state), /** @type {any} */ (env));
  await new Promise((r) => setTimeout(r, 10));
  const later = await deviceSignIn(after.core, handed[0].params.code, 'v'.repeat(64), OPS);
  assert.equal(later.error?.code, 'box_sign_in', later.text);

  // A phone's own sign-in still finishes, through the same coordinator.
  const own = await deviceSignIn(after.core, 'phonecode12', 'p'.repeat(64), ELI);
  assert.equal(own.ok, true, own.text);
});

test('a sign-in recorded before G11 was closed is no device’s, nor is its renewal, until the phone signs in again (G11)', async (t) => {
  // A record holds token hashes and nothing about which flow made them, so one
  // a box forged before the fix cannot be told from a phone's. Every record
  // from before is ended instead; the vault itself is not touched.
  const m = await minter();
  t.after(m.restore);
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' });
  const kept = await generateKeyPair();
  assert.equal((await m.phone({ op: 'grant', hostKey: kept.publicJwk, label: 'eli-box' })).ok, true);
  const phoneToken = await m.signIn();

  // The record as it was written before the epoch: the same, unmarked.
  const { v: _epoch, ...before } = m.rows.get('signin:42');
  m.rows.set('signin:42', before);
  const refused = await m.phone({ op: 'list' }, { github: phoneToken });
  assert.equal(refused.error?.code, 'not_a_device');
  const deposit = await m.deposit(phoneToken, `sk-ant-oat01-${'m'.repeat(40)}`);
  assert.equal(deposit.error?.code, 'not_a_device');
  // SAYING WHAT TO DO, AND WHERE. Both phones show this sentence under
  // You › GitHub when listing their key is refused, so it names the place
  // the sign-out is: it said "under Runners", a heading that is gone.
  for (const r of [refused, deposit]) assert.match(r.text, /sign out of GitHub under You › GitHub on this phone and sign in again\.$/);
  // Renewing its refresh token still renews, into no device's token.
  assert.equal((await m.phone({ op: 'list' }, { github: await m.renew(PHONE_REFRESH) })).error?.code, 'not_a_device');

  // The phone signs in once more, and is a device again.
  const reply = await newSealKey();
  const key = String((await m.lookup()).key);
  const sealed = await seal({ to: key, aad: GITHUB_REQUEST_AAD, payload: { v: 1, grant: 'code', code: 'phonecode12', verifier: 'p'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback', at: Date.now(), reply: reply.publicKey } });
  const fresh = /** @type {any} */ (await (await m.service.fetch('https://minter.internal/github/token', { method: 'POST', body: JSON.stringify({ sealed }) })).json());
  assert.equal(fresh.ok, true, fresh.text);
  const again = String((await open({ privateKey: reply.privateKey, publicKey: reply.publicKey, aad: GITHUB_REPLY_AAD, sealed: fresh.sealed })).accessToken);
  const listed = await m.phone({ op: 'list' }, { github: again });
  assert.equal(listed.ok, true, listed.text);

  // And nothing in the vault moved: the item, the approval, and what the box is given.
  assert.deepEqual(listed.answer.items.map((/** @type {any} */ i) => i.name), ['secret:NPM_TOKEN']);
  assert.deepEqual(listed.answer.grants.map((/** @type {any} */ g) => g.label), ['eli-box']);
  assert.deepEqual((await m.box(kept)).answer.accounts[0].items.map((/** @type {any} */ i) => i.value), ['npm_abc']);
});

test('two boxes asking at once renew one refresh token once', async (t) => {
  const m = await minter();
  t.after(m.restore);
  // The sign-in's token lasts a minute, so the first ask renews it.
  assert.equal((await m.phone({ op: 'connect', provider: 'github', code: 'goodcode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' })).ok, true);
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  await m.phone({ op: 'grant', hostKey: a.publicJwk, label: 'a' });
  await m.phone({ op: 'grant', hostKey: b.publicJwk, label: 'b' });
  const [one, two] = await Promise.all([m.box(a), m.box(b)]);
  assert.equal(m.calls.refresh, 1, 'one rotation, however many boxes asked');
  for (const r of [one, two]) {
    const github = r.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'github');
    assert.equal(github.value, 'ghu_eli_box');
    assert.ok(github.expiresAt > Date.now() + 60 * 60_000);
  }
  // And the rotated refresh token is what is kept: asking again renews nothing.
  await m.box(a);
  assert.equal(m.calls.refresh, 1);
});

test('a box is given nothing of somebody the fleet has removed, and nothing of theirs is renewed', async (t) => {
  // FOUND IN THE EIGHTH AUDIT (r8-leads-1). A removal is the coordinator's,
  // and the minter never heard of one: every box Dana had approved went on
  // being given her sign-ins and her Claude login, GitHub renewed here on
  // each ask, for as long as her refresh token lasted. The coordinator now
  // lists who is in the fleet beside each box's request (core.js,
  // #onHostVault), and the minter holds a grant to it.
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const dana = { person: DANA };
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_eli' });
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' });
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_dana' }, dana);
  await m.phone({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}` }, dana);
  assert.equal((await m.phone({ op: 'connect', provider: 'github', code: 'danacode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' }, dana)).ok, true);
  assert.equal((await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' }, dana)).ok, true);
  const whose = (/** @type {any} */ r) => r.answer.accounts.map((/** @type {any} */ a) => a.email).sort();

  // DANA REMOVED: Eli's items come, none of Dana's, and her GitHub sign-in, a
  // minute from running out, is not renewed for a box that will not get it.
  const removed = await m.box(office, { members: ['boss@example.com', ELI] });
  assert.equal(removed.ok, true, removed.text);
  assert.deepEqual(whose(removed), [ELI]);
  assert.equal(removed.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'secret:NPM_TOKEN')?.value, 'npm_eli');
  assert.ok(!/npm_dana|sk-ant-oat01-d|ghu_dana/.test(JSON.stringify(removed.answer)), 'something of Dana’s was handed to the box');
  assert.equal(m.calls.dana, 0, 'a removed person’s refresh token was rotated');

  // STILL IN THE FLEET: given, and renewed, so the zero above is a renewal skipped.
  assert.deepEqual(whose(await m.box(office, { members: ['boss@example.com', DANA, ELI] })), [DANA, ELI]);
  assert.equal(m.calls.dana, 1);

  // A COORDINATOR FROM BEFORE THE LIST says nothing, and every grant counts as it did.
  assert.deepEqual(whose(await m.box(office)), [DANA, ELI]);
  // A list that is not one is refused, never read as no list at all.
  for (const members of [DANA, Array(513).fill(ELI)]) {
    assert.equal((await m.box(office, { members })).error?.code, 'bad_params');
  }
});

test('a minter nobody gave a key makes its own once, and a phone finds it at the fleet address', async (t) => {
  // No operator step: the first ask makes the key, every later ask, from any
  // route and after the object restarts, gets that same key, and what a phone
  // seals to the looked-up key the vault opens.
  const m = await minter({ FLEETWRIGHT_MINTER_DEPOSIT_KEY: '' });
  t.after(m.restore);
  const [a, b] = await Promise.all([m.lookup(), m.lookup()]);
  assert.equal(a.ok, true, a.text);
  assert.equal(b.key, a.key, 'two first asks at once made two keys');
  // The two public keys, and `fleets`: that it takes a box naming its fleet (protocol 29).
  assert.deepEqual(Object.keys(a).sort(), ['fleets', 'key', 'ok', 'signing', 'v'], 'the public answer says nothing but the two public keys and what it takes');
  assert.equal(a.fleets, true);
  assert.equal(a.signing.d, undefined, 'the signing key’s private half left the minter');
  m.restart();
  assert.equal((await m.lookup()).key, a.key, 'the key did not survive the object starting again');
  const kept = await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' }, { to: a.key });
  assert.equal(kept.ok, true, kept.text);
  assert.deepEqual((await m.phone({ op: 'list' }, { to: a.key })).answer.items.map((/** @type {any} */ i) => i.name), ['secret:NPM_TOKEN']);
});

test('the one public path answers a key and nothing else, and a minter with no storage says it has none', async () => {
  const env = { FLEETWRIGHT_MINTER_DEPOSIT_KEY: '' };
  const r = await minterWorker.fetch(new Request(`https://fleet.test${KEY_PATH}`), env);
  assert.equal(r.status, 503);
  assert.equal((/** @type {any} */ (await r.json())).error?.code, 'no_deposit_key');
  // Every other way in is still only what the coordinator's binding sends.
  for (const req of [new Request('https://fleet.test/vault/box'), new Request(`https://fleet.test${KEY_PATH}`, { method: 'POST', body: '{}' })]) {
    assert.equal((await minterWorker.fetch(req, env)).status, 404, `${req.method} ${new URL(req.url).pathname}`);
  }
});

test('a box asks for its vault through the coordinator, and its sessions use what it was given', async (t) => {
  const m = await minter();
  t.after(m.restore);
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' });
  await m.phone({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'c'.repeat(40)}` });
  await m.phone({ op: 'connect', provider: 'cloudflare', code: 'cfcode1234', verifier: 'w'.repeat(64), redirectUri: 'https://fleet.test/oauth/cloudflare/callback' });
  // A POOL'S TOKEN, which a box holds in memory and never writes down.
  await m.phone({ op: 'put', name: 'hypervisor:xo.invalid', value: JSON.stringify({ v: 1, address: 'xo.invalid', pin: 'a'.repeat(64), token: 'xo-limited-token', resourceSet: 'set-1' }) });
  const keys = await generateKeyPair();
  await m.phone({ op: 'grant', hostKey: keys.publicJwk, label: 'office-box' });

  // The coordinator, with this box enrolled under that key, and Eli in the
  // fleet: the minter serves a grant only to a box of somebody who is.
  const core = new CoordinatorCore({ minter: /** @type {any} */ (m.binding) });
  await core.issueClient({ email: ELI }, 'phone');
  const hostId = 'office-box';
  assert.equal((await core.hostIds.enrol({ hostId, publicJwk: keys.publicJwk, enrolledBy: ELI })).ok, true);

  // The box's own fleetwright, over its real loopback API.
  const stateDir = mkdtempSync(join(tmpdir(), 'fw-vault-hub-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: hostId, workdir: join(stateDir, 'work'), maxSessions: 1, sandbox: false, claudeBin: 'claude', remoteControl: false, skipPermissions: false });
  const hubToken = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions: /** @type {any} */ ({ list: () => [], running: () => [] }), login: /** @type {any} */ ({}), token: hubToken });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;

  /** @param {any} vaultKey */
  const sidecarWith = (vaultKey) => {
    const sidecar = new Sidecar({
      hub: new HubClient({ baseUrl: `http://127.0.0.1:${port}`, token: hubToken }),
      transport: /** @type {any} */ ({
        origin: 'https://fleet.test',
        onMessage() {},
        start: async () => true,
        stop: async () => {},
        send: (/** @type {any} */ frame) => {
          void core.onHostMessage(hostId, frame);
          return true;
        },
      }),
      hostId,
      watch: false,
      healthIntervalMs: 0,
      renewIntervalMs: 0,
      vaultIntervalMs: 0,
      vaultKey,
    });
    core.registry.connect(hostId, (/** @type {any} */ frame) => void sidecar.handle(frame), {});
    return sidecar;
  };
  const sidecar = sidecarWith({ publicJwk: keys.publicJwk, sign: (/** @type {string} */ msg) => sign(keys.privateJwk, msg) });
  const next = await sidecar.syncVault();
  assert.ok(next >= 60_000 && next <= 10 * 60_000, `the next ask is due within ten minutes, not ${next}`);

  // HELD WHERE THE READERS LOOK, privately.
  assert.equal(vaultSecret(cfg, ELI, 'NPM_TOKEN'), 'npm_abc');
  assert.equal(vaultEnvFor(cfg, ELI).CLOUDFLARE_API_TOKEN, 'cf_access');
  assert.ok(Number(vaultExpiryFor(cfg, ELI, 'cloudflare')) > Date.now());
  assert.equal(statSync(join(stateDir, 'vault', `${ELI}.json`)).mode & 0o777, 0o600);
  assert.equal(statSync(join(stateDir, 'vault')).mode & 0o777, 0o700);
  assert.ok(!readFileSync(join(stateDir, 'vault', `${ELI}.json`), 'utf8').includes('cf_refresh'), 'a box holds no refresh token');
  // THE POOL'S TOKEN went to this process and not to the hub's files, and
  // the box says it holds that pool (never the token) in its health.
  assert.ok(!readFileSync(join(stateDir, 'vault', `${ELI}.json`), 'utf8').includes('xo-limited-token'), 'a pool token is never written down');
  assert.equal([...sidecar.pools.held.values()][0]?.record.token, 'xo-limited-token');
  const health = await sidecar.health();
  assert.deepEqual(health.xo.map((/** @type {any} */ e) => [e.address, e.owner]), [['xo.invalid', ELI]]);
  assert.ok(!JSON.stringify(health).includes('xo-limited-token'));

  // A SESSION ON THIS PERMANENT BOX, with nothing linked here, runs on the
  // vault's Claude login, read at exec time and never in the command line;
  // a sandboxed one is seeded with it.
  const auth = runnerAuthFor(cfg, ELI, {});
  assert.equal(auth?.kind, 'token');
  const command = buildCommand(cfg, { name: 'one', runnerAuth: auth });
  assert.match(command, /unset ANTHROPIC_API_KEY; CLAUDE_CODE_OAUTH_TOKEN="\$\(cat '[^']+\.claude'\)"/);
  assert.ok(!command.includes('sk-ant-oat01'));
  assert.equal(pickCredentialSource(cfg, `fleet:${ELI}`).tokenFile, vaultClaudeFile(cfg, ELI));
  // …and somebody who approved nothing gets none of it.
  assert.equal(runnerAuthFor(cfg, 'bob@example.com', {}), null);
  assert.deepEqual(vaultEnvFor(cfg, 'bob@example.com'), {});

  // REMOVED FROM THE PHONE, forgotten on the next pass.
  const key = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: keys.publicJwk.x, y: keys.publicJwk.y });
  assert.equal((await m.phone({ op: 'revoke', key })).ok, true);
  await sidecar.syncVault();
  assert.equal(vaultSecret(cfg, ELI, 'NPM_TOKEN'), null);
  assert.equal(vaultClaudeFile(cfg, ELI), null);
  assert.equal(sidecar.pools.held.size, 0, 'and the pool is no longer held');
  assert.ok(!existsSync(join(stateDir, 'vault', `${ELI}.json`)));

  // A BOX PRESENTING ANOTHER KEY is refused by the coordinator before the minter.
  const other = await generateKeyPair();
  await m.phone({ op: 'grant', hostKey: other.publicJwk, label: 'impostor' });
  const impostor = sidecarWith({ publicJwk: other.publicJwk, sign: (/** @type {string} */ msg) => sign(other.privateJwk, msg) });
  await impostor.syncVault();
  assert.equal(vaultSecret(cfg, ELI, 'NPM_TOKEN'), null);

  // AND THE PERSON'S OWN VAULT REQUESTS go through the coordinator too, with who sent them beside.
  const relayed = await core.vaultDevice({ email: 'mallory@example.com' }, { sealed: { epk: 'x', iv: 'y', ct: 'z' } });
  assert.equal(relayed.ok, false);
  assert.equal((await core.vaultDevice(null, { sealed: {} })).error?.code, 'not_signed_in');
});

test('removing somebody from the fleet ends what their vault gives the fleet’s boxes, and signing in again brings it back', async (t) => {
  // FOUND IN THE EIGHTH AUDIT (r8-leads-1). Removing Dana asked the fleet's
  // boxes to unlink her sign-ins, which reaches a box's own links: the next
  // vault ask, every ten minutes, wrote her vault's copies back.
  const m = await minter();
  t.after(m.restore);
  const keys = await generateKeyPair();
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_eli' });
  await m.phone({ op: 'grant', hostKey: keys.publicJwk, label: 'ops-box' });
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_dana' }, { person: DANA });
  await m.phone({ op: 'grant', hostKey: keys.publicJwk, label: 'ops-box' }, { person: DANA });

  const core = new CoordinatorCore({ minter: /** @type {any} */ (m.binding) });
  await core.issueClient({ email: 'boss@example.com' }, 'phone');
  await core.issueClient({ email: ELI }, 'phone');
  const danaPhone = /** @type {any} */ (await core.issueClient({ email: DANA }, 'phone'));
  await core.hostIds.enrol({ hostId: 'ops-box', publicJwk: keys.publicJwk, enrolledBy: 'boss@example.com' });
  /** @type {any[]} */
  const handed = [];
  const sidecar = new Sidecar({
    hub: /** @type {any} */ ({
      vault: async (/** @type {any} */ b) => { handed.push(b); return { ok: true, text: 'held' }; },
      // Removing Dana asks the box to forget her too (forget-person.test.js
      // has that end to end). Answered here, or the coordinator waits out the
      // whole intent timeout for it and this file takes five minutes to exit.
      forgetPerson: async () => ({ ok: true, text: 'forgotten', forgot: { sessions: 0, claude: false, providers: [], vault: false, login: false } }),
    }),
    transport: /** @type {any} */ ({ origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {}, send: (/** @type {any} */ f) => { void core.onHostMessage('ops-box', f); return true; } }),
    hostId: 'ops-box',
    watch: false,
    healthIntervalMs: 0,
    renewIntervalMs: 0,
    vaultIntervalMs: 600_000,
    vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ msg) => sign(keys.privateJwk, msg) },
  });
  core.registry.connect('ops-box', (/** @type {any} */ f) => {
    void sidecar.handle(f).then((reply) => { if (reply?.kind === 'reply') void core.onHostMessage('ops-box', reply); });
  }, {});
  const held = async () => {
    await sidecar.syncVault();
    return handed.at(-1).accounts.map((/** @type {any} */ a) => a.email).sort();
  };

  assert.deepEqual(await held(), [DANA, ELI]);
  core.revokeClient(danaPhone.client.id);
  assert.deepEqual(await held(), [ELI], 'the box was handed Dana’s vault after she was removed');
  // NOT DELETED: signed in again, she is served again, with nothing to approve twice.
  await core.issueClient({ email: DANA }, 'phone');
  assert.deepEqual(await held(), [DANA, ELI]);
});

test('a box told somebody’s vault changed asks the vault in a moment, not at its next ten minutes', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const keys = await generateKeyPair();
  await m.phone({ op: 'grant', hostKey: keys.publicJwk, label: 'ops-box' });
  const core = new CoordinatorCore({ minter: /** @type {any} */ (m.binding) });
  await core.issueClient({ email: ELI }, 'phone');
  await core.hostIds.enrol({ hostId: 'ops-box', publicJwk: keys.publicJwk, enrolledBy: ELI });
  /** @param {any} vaultKey @param {any[]} handed */
  const box = (vaultKey, handed) => new Sidecar({
    hub: /** @type {any} */ ({ vault: async (/** @type {any} */ b) => { handed.push(b); return { ok: true, text: 'held' }; } }),
    transport: /** @type {any} */ ({ origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {}, send: (/** @type {any} */ f) => { void core.onHostMessage('ops-box', f); return true; } }),
    hostId: 'ops-box',
    watch: false,
    healthIntervalMs: 0,
    renewIntervalMs: 0,
    vaultIntervalMs: 600_000,
    vaultKey,
  });
  /** @type {any[]} */
  const handed = [];
  const sidecar = box({ publicJwk: keys.publicJwk, sign: (/** @type {string} */ msg) => sign(keys.privateJwk, msg) }, handed);
  core.registry.connect('ops-box', (/** @type {any} */ f) => {
    void sidecar.handle(f).then((reply) => { if (reply?.kind === 'reply') void core.onHostMessage('ops-box', reply); });
  }, {});
  /** @type {any[]} */
  const unkeyed = [];
  const noVault = box(undefined, unkeyed);
  t.after(() => Promise.all([sidecar.stop(), noVault.stop()]));

  await sidecar.syncVault();
  assert.ok(!JSON.stringify(handed).includes('npm_now'));
  await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_now' });
  // THE FRAME AS THE COORDINATOR SENDS IT (core.js, #vaultChanged), with no reply.
  assert.deepEqual(await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'vault-changed' }), { kind: 'none' });
  assert.deepEqual(await noVault.handle({ v: PROTOCOL_VERSION, kind: 'vault-changed' }), { kind: 'none' });
  await new Promise((r) => setTimeout(r, VAULT_CHANGED_ASK_MS + 600));
  assert.ok(JSON.stringify(handed.at(-1)).includes('npm_now'), 'asked within a moment, not at the next ten minutes');
  assert.equal(unkeyed.length, 0, 'a box with no vault key asks nothing');
});

test('a vault change tells every permanent box to ask the vault now, and a list tells none', () => {
  // SEEN ON vnic-runner-oci: a Claude login forgotten and kept again at 18:19
  // reached the box at its next ten-minute ask, 18:29.
  const minterSays = { changed: true };
  const core = new CoordinatorCore({
    minter: /** @type {any} */ ({
      vault: async () => ({ ok: true, sealed: { epk: 'e', iv: 'i', ct: 'c' }, text: 'done', ...minterSays }),
      claude: async () => ({ ok: true, login: 'eli', text: 'kept' }),
    }),
  });
  /** @type {Record<string, any[]>} */
  const sent = { office: [], runner: [] };
  core.registry.connect('office', (/** @type {any} */ f) => sent.office.push(f), {});
  core.registry.connect('runner', (/** @type {any} */ f) => sent.runner.push(f), { ephemeral: true, owner: ELI });
  const asked = (/** @type {any[]} */ frames) => frames.filter((f) => f.kind === 'vault-changed').length;
  return (async () => {
    await core.vaultDevice({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } });
    assert.equal(asked(sent.office), 1);
    assert.equal(asked(sent.runner), 0, 'a runner asks for its owner’s login on its own clock');
    delete minterSays.changed;
    await core.vaultDevice({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } });
    assert.equal(asked(sent.office), 1, 'a list changed nothing');
    // A CLAUDE LOGIN DEPOSITED, the phones' other route to the same row.
    await core.depositClaudeLogin({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } });
    assert.equal(asked(sent.office), 2);
  })();
});

test('the coordinator refuses what it should before the minter is asked, and says why', async () => {
  // A DEVICE: not signed in, not sealed, no minter, too many, and a minter that is down.
  const none = new CoordinatorCore({});
  assert.equal((await none.vaultDevice({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } })).error?.code, 'no_minter');
  assert.equal((await none.vaultDevice({ email: ELI }, {})).error?.code, 'bad_params');
  const down = new CoordinatorCore({ minter: /** @type {any} */ ({ vault: async () => { throw new Error('connection reset'); } }) });
  assert.equal((await down.vaultDevice({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } })).error?.code, 'minter_unreachable');
  const busy = new CoordinatorCore({ minter: /** @type {any} */ ({ vault: async () => ({ ok: false, error: { code: 'stale' }, text: 'old' }) }) });
  let last;
  for (let i = 0; i < 31; i += 1) last = await busy.vaultDevice({ email: ELI }, { sealed: { epk: 'a', iv: 'b', ct: 'c' } });
  assert.equal(last?.error?.code, 'too_many');
  assert.ok(busy.events.some((e) => e.event === 'vault.refused' && e.actor === ELI));

  // CLOUDFLARE for a device: what it needs to open the page, never the secret,
  // and the callback hands a device's code back to the app and exchanges nothing.
  const cf = new CoordinatorCore({ cloudflareOauth: { clientId: 'cf-client', clientSecret: 'cf-secret', scopes: 'account-settings.read offline_access' } });
  const start = cf.cloudflareDeviceStart('https://fleet.test');
  assert.deepEqual(start, { ok: true, clientId: 'cf-client', redirectUri: 'https://fleet.test/oauth/cloudflare/callback', authorizeUrl: 'https://dash.cloudflare.com/oauth2/auth', scopes: 'account-settings.read offline_access', statePrefix: 'd.' });
  assert.ok(!JSON.stringify(start).includes('cf-secret'));
  assert.equal(new CoordinatorCore({}).cloudflareDeviceStart('https://fleet.test').error?.code, 'not_configured');
  const state = `d.${'s'.repeat(32)}`;
  const back = cf.cloudflareCallback({ code: 'ory_ac_abc.def-ghi', state });
  assert.equal(back.device, `fleetwright://cloudflare?code=ory_ac_abc.def-ghi&state=${state}`);
  assert.equal(cf.cloudflareCallback({ code: '"><x', state }).ok, false);

  // A BOX: no id, the wrong shape, a key it did not enrol with, no minter, and too many.
  const keys = await generateKeyPair();
  const request = { v: 1, hostKey: { kty: 'EC', crv: 'P-256', x: keys.publicJwk.x, y: keys.publicJwk.y }, at: Date.now(), reply: 'r'.repeat(87) };
  /** @param {CoordinatorCore} core @param {any} frame */
  const ask = async (core, frame) => {
    /** @type {any[]} */
    const sent = [];
    core.registry.connect('box', (/** @type {any} */ f) => sent.push(f), {});
    await core.onHostMessage('box', { v: 6, kind: 'vault', ...frame });
    return sent.find((f) => f.kind === 'minted');
  };
  const noMinter = new CoordinatorCore({});
  await noMinter.hostIds.enrol({ hostId: 'box', publicJwk: keys.publicJwk });
  assert.equal(await ask(noMinter, { request, signature: 's'.repeat(80) }), undefined, 'no id, no answer');
  assert.equal((await ask(noMinter, { id: 'vault-1234567890', request: 'nope', signature: '' }))?.error?.code, 'bad_params');
  assert.equal((await ask(noMinter, { id: 'vault-1234567890', request, signature: 's'.repeat(80) }))?.error?.code, 'no_minter');
  const other = await generateKeyPair();
  const elsewhere = { ...request, hostKey: { kty: 'EC', crv: 'P-256', x: other.publicJwk.x, y: other.publicJwk.y } };
  assert.equal((await ask(noMinter, { id: 'vault-1234567890', request: elsewhere, signature: 's'.repeat(80) }))?.error?.code, 'not_this_box');
  const flooded = new CoordinatorCore({ minter: /** @type {any} */ ({ vault: async () => ({ ok: true, sealed: {}, text: '' }) }) });
  await flooded.hostIds.enrol({ hostId: 'box', publicJwk: keys.publicJwk });
  let answer;
  for (let i = 0; i < 13; i += 1) answer = await ask(flooded, { id: `vault-12345678${i}`, request, signature: 's'.repeat(80) });
  assert.equal(answer?.error?.code, 'too_many');
});

/**
 * A vault stood in for by its signing key alone, for a test that answers a
 * box's request itself: the key at the fleet's address, where a box pins it
 * (intent-keys.js), and an answer sealed and signed as the minter signs one
 * (vault.js, answerVaultBox; protocol/vault-answer.js).
 *
 * @param {import('node:test').TestContext} t
 */
async function standInVault(t) {
  const signing = await generateKeyPair();
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) =>
    (String(url) === `https://fleet.test${KEY_PATH}` ? json(200, { signing: { kty: 'EC', crv: 'P-256', x: signing.publicJwk.x, y: signing.publicJwk.y } }) : real(url, init)));
  t.after(() => { globalThis.fetch = real; });
  /** The `minted` frame for one request. @param {any} frame  the box's `vault` frame @param {any} payload @param {{ by?: any, unsigned?: boolean }} [o]  another key to sign with, or no signature */
  const answer = async (frame, payload, o = {}) => {
    const sealed = await seal({ to: frame.request.reply, aad: VAULT_BOX_AAD, payload });
    if (o.unsigned) return { kind: 'minted', id: frame.id, ok: true, sealed };
    const over = { host: await boxKeyHash(frame.request.hostKey), at: frame.request.at, reply: frame.request.reply, sealed };
    return { kind: 'minted', id: frame.id, ok: true, sealed: { ...sealed, signature: await sign((o.by ?? signing).privateJwk, await vaultBoxAnswerInput(over)) } };
  };
  return { signing, answer };
}

test('every box holding a Claude token asks for the next one at the minute the minter renews it', async (t) => {
  // RENEWING REVOKES THE TOKEN EVERY HOLDER HAS, so a box that asked only on
  // its own ten-minute clock went on sending a revoked one after another box
  // had renewed it, and a session there stopped with "Please run /login".
  // Every holder has the same expiry, so the ask is timed from it.
  const keys = await generateKeyPair();
  const vault = await standInVault(t);
  /** @param {number} left  how long the token the vault gives has */
  const nextAsk = async (left) => {
    /** @type {Sidecar} */
    let box;
    box = new Sidecar({
      hub: /** @type {any} */ ({ vault: async () => ({ ok: true, text: 'held' }) }),
      transport: /** @type {any} */ ({
        origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {},
        send: (/** @type {any} */ f) => {
          // Its vault request and nothing else: a box that can reach the minter's key also asks for the key list.
          if (f.kind !== 'vault') return true;
          const payload = { accounts: [{ email: ELI, items: [{ name: 'claude', value: 'sk-ant-oat01-held', expiresAt: Date.now() + left }], problems: [] }] };
          void vault.answer(f, payload).then((minted) => box.handle(minted));
          return true;
        },
      }),
      hostId: 'box', watch: false, healthIntervalMs: 0, renewIntervalMs: 0, vaultIntervalMs: 600_000, mintTimeoutMs: 2_000,
      vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) },
    });
    return box.syncVault();
  };
  const near = (/** @type {number} */ got, /** @type {number} */ want) => assert.ok(Math.abs(got - want) < 5_000, `asked in ${got}ms, not ${want}ms`);
  // Hours left: the usual ten minutes.
  assert.equal(await nextAsk(8 * 3_600_000), 600_000);
  // Thirty-five minutes left: a minute inside the half hour the minter renews
  // in, which is when every other box holding it asks too.
  near(await nextAsk(35 * 60_000), 6 * 60_000);
  // Just past that minute and not renewed (a clock that disagrees, a box that
  // renewed first): again in a minute.
  assert.equal(await nextAsk(28 * 60_000), 60_000);
  // Well inside it, renewing has failed: ten minutes before it runs out, as before.
  near(await nextAsk(22 * 60_000), 600_000);
  near(await nextAsk(15 * 60_000), 5 * 60_000);
});

test('a box keeps what it holds through a blip, and forgets it on an answer that says to', async (t) => {
  const keys = await generateKeyPair();
  const vault = await standInVault(t);
  /** @type {any[]} */
  const handed = [];
  /** What each box wrote in its log. @type {string[]} */
  const logged = [];
  const logger = { info: (/** @type {string} */ l) => logged.push(l), warn: (/** @type {string} */ l) => logged.push(l), error() {}, debug() {} };
  /** @param {(frame: any) => any} send @param {any} [vaultKey] */
  const sidecar = (send, vaultKey) => {
    const s = new Sidecar({
      logger,
      hub: /** @type {any} */ ({ vault: async (/** @type {any} */ b) => { handed.push(b); return { ok: true, text: 'held' }; } }),
      // Its vault request and nothing else: a box that can reach the minter's key also asks for the key list.
      transport: /** @type {any} */ ({ origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {}, send: (/** @type {any} */ f) => (f.kind === 'vault' ? send(f) : true) }),
      hostId: 'box',
      watch: false,
      healthIntervalMs: 0,
      renewIntervalMs: 0,
      vaultIntervalMs: 600_000,
      mintTimeoutMs: 50,
      vaultKey: vaultKey ?? { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) },
    });
    return s;
  };
  // Not connected, no answer, an answer that does not open, a key that will not sign: all kept.
  assert.equal(await sidecar(() => false).syncVault(), 600_000);
  assert.equal(await sidecar(() => true).syncVault(), 600_000);
  /** @type {Sidecar} */
  let garbled;
  garbled = sidecar((f) => { queueMicrotask(() => void garbled.handle({ kind: 'minted', id: f.id, ok: true, sealed: { epk: 'a', iv: 'b', ct: 'c' } })); return true; });
  await garbled.syncVault();
  await sidecar(() => true, { publicJwk: keys.publicJwk, sign: async () => { throw new Error('no key'); } }).syncVault();
  assert.deepEqual(handed, [], 'nothing held was cleared by a blip');
  // A VAULT FROM BEFORE `accepts`, asked by this box. It checks the signature
  // over the request as it knew one, without `accepts`, so it refuses every
  // request this box signs. That is a vault that could not read the question,
  // and a box upgraded before its vault used to forget everything it held.
  /** @type {Sidecar} */
  let ahead;
  ahead = sidecar((f) => {
    const { v, hostKey, at, reply } = f.request;
    void verify(hostKey, f.signature, signingInput('vault-box', { v, hostKey, at, reply })).then((held) => ahead.handle(held
      ? { kind: 'minted', id: f.id, ok: true, sealed: { epk: 'a', iv: 'b', ct: 'c' } }
      : { kind: 'minted', id: f.id, ok: false, error: { code: 'bad_signature' }, text: 'That request is not signed by the key it names.' }));
    return true;
  });
  assert.equal(await ahead.syncVault(), 600_000, 'and it asks again at its usual time');
  assert.deepEqual(handed, [], 'a vault older than the box made it forget what it held');
  assert.match(logged.join('\n'), /the vault could not check this box’s request \(That request is not signed by the key it names\.\), which is what a vault older than this box answers\. Nothing this box holds was forgotten, and it asks again in 10 minutes\./);
  // Nor is a fleet saying it has no vault just now an answer about this box.
  /** @type {Sidecar} */
  let none;
  none = sidecar((f) => { queueMicrotask(() => void none.handle({ kind: 'minted', id: f.id, ok: false, error: { code: 'no_minter' }, text: 'This fleet has no minting Worker to keep a vault.' })); return true; });
  await none.syncVault();
  assert.deepEqual(handed, []);
  // A FLEET WHOSE MINTER HAS NO ROUTE at the fleet's own address: the box
  // reaches the address, is given a 404, and so has no key to check the
  // vault's signed answer with. Nothing is taken, and what it is told to do
  // is not "look at whether this box can reach it", which it can.
  /** @type {Sidecar} */
  let unrouted;
  unrouted = sidecar((f) => { void vault.answer(f, { accounts: [] }).then((minted) => unrouted.handle(minted)); return true; });
  /** @type {any} */ (unrouted.intentKeys).fetchImpl = async () => new Response('Not found', { status: 404 });
  assert.equal(await unrouted.syncVault(), 600_000);
  assert.deepEqual(handed, []);
  assert.match(logged.join('\n'), /this box keeps no signing key of the minter’s to check the vault’s answer with \(https:\/\/fleet\.test\/\.well-known\/fleetwright-minter answers with HTTP 404, which is a fleet whose minter has no route at the fleet’s own address, so this box has nothing to check signatures with\)\. Whoever runs the fleet gives its minting Worker a route there, or puts the public half of the minter’s signing key in minter-signing\.json on this box \(docs\/vault\.md says how\)\. Nothing this box holds was changed/);
  // NOR IS AN ANSWER THAT NAMES NOBODY, UNLESS IT IS THE VAULT'S. Whoever
  // carries a box's request holds the key its answer is sealed to, so "you
  // are approved for nothing" sealed to it is anybody's to write: unsigned,
  // or signed with a key that is not the minter's, it clears nothing.
  const stranger = await generateKeyPair();
  for (const how of [{ unsigned: true }, { by: stranger }]) {
    /** @type {Sidecar} */
    let lied;
    lied = sidecar((f) => { void vault.answer(f, { accounts: [] }, how).then((minted) => lied.handle(minted)); return true; });
    assert.equal(await lied.syncVault(), 600_000);
    assert.equal(lied.approvedFor, null, 'an answer the vault did not sign said who this box is approved for');
  }
  assert.deepEqual(handed, [], 'an answer the vault did not sign cleared what was held');
  assert.match(logged.join('\n'), /sidecar: vault: the vault’s answer is not signed, which is what a minter older than this box sends, and one whose signing key does not load\. Whoever runs the fleet deploys its minting Worker again, and this box takes its vault at its next ask\. Nothing this box holds was changed, and it asks again in 10 minutes\./);
  assert.match(logged.join('\n'), /sidecar: vault: the vault’s answer is not signed by the minter’s key this box keeps, so it was changed on its way here, or the minter has a new signing key\. If the minter was given a new key, delete minter-signing\.json on this box to accept it\. If it was not, something between this box and the vault is answering in its place\. Nothing this box holds was changed, and it asks again in 10 minutes\./);
  // THE VAULT'S OWN ANSWER THAT NAMES NOBODY is one, and clears what was held.
  /** @type {Sidecar} */
  let emptied;
  emptied = sidecar((f) => { void vault.answer(f, { accounts: [] }).then((minted) => emptied.handle(minted)); return true; });
  await emptied.syncVault();
  assert.deepEqual([handed.splice(0), emptied.approvedFor], [[{ accounts: [] }], { members: new Set(), people: new Set() }]);
  // "Not the key this box enrolled with" is an answer, and clears what was held.
  /** @type {Sidecar} */
  let told;
  told = sidecar((f) => { queueMicrotask(() => void told.handle({ kind: 'minted', id: f.id, ok: false, error: { code: 'not_this_box' }, text: 'no' })); return true; });
  await told.syncVault();
  assert.deepEqual(handed, [{ accounts: [] }]);
});

test('a hypervisor’s token is kept as its own kind, checked against its address, and handed only to approved boxes', async (t) => {
  // ASKED FOR: "Why not the coordinator hold the token". The fleet keeps it,
  // in the vault, and the boxes the person approved make machines with it.
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const record = JSON.stringify({ v: 1, address: 'xo.lan', pin: 'a'.repeat(64), user: 'fleetwright', resourceSet: 'set-1', token: 'xo-limited-token', plain: false });

  // FILED UNDER THE ADDRESS IT NAMES, or refused.
  const wrong = await m.phone({ op: 'put', name: 'hypervisor:other.lan', value: record });
  assert.equal(wrong.error?.code, 'bad_value');
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan', value: 'not json' })).error?.code, 'bad_value');
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:bad name', value: record })).error?.code, 'bad_name');
  // A PER-BOX TOKEN UNDER THE SHARED NAME would be handed to every approved
  // box, and the shared one under a box's name would be that box's alone
  // while saying it is another user's (xo-box-users.js).
  const boxed = JSON.stringify({ ...JSON.parse(record), box: 'deb14', user: 'fleetwright-box-deb14', token: 'xo-box-token' });
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan', value: boxed })).error?.code, 'bad_value');
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan+deb14', value: record })).error?.code, 'bad_value');
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan+not a box', value: boxed })).error?.code, 'bad_name');
  const filed = await m.phone({ op: 'put', name: 'hypervisor:xo.lan+deb14', value: boxed });
  assert.equal(filed.ok, true, filed.text);
  assert.match(filed.text, /the hypervisor at xo\.lan, as deb14/);
  const kept = await m.phone({ op: 'put', name: 'hypervisor:xo.lan', value: record });
  assert.equal(kept.ok, true, kept.text);
  assert.match(kept.text, /memory only/);
  assert.ok(![...m.rows.values()].some((v) => JSON.stringify(v).includes('xo-limited-token')), 'sealed at rest');

  assert.deepEqual((await m.box(office)).answer.accounts, [], 'a box nobody approved is given nothing');
  assert.equal((await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' })).ok, true);
  const given = await m.box(office);
  const item = given.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'hypervisor:xo.lan');
  assert.equal(JSON.parse(item.value).token, 'xo-limited-token');
  assert.ok(!given.answer.accounts[0].items.some((/** @type {any} */ i) => i.name === 'hypervisor:xo.lan+deb14'), 'a full grant is not another box’s user');
  // THE BOX THE TOKEN IS FOR is given it, by the label its approval carries,
  // beside the shared one while that is kept.
  const deb14 = await generateKeyPair();
  assert.equal((await m.phone({ op: 'grant', hostKey: deb14.publicJwk, label: 'deb14' })).ok, true);
  assert.deepEqual((await m.box(deb14)).answer.accounts[0].items.map((/** @type {any} */ i) => i.name).sort(), ['hypervisor:xo.lan', 'hypervisor:xo.lan+deb14']);

  // FORGOTTEN, it stops being handed out.
  assert.equal((await m.phone({ op: 'forget', name: 'hypervisor:xo.lan' })).ok, true);
  assert.ok(!(await m.box(office)).answer.accounts[0]?.items.some((/** @type {any} */ i) => i.name === 'hypervisor:xo.lan'));
  // And the shared item leaving does not take a box's own user with it.
  assert.deepEqual((await m.box(deb14)).answer.accounts[0].items.map((/** @type {any} */ i) => i.name), ['hypervisor:xo.lan+deb14']);
});

test('a pool’s own machine approved for its pool is given that record and nothing else of the person’s', async (t) => {
  // ASKED FOR: "If I approve why shouldn't it approve both?" One approval
  // lets the holder join and hold its pool; it is not one of the boxes a
  // person works on, so it is not given the rest of their vault.
  const m = await minter();
  t.after(m.restore);
  const holder = await generateKeyPair();
  const record = JSON.stringify({ v: 1, address: 'xo.lan', pin: 'a'.repeat(64), user: 'fleetwright', resourceSet: 'set-1', token: 'xo-limited-token', plain: false });
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan', value: record })).ok, true);
  assert.equal((await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await m.phone({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'c'.repeat(40)}` })).ok, true);

  // Named items, by their names, or refused.
  for (const only of [[], ['not an item'], 'hypervisor:xo.lan', Array.from({ length: 9 }, (_, i) => `secret:S${i}`)]) {
    assert.equal((await m.phone({ op: 'grant', hostKey: holder.publicJwk, label: 'holder-0a0b0c', only })).error?.code, 'bad_params', JSON.stringify(only));
  }
  const granted = await m.phone({ op: 'grant', hostKey: holder.publicJwk, label: 'holder-0a0b0c', only: ['hypervisor:xo.lan'] });
  assert.equal(granted.ok, true, granted.text);
  assert.match(granted.text, /to hold the hypervisor at xo\.lan\./, 'the phone is told what it approved');
  assert.deepEqual((await m.phone({ op: 'list' })).answer.grants.map((/** @type {any} */ g) => [g.label, g.only]), [['holder-0a0b0c', ['hypervisor:xo.lan']]]);

  const given = await m.box(holder);
  assert.deepEqual(given.answer.accounts[0].items.map((/** @type {any} */ i) => i.name), ['hypervisor:xo.lan'], 'not the Claude login, not a secret');
  assert.equal(JSON.parse(given.answer.accounts[0].items[0].value).token, 'xo-limited-token');

  // THE POOL'S OWN MACHINE gets its own user, and not a sibling's, because
  // the grant names the shared item and the label is the machine
  // (xo-box-users.js; a holder is one of the boxes a policy names).
  const own = JSON.stringify({ ...JSON.parse(record), box: 'holder-0a0b0c', user: 'fleetwright-box-holder-0a0b0c', token: 'xo-holder-token' });
  const other = JSON.stringify({ ...JSON.parse(record), box: 'deb14', user: 'fleetwright-box-deb14', token: 'xo-deb14-token' });
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan+holder-0a0b0c', value: own })).ok, true);
  assert.equal((await m.phone({ op: 'put', name: 'hypervisor:xo.lan+deb14', value: other })).ok, true);
  assert.deepEqual((await m.box(holder)).answer.accounts[0].items.map((/** @type {any} */ i) => i.name).sort(), ['hypervisor:xo.lan', 'hypervisor:xo.lan+holder-0a0b0c']);

  // Approved again without `only`, as an ordinary box is, it holds the vault,
  // and still not the other box's user.
  assert.equal((await m.phone({ op: 'grant', hostKey: holder.publicJwk, label: 'holder-0a0b0c' })).ok, true);
  assert.deepEqual((await m.box(holder)).answer.accounts[0].items.map((/** @type {any} */ i) => i.name).sort(), ['claude', 'hypervisor:xo.lan', 'hypervisor:xo.lan+holder-0a0b0c', 'secret:NPM_TOKEN']);

  // THE SHARED ITEM LEAVING does not take this machine's user with it. The
  // approval was the shared name; the item itself is what the phone drops.
  assert.equal((await m.phone({ op: 'forget', name: 'hypervisor:xo.lan' })).ok, true);
  assert.equal((await m.phone({ op: 'grant', hostKey: holder.publicJwk, label: 'holder-0a0b0c', only: ['hypervisor:xo.lan'] })).ok, true);
  assert.deepEqual((await m.box(holder)).answer.accounts[0].items.map((/** @type {any} */ i) => i.name), ['hypervisor:xo.lan+holder-0a0b0c']);
});

test('a phone lists its signing key under its own address, and a box is given the list signed by a key it pins from the fleet’s address', async (t) => {
  // docs/signed-intents.md. A box checks a person's signature only with a key
  // this lists for them, so the list has to be the minter's and nobody
  // else's: signed with a key the box pins from the well-known address, which
  // the coordinator that carries the answer never serves.
  const m = await minter();
  t.after(m.restore);
  const iphone = await generateKeyPair();
  const office = await generateKeyPair();
  const jwk = (/** @type {any} */ k) => ({ kty: 'EC', crv: 'P-256', x: k.publicJwk.x, y: k.publicJwk.y });

  const added = await m.phone({ op: 'devicekey', key: iphone.publicJwk, label: 'Eli’s iPhone' });
  assert.equal(added.ok, true, added.text);
  const kid = await boxKeyHash(jwk(iphone));
  assert.equal(added.answer.kid, kid);
  const list = await m.phone({ op: 'list' });
  assert.deepEqual(list.answer.devices.map((/** @type {any} */ d) => [d.kid, d.label, d.yours]), [[kid, 'Eli’s iPhone', true]]);

  // THE BOX'S LIST, signed by the key the well-known address names.
  const pinned = (await m.lookup()).signing;
  assert.ok(pinned?.x && pinned?.y && !pinned.d, 'the well-known address gives the signing key’s public half and nothing more');
  const answer = await m.keys(office, { members: [ELI, DANA] });
  assert.equal(answer.ok, true, answer.text);
  assert.equal(await verify(pinned, answer.signature, signingInput('vault-keys-answer', answer.payload)), true);
  assert.equal(answer.payload.host, await boxKeyHash(jwk(office)));
  assert.deepEqual(answer.payload.people, [{ email: ELI, keys: [{ kid, key: jwk(iphone), label: 'Eli’s iPhone' }] }]);
  // Changed on the way, it no longer checks.
  assert.equal(await verify(pinned, answer.signature, signingInput('vault-keys-answer', { ...answer.payload, people: [] })), false);
  // The same key across a restart of the object, or every box pinned the first.
  m.restart();
  assert.deepEqual((await m.lookup()).signing, pinned);

  // ONLY PEOPLE IN THE FLEET, and only a box that signed its own request.
  assert.deepEqual((await m.keys(office, { members: [DANA] })).payload.people, []);
  assert.equal((await m.keys(office, { tamper: true })).error?.code, 'bad_signature');
  assert.equal((await m.keys(office, { members: 'everyone' })).error?.code, 'bad_params');

  // ANOTHER GITHUB ACCOUNT cannot file a key under Eli's address, whatever the coordinator says.
  const mallet = await generateKeyPair();
  const dana = await m.signInAs(DANA);
  const taken = await m.phone({ op: 'devicekey', key: mallet.publicJwk }, { github: dana, person: ELI });
  assert.equal(taken.error?.code, 'address_taken', taken.text);
  assert.deepEqual((await m.keys(office)).payload.people[0].keys.map((/** @type {any} */ k) => k.kid), [kid]);

  // REMOVED, and an older add replayed inside its ten minutes does not bring it back.
  const at = Date.now() - 60_000;
  // Listed with no key, which is what tells a box he signs nothing now.
  assert.equal((await m.phone({ op: 'devicekey', key: iphone.publicJwk, remove: true })).ok, true);
  assert.deepEqual((await m.keys(office)).payload.people, [{ email: ELI, keys: [] }]);
  assert.equal((await m.phone({ op: 'devicekey', key: iphone.publicJwk, label: 'Eli’s iPhone' }, { at })).error?.code, 'stale');
  assert.deepEqual((await m.keys(office)).payload.people, [{ email: ELI, keys: [] }]);

  // A DELEGATION REVOKED is listed beside his keys until it would have run
  // out, and only the account that files his keys can revoke one.
  assert.equal((await m.phone({ op: 'devicekey', key: office.publicJwk, label: 'Eli’s iPad' })).ok, true);
  const until = Date.now() + 3_600_000;
  assert.equal((await m.phone({ op: 'revokedelegation', id: 'mcp-claude-desktop-01', until })).ok, true);
  assert.deepEqual((await m.keys(office)).payload.people[0].revoked, ['mcp-claude-desktop-01']);
  assert.equal((await m.phone({ op: 'revokedelegation', id: 'mcp-claude-desktop-02', until }, { github: dana, person: ELI })).error?.code, 'address_taken');
  assert.equal((await m.phone({ op: 'revokedelegation', id: 'short', until })).error?.code, 'bad_params');
  // A key added afterwards keeps the revocations.
  assert.equal((await m.phone({ op: 'devicekey', key: iphone.publicJwk, label: 'Eli’s iPhone' })).ok, true);
  assert.deepEqual((await m.keys(office)).payload.people[0].revoked, ['mcp-claude-desktop-01']);
});

/**
 * The real minter, coordinator and sidecar for one box, `ops-box`, with Eli's
 * iPhone key listed and the box asking through the coordinator for the list and
 * fetching the minter's key from the fleet's address itself
 * (docs/signed-intents.md). The coordinator is not told whether the box
 * enforces, so what the box does with an unsigned intent is the box's own.
 *
 * @param {import('node:test').TestContext} t @param {{ requireSigned?: boolean|'off'|'signers'|'all' }} [opts]
 */
async function signingFleet(t, { requireSigned = false, hub = null, push = null } = {}) {
  const m = await minter();
  t.after(m.restore);
  const real = globalThis.fetch;
  /** What the fleet's address serves for the minter's key, when a test changes it. @type {{ value: any }} */
  const served = { value: null };
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (String(url) !== `https://fleet.test${KEY_PATH}`) return real(url, init);
    return served.value ? json(200, served.value) : m.service.fetch(String(url), init);
  });
  const iphone = await generateKeyPair();
  assert.equal((await m.phone({ op: 'devicekey', key: iphone.publicJwk, label: 'Eli’s iPhone' })).ok, true);
  const kid = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: iphone.publicJwk.x, y: iphone.publicJwk.y });

  const boxKeys = await generateKeyPair();
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const core = new CoordinatorCore({ minter: /** @type {any} */ (m.binding), intentTimeoutMs: 2_000, logger: quiet, ...(push ? { push: /** @type {any} */ (push) } : {}) });
  await core.issueClient({ email: ELI }, 'phone');
  await core.hostIds.enrol({ hostId: 'ops-box', publicJwk: boxKeys.publicJwk, enrolledBy: ELI });
  const stub = await startStubHub({ host: 'ops-box' });
  t.after(() => stub.close());
  const dir = mkdtempSync(join(tmpdir(), 'fw-intent-keys-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sidecarOn = () => new Sidecar({
    // The stand-in hub, or a real one a test brought (`hub`).
    hub: new HubClient(hub ?? { baseUrl: stub.baseUrl, token: null }),
    // NOT ITS HEALTH: the coordinator is not told whether this box enforces, so
    // what the box does with an unsigned intent is the box's own to decide. A
    // box pushes health after a verb that changes it, and under load that push
    // landed before the next request, so the coordinator refused it first and
    // the test read the coordinator's sentence instead of the box's.
    transport: /** @type {any} */ ({ origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {}, send: (/** @type {any} */ f) => { if (f?.kind !== 'health') void core.onHostMessage('ops-box', f); return true; } }),
    hostId: 'ops-box', watch: false, healthIntervalMs: 0, renewIntervalMs: 0, vaultIntervalMs: 600_000, xoStateDir: dir, logger: quiet, requireSigned,
    vaultKey: { publicJwk: boxKeys.publicJwk, sign: (/** @type {string} */ msg) => sign(boxKeys.privateJwk, msg) },
  });
  /** The box as it runs now; `restart` replaces it, as a restarted sidecar would be. */
  const box = { sidecar: sidecarOn(), restart() { this.sidecar = sidecarOn(); } };
  core.registry.connect('ops-box', (/** @type {any} */ f) => {
    void box.sidecar.handle(f).then((reply) => { if (reply?.kind === 'reply') void core.onHostMessage('ops-box', reply); });
  }, {});
  await core.onHostMessage('ops-box', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops-box', health: { hostId: 'ops-box', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: 0, free: 5, resumable: [], sessions: [], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true } });

  let n = 0;
  /** A start from Eli's phone, signed over `signed` and sent with `params`. @param {{ signed?: any, params?: any, key?: any, keyId?: string, unsigned?: boolean }} [o] */
  const start = async (o = {}) => {
    const id = `sig-intent-${String(++n).padStart(4, '0')}`;
    const params = o.params ?? { name: `job-${n}` };
    const issuedAt = Date.now();
    const sig = await sign((o.key ?? iphone).privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params: o.signed ?? params, verb: 'start' }, 'ops-box'));
    return core.dispatch({ verb: 'start', params, id, actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box', ...(o.unsigned ? {} : { sig, kid: o.keyId ?? kid, issuedAt }) });
  };
  /** A coordinator that adds a key of its own to the list it carries. */
  const poisonList = async () => {
    const mallet = await generateKeyPair();
    const malletKey = { kty: 'EC', crv: 'P-256', x: String(mallet.publicJwk.x), y: String(mallet.publicJwk.y) };
    const malletId = await boxKeyHash(malletKey);
    core.minter = /** @type {any} */ ({
      vault: async (/** @type {string} */ route, /** @type {any} */ ask) => {
        const r = await m.binding.vault(route, ask);
        if (route === 'keys' && r.ok) r.payload.people[0].keys.push({ kid: malletId, key: malletKey, label: 'not a phone' });
        return r;
      },
    });
    return { mallet, malletKey, malletId, heal: () => { core.minter = /** @type {any} */ (m.binding); } };
  };
  /**
   * What Eli's phone signs to let the fleet send something in his name later.
   * @param {Record<string, any>} over
   */
  const delegate = async (over = {}) => {
    const grant = {
      v: 1, id: `dlg-${Math.random().toString(36).slice(2, 14)}-0000`, actor: ELI, verbs: ['start'], hosts: ['ops-box'], match: { name: 'held' },
      issuedAt: Date.now(), expires: Date.now() + 3_600_000, ...over,
    };
    return { grant, sig: await sign(iphone.privateJwk, delegationSigningInput(grant)), kid };
  };
  return { m, core, box, dir, served, start, poisonList, delegate, iphone, stub, kid };
}

test('a box takes nothing from a vault answer the minter did not sign: no approval, nothing for its hub, nothing forgotten, and it says what to do', async (t) => {
  // What a second outside review did to the merged code. A box's vault
  // request carries the key its answer is sealed to in the clear, so the
  // coordinator answered it itself. The box believed it was approved for a
  // member's vault nobody had approved it for, and handed its hub a Codex
  // sign-in for that member which no custodian had kept.
  const { m, box, stub, iphone, kid } = await signingFleet(t);
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  let n = 0;
  /** A custodian's signed start of a sign-in, as it reaches the box. */
  const start = async () => {
    const id = `unsigned-vault-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const params = { member: 'debbie', engine: 'codex', action: 'start' };
    const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box'));
    return /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'enginesignin', params, actor: ELI, issuedAt, sig, kid }));
  };
  /** Everything this box hands its hub as a vault's answer. @type {any[]} */
  const handed = [];
  /** A box as it starts, with the coordinator answering its vault request by `lie` in place of the vault. */
  const boxWith = (/** @type {((frame: any) => Promise<any>)|null} */ lie) => {
    box.restart();
    box.sidecar.hub.vault = /** @type {any} */ (async (/** @type {any} */ bundle) => { handed.push(bundle); return { ok: true, text: 'kept' }; });
    const honest = box.sidecar.transport.send;
    box.sidecar.transport.send = (/** @type {any} */ frame) => {
      if (!lie || frame?.kind !== 'vault') return honest(frame);
      void lie(frame).then((sealed) => box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'minted', id: frame.id, ok: true, sealed }));
      return true;
    };
    return box.sidecar;
  };
  // A vault of the coordinator's own making: this box approved for Debbie, and a Codex sign-in for her.
  const planted = { accounts: [{ email: '', principal: 'member:debbie', member: 'debbie', login: 'debbie', items: [{ name: 'codex', value: '{"stand-in":"for a sign-in nobody kept"}', expiresAt: null }], problems: [] }] };
  const mallet = await generateKeyPair();
  const lies = /** @type {Array<[string, (frame: any) => Promise<any>, RegExp]>} */ ([
    ['sealed and not signed', (frame) => seal({ to: frame.request.reply, aad: VAULT_BOX_AAD, payload: planted }),
      /^ops-box cannot tell whether it is approved to hold debbie’s credentials, because the vault’s answer is not signed, which is what a minter older than this box sends, and one whose signing key does not load\. Whoever runs the fleet deploys its minting Worker again, and this box takes its vault at its next ask\. Nothing was done\.$/],
    ['signed with a key of the coordinator’s own', async (frame) => {
      const sealed = await seal({ to: frame.request.reply, aad: VAULT_BOX_AAD, payload: planted });
      return { ...sealed, signature: await sign(mallet.privateJwk, await vaultBoxAnswerInput({ host: await boxKeyHash(frame.request.hostKey), at: frame.request.at, reply: frame.request.reply, sealed })) };
    }, /^ops-box cannot tell whether it is approved to hold debbie’s credentials, because the vault’s answer is not signed by the minter’s key this box keeps, so it was changed on its way here, or the minter has a new signing key\. If the minter was given a new key, delete \S+minter-signing\.json on this box to accept it\. If it was not, something between this box and the vault is answering in its place\. Nothing was done\.$/],
    // The vault's own signature, lifted from its genuine answer to this very request and put on a sealed part of the coordinator's.
    ['the vault’s signature on another sealed part', async (frame) => {
      const genuine = await m.binding.vault('box', { request: frame.request, signature: frame.signature, members: [ELI] });
      return { ...(await seal({ to: frame.request.reply, aad: VAULT_BOX_AAD, payload: planted })), signature: genuine.sealed.signature };
    }, /the vault’s answer is not signed by the minter’s key this box keeps/],
  ]);
  for (const [how, lie, says] of lies) {
    const sidecar = boxWith(lie);
    assert.equal(await sidecar.intentKeys?.refresh(), true);
    await sidecar.syncVault();
    assert.equal(sidecar.approvedFor, null, `an answer ${how} said who this box is approved for`);
    assert.deepEqual(handed, [], `an answer ${how} reached the hub`);
    const refused = await start();
    assert.equal(refused.error?.code, 'approval_unknown', how);
    assert.match(String(refused.text), says);
    assert.deepEqual(stub.signins, [], `a start was taken on the word of an answer ${how}`);
  }

  // THE VAULT'S OWN ANSWER is taken as it always was: approved for nobody, then for Debbie once a custodian says so.
  const sidecar = boxWith(null);
  assert.equal(await sidecar.intentKeys?.refresh(), true);
  await sidecar.syncVault();
  assert.deepEqual([handed.splice(0), (await start()).error?.code], [[{ accounts: [] }], 'not_approved']);
  const boxKey = { kty: 'EC', crv: 'P-256', x: String(sidecar.vaultKey?.publicJwk.x), y: String(sidecar.vaultKey?.publicJwk.y) };
  await filed({ op: 'grant', hostKey: boxKey, label: 'ops-box', for: 'debbie' });
  await sidecar.syncVault();
  assert.deepEqual(handed.splice(0).map((h) => h.accounts.map((/** @type {any} */ a) => a.member)), [['debbie']]);
  assert.equal((await start()).ok, true);

  // A MINTER FROM BEFORE IT SIGNED answers this box unsigned. Nothing held is
  // changed by that: the approval it heard stands, and nothing reaches the hub.
  m.older.minter = true;
  await sidecar.syncVault();
  assert.deepEqual([handed, [...(sidecar.approvedFor?.members ?? [])]], [[], ['debbie']]);
  // And a box that has heard nothing else says so in words, with what ends it.
  const fresh = boxWith(null);
  assert.equal(await fresh.intentKeys?.refresh(), true);
  await fresh.syncVault();
  const older = await start();
  assert.deepEqual([older.error?.code, handed, fresh.approvedFor], ['approval_unknown', [], null]);
  assert.equal(older.text, 'ops-box cannot tell whether it is approved to hold debbie’s credentials, because the vault’s answer is not signed, which is what a minter older than this box sends, and one whose signing key does not load. Whoever runs the fleet deploys its minting Worker again, and this box takes its vault at its next ask. Nothing was done.');
});

test('a box checks the signature on an intent with keys the minter signed, which the coordinator carries and cannot add to', async (t) => {
  // Phase 1: counted and reported, and nothing refused on a box that does not
  // enforce.
  const { m, box, dir, served, start, poisonList } = await signingFleet(t);

  // THE LIST, through the coordinator, taken because the minter signed it.
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  assert.ok(existsSync(join(dir, 'minter-signing.json')), 'the minter’s key is kept on the box');

  assert.equal((await start()).ok, true);
  // Changed on the way: run, because this box refuses nothing, and counted.
  const changed = await start({ signed: { name: 'job-a' }, params: { name: 'job-b' } });
  assert.equal(changed.ok, true, 'a box that does not enforce refused something');
  assert.equal((await start({ unsigned: true })).ok, true);
  let seen = /** @type {any} */ (await box.sidecar.health()).signatures;
  assert.equal(seen.keys, 1);
  assert.deepEqual([seen.checked.signed, seen.checked['bad-signature'], seen.checked.unsigned], [1, 1, 1]);
  assert.equal(seen.problem, undefined);
  assert.equal(seen.enforcing, undefined);

  // A COORDINATOR ADDING A KEY OF ITS OWN to the list: the list is not taken,
  // so an intent signed with that key is a key the box does not know.
  const { mallet, malletKey, malletId, heal } = await poisonList();
  assert.equal(await box.sidecar.intentKeys?.refresh(), false);
  assert.match(String(box.sidecar.intentKeys?.problem), /not signed by the minter’s key/);
  assert.equal((await start({ key: mallet, keyId: malletId })).ok, true);
  seen = /** @type {any} */ (await box.sidecar.health()).signatures;
  assert.equal(seen.checked['unknown-key'], 1, 'a key the coordinator slipped into the list was taken');
  heal();

  // THE FLEET'S ADDRESS SERVING ANOTHER KEY, after a restart of the box: the
  // kept one stays, and no list is taken until somebody deletes it.
  box.restart();
  served.value = { ...(await m.lookup()), signing: malletKey };
  assert.equal(await box.sidecar.intentKeys?.refresh(), false);
  assert.match(String(/** @type {any} */ (await box.sidecar.health()).signatures.problem), /different signing key/);
  rmSync(join(dir, 'minter-signing.json'));
  served.value = null;
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, 'the minter’s own key, kept again once the old one was deleted');
});

test('a box run with FLEETWRIGHT_REQUIRE_SIGNED refuses what a person did not sign, whatever the coordinator says', async (t) => {
  // Phase 3, on the box. The coordinator here is not told the box enforces,
  // so everything below reaches the box and the box alone decides.
  const { core, box, start, poisonList } = await signingFleet(t, { requireSigned: true });

  // BEFORE THE BOX HAS A KEY LIST: refused, even signed. Enforcement that
  // lapsed until the list arrived would be enforcement a coordinator could
  // lapse by holding the list back.
  const early = await start();
  assert.equal(early.error?.code, 'signature_required');
  assert.match(early.text, /ops-box takes only requests a person signed, and this box has no key list from the minter/);

  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  assert.equal((await start()).ok, true, 'a start Eli’s phone signed was refused');

  const unsigned = await start({ unsigned: true });
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.match(unsigned.text, /this start from eli@example\.com was not signed\. Nothing was done/);

  const changed = await start({ signed: { name: 'job-a' }, params: { name: 'job-b' } });
  assert.equal(changed.error?.code, 'signature_required');
  assert.match(changed.text, /does not hold for what arrived/);

  // A key the coordinator slipped in is not one the box takes, and the list
  // carrying it is not taken: the box keeps the last list the minter signed,
  // and that list does not have the key.
  const { mallet, malletId, heal } = await poisonList();
  assert.equal(await box.sidecar.intentKeys?.refresh(), false);
  const forged = await start({ key: mallet, keyId: malletId });
  assert.equal(forged.error?.code, 'signature_required');
  // Asked about again, and the list that came back is the coordinator's too.
  assert.match(forged.text, /signed by a key the minter does not list for eli@example\.com, and this box could not ask the minter again just now \(the key list is not signed by the minter’s key[^)]*\)\. A phone added in the last few minutes can try again shortly\./);
  heal();

  // WHAT NEEDS NO SIGNATURE STILL WORKS: a read every box answers, and one of
  // the three things the coordinator says alone.
  const host = core.registry.get('ops-box');
  const listed = await core.send(host, { verb: 'list', params: {} });
  assert.notEqual(listed.error?.code, 'signature_required');
  const forget = await core.send(host, { verb: 'forgetperson', params: {}, actor: ELI });
  assert.notEqual(forget.error?.code, 'signature_required');

  const seen = /** @type {any} */ (await box.sidecar.health()).signatures;
  assert.equal(seen.enforcing, true, 'the box does not say it enforces');
});

// A NEW PHONE'S FIRST REQUEST. The phone signs only once the minter lists its
// key, but the box took its list up to ten minutes before that, and refused
// the phone until its next one: "signed by a key the minter does not list", on
// a phone that had just been listed. Reported from a new iPhone.
test('a box asks the minter again when a signature is by a key its list does not have, at most every two minutes', async (t) => {
  const { m, core, box, start } = await signingFleet(t, { requireSigned: true });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  let asks = 0;
  core.minter = /** @type {any} */ ({
    vault: (/** @type {string} */ route, /** @type {any} */ ask) => {
      if (route === 'keys') asks += 1;
      return m.binding.vault(route, ask);
    },
  });

  // LISTED AFTER THE BOX'S LIST: taken, on the list the box asks for then.
  const iPad = await generateKeyPair();
  assert.equal((await m.phone({ op: 'devicekey', key: iPad.publicJwk, label: 'Eli’s iPad' })).ok, true);
  const iPadId = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: iPad.publicJwk.x, y: iPad.publicJwk.y });
  const first = await start({ key: iPad, keyId: iPadId });
  assert.equal(first.ok, true, first.text);
  assert.equal(asks, 1);

  // A KEY THE MINTER DOES NOT HAVE, moments later: not asked about again, and
  // the refusal says when asking again is worth it.
  const stranger = await generateKeyPair();
  const strangerId = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: stranger.publicJwk.x, y: stranger.publicJwk.y });
  const held = await start({ key: stranger, keyId: strangerId });
  assert.equal(held.error?.code, 'signature_required');
  assert.match(held.text, /does not list for eli@example\.com, and this box asked the minter for a new list moments ago\. A phone added since then can try again in two minutes\. Nothing was done\./);
  assert.equal(asks, 1, 'a second unknown key within two minutes asked the minter again');
  assert.equal(/** @type {any} */ (await box.sidecar.health()).signatures.checked['unknown-key'], 1, 'an intent asked about again was counted twice');
});

test('a key still missing from the list the box asked for again is refused as one the minter does not have', async (t) => {
  const { box, start } = await signingFleet(t, { requireSigned: true });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  const stranger = await generateKeyPair();
  const strangerId = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: stranger.publicJwk.x, y: stranger.publicJwk.y });
  const refused = await start({ key: stranger, keyId: strangerId });
  assert.equal(refused.error?.code, 'signature_required');
  assert.match(refused.text, /does not list for eli@example\.com, even on the list this box asked the minter for just now\. Nothing was done\./);
});

// WHAT THE FLEET SENDS IN SOMEBODY'S NAME WHILE THEY ARE AWAY, on a box that
// takes only what a person signed: taken with a delegation Eli's phone signed,
// checked against the minter's list as a signature is, and refused from the
// next list once he revokes it, which goes to the minter and not to the
// coordinator that carries it.
test('a box that enforces takes what a person delegated, until the minter lists it as revoked', async (t) => {
  const { m, core, box, start, delegate } = await signingFleet(t, { requireSigned: 'all' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');

  const held = await delegate();
  assert.equal(core.keepDelegation(ELI, held).ok, true);
  assert.equal((await start({ params: { name: 'held' }, unsigned: true })).ok, true, 'a start Eli delegated was refused');
  // Covers what it names and nothing else: another session name is refused.
  const other = await start({ params: { name: 'other' }, unsigned: true });
  assert.equal(other.error?.code, 'signature_required');

  // A delegation the coordinator changed on the way does not hold.
  core.delegations.forget(ELI);
  core.delegations.byPerson.set(ELI, [{ ...held, grant: { ...held.grant, match: { name: 'other' } } }]);
  const tampered = await start({ params: { name: 'other' }, unsigned: true });
  assert.equal(tampered.error?.code, 'signature_required');
  assert.match(tampered.text, /signature on this start does not hold/);
  core.delegations.forget(ELI);

  // Revoked from the phone, through the minter: refused from the next list.
  assert.equal(core.keepDelegation(ELI, held).ok, true);
  assert.equal((await m.phone({ op: 'revokedelegation', id: held.grant.id, until: held.grant.expires })).ok, true);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true);
  const revoked = await start({ params: { name: 'held' }, unsigned: true });
  assert.equal(revoked.error?.code, 'signature_required');
  assert.match(revoked.text, /revoked the delegation this start carries/);

  // A COORDINATOR CHOOSING ONE THAT DOES NOT COVER, which an honest one never
  // does: a real delegation of Eli's, for another box, sent straight to this
  // one. The box checks the cover itself rather than trusting the choice.
  const elsewhere = await delegate({ hosts: ['build-box'] });
  const wrong = await box.sidecar.handle({
    v: PROTOCOL_VERSION, kind: 'intent', id: 'dlg-elsewhere-0001', verb: 'start', params: { name: 'held' },
    actor: ELI, issuedAt: Date.now(), delegation: elsewhere,
  });
  assert.equal(wrong.error?.code, 'signature_required');
  assert.match(wrong.text, /what eli@example\.com delegated does not cover this start here, now/);

  // Counted. The start for another name arrived with no delegation at all,
  // because the coordinator carries only one that covers what it sends.
  const seen = /** @type {any} */ (await box.sidecar.health()).signatures;
  assert.deepEqual(
    [seen.checked.delegated, seen.checked.unsigned, seen.checked['bad-signature'], seen.checked.revoked, seen.checked['not-covered']],
    [1, 1, 1, 1, 1],
  );
});

// THE DEFAULT THE FLEET IS MOVING TO: refuse unsigned work in the name of a
// person who signs, and anything with nobody named, which the box would run as
// itself. A person with no key is still taken at their word, and a person
// the box has seen a key for stays a signer across a restart and a list that
// leaves them out, until the minter says, signed, that they removed every key.
test('a box that enforces for signers refuses unsigned work for people with keys and for nobody, and remembers who signs', async (t) => {
  const { m, core, box, start, iphone } = await signingFleet(t, { requireSigned: 'signers' });
  const host = core.registry.get('ops-box');

  // Nobody named: refused before any list, because the box runs it as itself.
  const anon = await core.send(host, { verb: 'start', params: { name: 'anon' } });
  assert.equal(anon.error?.code, 'signature_required');
  assert.match(anon.text, /this start from nobody named was not signed/);

  // Before the box has seen Eli's key, his word is taken as it always was.
  assert.equal((await start({ unsigned: true })).ok, true);

  assert.equal(await box.sidecar.intentKeys?.refresh(), true);
  assert.equal((await start()).ok, true, 'a start Eli signed was refused');
  assert.equal((await start({ unsigned: true })).error?.code, 'signature_required');
  // Somebody with no key is still taken at their word.
  assert.notEqual((await core.send(host, { verb: 'start', params: { name: 'kims' }, actor: 'kim@example.com' })).error?.code, 'signature_required');

  // A restarted box with no list yet, and then a list that leaves Eli out (a
  // coordinator dropping him from the members it sends): still a signer.
  box.restart();
  assert.equal((await start({ unsigned: true })).error?.code, 'signature_required', 'a restart forgot who signs');
  const kept = core.minter;
  core.minter = /** @type {any} */ ({ vault: (/** @type {string} */ r, /** @type {any} */ a) => kept.vault(r, r === 'keys' ? { ...a, members: [] } : a) });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true);
  assert.equal((await start({ unsigned: true })).error?.code, 'signature_required', 'a list leaving Eli out stopped the box enforcing for him');
  core.minter = kept;

  // Eli removes his only key: the minter lists him with none, and he is taken at his word again.
  assert.equal((await m.phone({ op: 'devicekey', key: iphone.publicJwk, remove: true })).ok, true);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true);
  assert.equal((await start({ unsigned: true })).ok, true);

  assert.equal(/** @type {any} */ (await box.sidecar.health()).signatures.enforcing, 'signers');
});

// A MESSAGE FOR A RUNNING SESSION (`send`, protocol 34), at the box. The
// coordinator refuses first whose session it is not (test/send-coordinator
// .test.js); these are what the BOX does when the coordinator is the party
// that is wrong, on its own record of the session and its own list of keys.
/**
 * signingFleet, over a hub that holds five sessions and answers `/send`.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ requireSigned?: boolean|'signers'|'all', answers?: (line: string) => any }} [how]
 */
async function sendingFleet(t, { requireSigned = false, answers } = {}) {
  const sessions = [
    { name: 'elis', status: 'running', createdBy: `fleet:${ELI}`, queuedMessages: 2 },
    { name: 'danas', status: 'running', createdBy: `fleet:${DANA}` },
    // Started on the machine itself: nobody the fleet knows.
    { name: 'local', status: 'running', createdBy: 'cli' },
    // Two as the member Debbie: one Eli started, one Dana did.
    { name: 'debbie-for-eli', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: `fleet:${ELI}` },
    { name: 'debbie-for-dana', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: `fleet:${DANA}` },
  ];
  const hub = await startStubHub({ host: 'ops-box', sessions, onCommand: answers ?? (() => ({ ok: true, text: 'Typed into it at its prompt, and it took it.', sent: 'delivered', position: 0, queuedMessages: 0 })) });
  t.after(() => hub.close());
  const fleet = await signingFleet(t, { requireSigned, hub: /** @type {any} */ ({ baseUrl: hub.baseUrl, token: null }) });
  // The coordinator is told what the box holds, so it can place a send.
  await fleet.core.onHostMessage('ops-box', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops-box', health: { hostId: 'ops-box', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 9, running: 5, free: 4, resumable: [], sessions, loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true } });
  let n = 0;
  /**
   * A frame as it would reach the box, from whoever the coordinator says.
   * Sent STRAIGHT to the box: the coordinator's own refusal is not what is
   * being tested, and a coordinator that did not refuse is the case.
   *
   * @param {string} name @param {{ actor?: string|null, text?: string, interrupt?: 'yes', signed?: boolean, signedParams?: any, delegation?: any }} [o]
   */
  const toBox = async (name, { actor = ELI, text = 'Rebase onto main first.', interrupt, signed = false, signedParams, delegation } = {}) => {
    const id = `send-box-${String(++n).padStart(4, '0')}`;
    const params = { name, text, ...(interrupt ? { interrupt } : {}) };
    const issuedAt = Date.now();
    const sig = signed ? await sign(fleet.iphone.privateJwk, intentSigningInput({ actor: String(actor), id, issuedAt, params: signedParams ?? params, verb: 'send' }, 'ops-box')) : null;
    const reply = await fleet.box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'send', params, ...(actor ? { actor } : {}), issuedAt, ...(sig ? { sig, kid: fleet.kid } : {}), ...(delegation ? { delegation } : {}) });
    return { id, reply: /** @type {any} */ (reply) };
  };
  return { ...fleet, hub, toBox };
}

test('a box types a message only into a session its own record says is the sender’s, whatever its mode and whatever the coordinator sent', async (t) => {
  const { hub, toBox, box } = await sendingFleet(t);
  const WORDS = 'Rebase onto main first.\nThen `--force`; "quote" $(reboot) /stop elis\n/send danas';

  // HIS OWN, on a box that takes unsigned work: typed, as a plain start is
  // taken (a box with no key, a temporary machine from a hypervisor).
  const own = await toBox('elis', { text: WORDS, interrupt: 'yes' });
  assert.equal(own.reply.ok, true, own.reply.text);
  // THE LINE IS A NAME AND A FLAG. Nothing of the words is on it, however
  // they are laid out; they travel beside it, with the send's own id.
  assert.deepEqual(hub.commands, ['/send elis --interrupt']);
  assert.equal(hub.bodies[0].message, WORDS);
  assert.equal(hub.bodies[0].messageId, own.id);
  assert.equal(hub.bodies[0].actor, `fleet:${ELI}`, 'the hub is told who sent it, to write beside the message in its events');

  // A member's session he started; and one Dana started, which the minter's
  // list lets him start as and so type into. With no list, only his own.
  assert.equal((await toBox('debbie-for-eli')).reply.ok, true);
  const noList = await toBox('debbie-for-dana');
  assert.equal(noList.reply.error?.code, 'not_yours');
  // The list is the minter's, held by the box's key list; what is asked of
  // it here is only that the box reads IT and nothing the intent says.
  Object.defineProperty(box.sidecar.intentKeys, 'currentMembers', { configurable: true, get: () => new Map([['debbie', { kind: 'agent', email: null, may: [ELI] }]]) });
  assert.equal((await toBox('debbie-for-dana')).reply.ok, true);
  assert.equal((await toBox('debbie-for-dana', { actor: 'kim@example.com' })).reply.error?.code, 'not_yours', 'somebody the list does not name typed into a member’s session');

  // SOMEBODY ELSE'S, and one started on the machine itself: refused here, in
  // the box's words, with nothing sent to the hub.
  const before = hub.commands.length;
  const hers = await toBox('danas');
  assert.equal(hers.reply.error?.code, 'not_yours');
  assert.equal(hers.reply.text, 'ops-box’s own record says "danas" was started by somebody else, so it does not type eli@example.com’s words into it. Nothing was sent.');
  const local = await toBox('local');
  assert.equal(local.reply.error?.code, 'not_yours');
  assert.match(local.reply.text, /was started on this machine itself, by nobody the fleet knows/);
  // Nobody named (the break-glass token, a coordinator that left it out).
  assert.equal((await toBox('elis', { actor: null })).reply.error?.code, 'not_yours');
  // An address differing only in case is the same person; a longer one is not.
  assert.equal((await toBox('elis', { actor: 'Eli@Example.com' })).reply.ok, true);
  assert.equal((await toBox('elis', { actor: `x${ELI}` })).reply.error?.code, 'not_yours');
  assert.equal(hub.commands.length, before + 1, 'a refused message reached the hub');

  // A name the hub has no session for is the hub's to answer, in its words.
  assert.equal((await toBox('nobody-here')).reply.ok, true);

  // A HUB THAT CANNOT SAY WHOSE IT IS: cannot tell, and that refuses.
  await hub.close();
  const blind = await toBox('elis');
  assert.equal(blind.reply.error?.code, 'owner_unchecked');
  assert.equal(blind.reply.text, 'ops-box could not read from its own session manager whose session elis is, so it cannot tell whether it is yours to type into. Nothing was sent. Try again in a moment.');
});

test('what a box says became of a message is the hub’s answer, each field in its own shape and nothing else of it', async (t) => {
  /** @type {any} */
  let answer = null;
  const { toBox, core, hub, box } = await sendingFleet(t, { answers: () => answer });
  answer = { ok: true, text: '"elis" is asking a question, so nothing was typed.', sent: 'queued', position: 2, queuedMessages: 2, why: 'asking', interrupted: false, words: 'never carried', message: 'never carried' };
  const queued = (await toBox('elis')).reply;
  assert.deepEqual(
    Object.fromEntries(Object.entries(queued).filter(([k]) => !['v', 'kind', 'id', 'ok', 'text'].includes(k))),
    { sent: 'queued', position: 2, queuedMessages: 2, interrupted: false, why: 'asking' },
  );
  // Junk in any field is that field left out, never passed on.
  answer = { ok: true, text: 'x', sent: 'exploded', position: -1, queuedMessages: 9_999, why: 'because', interrupted: 'yes' };
  const junk = (await toBox('elis')).reply;
  for (const k of ['sent', 'position', 'queuedMessages', 'why', 'interrupted']) assert.ok(!(k in junk), `${k} was carried as ${JSON.stringify(junk[k])}`);
  // A refusal of the hub's keeps its code, so a phone can say it in its own words.
  answer = { ok: false, code: 'queue_full', text: '"elis" already has 8 messages waiting to be typed, and holds no more than that.' };
  const full = (await toBox('elis')).reply;
  assert.equal(full.ok, false);
  assert.equal(full.error?.code, 'queue_full');
  assert.match(full.text, /already has 8 messages waiting/);
  // WHAT THE FLEET IS TOLD OF EACH SESSION: how many wait, and whether an
  // interrupt would stop it, each only in its own shape. A hub that did not
  // say is not turned into a no.
  hub.sessions[0].interruptible = true;
  hub.sessions[1].interruptible = 'yes';
  const told = /** @type {any} */ (await box.sidecar.health()).sessions;
  assert.deepEqual(told.filter((/** @type {any} */ r) => ['elis', 'danas', 'local'].includes(r.name)).map((/** @type {any} */ r) => [r.name, r.queuedMessages, r.interruptible]), [['elis', 2, true], ['danas', null, undefined], ['local', null, undefined]]);

  // And all of it is a reply the coordinator takes as it stands.
  answer = { ok: true, text: 'Typed.', sent: 'typed', position: 0, queuedMessages: 1, interrupted: true };
  const through = await core.dispatch({ verb: 'send', params: { name: 'elis', text: 'hello' }, id: 'send-through-0001', actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box' });
  assert.deepEqual([through.ok, through.sent, through.position, through.queuedMessages, through.interrupted], [true, 'typed', 0, 1, true], through.text);
});

test('a box that takes only signed work types a message its person signed, or one sent under a grant for sending, and no other', async (t) => {
  const { core, box, hub, toBox, delegate } = await sendingFleet(t, { requireSigned: 'all' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');

  // UNSIGNED, to a box that enforces: refused in the box's own words.
  const unsigned = (await toBox('elis')).reply;
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.match(unsigned.text, /ops-box takes only requests a person signed, and this send from eli@example\.com was not signed/);
  // SIGNED on his phone, for these words and this box: typed.
  assert.equal((await toBox('elis', { signed: true })).reply.ok, true);
  // Signed over other words (a coordinator that changed the message): refused.
  const changed = (await toBox('elis', { signed: true, signedParams: { name: 'elis', text: 'something milder' } })).reply;
  assert.equal(changed.error?.code, 'signature_required');
  assert.match(changed.text, /signature on this send does not hold/);
  // Signed, and still not his session: the signature says who, the record says whose.
  assert.equal((await toBox('danas', { signed: true })).reply.error?.code, 'not_yours');
  assert.deepEqual(hub.commands, ['/send elis']);

  // AN MCP CLIENT'S OWN GRANT. The one a phone keeps for an MCP client (its
  // session verbs) does not name `send`, so it does not cover one; the grant
  // behind the app's own switch does, and only on Eli's own sessions.
  const standing = await delegate({ verbs: SESSION_VERBS.filter((v) => v !== 'send'), hosts: ['*'], match: {} });
  const under = (await toBox('elis', { delegation: standing })).reply;
  assert.equal(under.error?.code, 'signature_required');
  assert.match(under.text, /what eli@example\.com delegated does not cover this send here, now/);
  const sending = await delegate({ verbs: ['send'], hosts: ['*'], match: {} });
  assert.equal((await toBox('elis', { delegation: sending })).reply.ok, true);
  assert.equal((await toBox('danas', { delegation: sending })).reply.error?.code, 'not_yours');
  // The coordinator carries that grant with a send of his, and no other verb's.
  assert.equal(core.keepDelegation(ELI, sending).ok, true);
  const carried = await core.dispatch({ verb: 'send', params: { name: 'elis', text: 'from an MCP client' }, id: 'send-mcp-0001', actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box' });
  assert.equal(carried.ok, true, carried.text);
  assert.equal(hub.bodies.at(-1).message, 'from an MCP client');
});

// THE SWITCH IS READ, NOT GUESSED: a box's operator sets it in an env file,
// and a value the sidecar does not know is a typo in a setting that exists to
// refuse things, so it stops the start rather than reading as off.
test('FLEETWRIGHT_REQUIRE_SIGNED is off, signers or all, signers when unset, and anything else is refused at start', async () => {
  const { loadSidecarConfig, validateSidecarConfig } = await import('../src/fleet/host/config.js');
  const read = (/** @type {string|undefined} */ v) => loadSidecarConfig({
    FLEETWRIGHT_COORDINATOR_URL: 'stdio:local', ...(v === undefined ? {} : { FLEETWRIGHT_REQUIRE_SIGNED: v }),
  });
  for (const [raw, mode] of [['0', 'off'], ['off', 'off'], ['1', 'all'], ['all', 'all'], ['signers', 'signers'], ['Signers', 'signers']]) {
    assert.equal(read(raw).requireSigned, mode, raw);
  }
  assert.equal(read(undefined).requireSigned, 'signers');
  const typo = read('singers');
  assert.equal(typo.requireSigned, null);
  assert.ok(validateSidecarConfig(typo).errors.some((e) => /FLEETWRIGHT_REQUIRE_SIGNED is not one of off, signers or all/.test(e)));
});

test('a Claude token Claude refuses is not kept, by the vault or by a deposit, and nothing it replaced is lost', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const good = `sk-ant-oat01-${'g'.repeat(40)}`;
  assert.equal((await m.phone({ op: 'put', name: 'claude', value: good })).ok, true);
  const kept = await m.phone({ op: 'put', name: 'claude', value: `sk-ant-oat01-revoked-${'r'.repeat(30)}` });
  assert.equal(kept.ok, false);
  assert.equal(kept.error?.code, 'rejected_token');
  assert.match(kept.text, /Claude refused that token just now \(401: Invalid bearer token\)\. Nothing was kept/);
  const deposited = await m.deposit(await m.signIn(), `sk-ant-oat01-revoked-${'d'.repeat(30)}`);
  assert.equal(deposited.error?.code, 'rejected_token');
  // The good one is still what runners and boxes are given.
  const tested = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(tested.answer.state, 'accepted', tested.text);
  assert.match(tested.text, /Your Claude login works/);
});

test('a vault tests what it keeps with the service each is for, and says when there is nothing to ask', async (t) => {
  const m = await minter();
  t.after(m.restore);
  // NOTHING KEPT: nothing to test, and it says so rather than "works".
  const none = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(none.error?.code, 'not_kept');

  // GITHUB: renewed first, as a box would be handed it, then asked whose it is.
  assert.equal((await m.phone({ op: 'connect', provider: 'github', code: 'goodcode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback' })).ok, true);
  const github = await m.phone({ op: 'test', name: 'github' });
  assert.equal(github.answer.state, 'accepted', github.text);
  assert.equal(github.text, 'GitHub works: it answered as eli just now.');

  // CLOUDFLARE: a renewal Cloudflare accepts, stored, so the next ask uses the new one.
  assert.equal((await m.phone({ op: 'connect', provider: 'cloudflare', code: 'cfcode1234', verifier: 'w'.repeat(64), redirectUri: 'https://fleet.test/oauth/cloudflare/callback' })).ok, true);
  const cf = await m.phone({ op: 'test', name: 'cloudflare' });
  assert.equal(cf.answer.state, 'accepted', cf.text);
  // Renewed again, the stored refresh token is the rotated one, which the
  // stand-in refuses: what is kept is what was handed back, and a refusal is
  // said as one.
  const again = await m.phone({ op: 'test', name: 'cloudflare' });
  assert.equal(again.answer.state, 'rejected', again.text);
  assert.match(again.text, /Cloudflare would not renew your sign-in just now/);

  // CLAUDE, revoked after it was kept: the test says so, which is the one
  // thing that would have told a person before their runner did.
  const token = `sk-ant-oat01-${'k'.repeat(40)}`;
  assert.equal((await m.phone({ op: 'put', name: 'claude', value: token })).ok, true);
  assert.equal((await m.phone({ op: 'test', name: 'claude' })).answer.state, 'accepted');
  revokeClaude(token);
  const gone = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(gone.answer.state, 'rejected');
  assert.match(gone.text, /^Claude refused your login just now \(401: Invalid bearer token\)\. Runners and boxes given it stop at their first message/);

  // A NAMED SECRET has no service to ask.
  assert.equal((await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await m.phone({ op: 'test', name: 'secret:NPM_TOKEN' })).error?.code, 'not_testable');

});

test('a whole Claude sign-in is kept once, renewed by the minter alone, and no box is given its refresh token', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  // TEN MINUTES LEFT, so the first box to ask renews it. Granted the scopes
  // Claude Code 2.1.306 signs in for, which a renewal keeps: asking for fewer
  // would hand every box a narrower token than the person signed in for.
  const signedInFor = ['user:profile', 'user:inference', 'user:sessions:claude_code', 'user:mcp_servers', 'user:file_upload'];
  const made = claudeSignInFor('eli', 10 * 60_000, signedInFor);
  const kept = await m.phone({ op: 'put', name: 'claude', signIn: made });
  assert.equal(kept.ok, true, kept.text);
  assert.match(kept.text, /Kept your Claude sign-in .* with Remote Control\. It is renewed here and nowhere else\. Claude accepted it just now\./);
  const listed = await m.phone({ op: 'list' });
  assert.deepEqual(listed.answer.items.find((/** @type {any} */ i) => i.name === 'claude'), { name: 'claude', at: listed.answer.items.find((/** @type {any} */ i) => i.name === 'claude').at, kind: 'login' });
  assert.ok(![...m.rows.values()].some((v) => JSON.stringify(v).includes(made.oauth.refreshToken)), 'nothing readable at rest');

  await m.phone({ op: 'grant', hostKey: a.publicJwk, label: 'a' });
  await m.phone({ op: 'grant', hostKey: b.publicJwk, label: 'b' });
  const before = claudeRenewals.count;
  const [one, two] = await Promise.all([m.box(a), m.box(b)]);
  assert.equal(claudeRenewals.count - before, 1, 'one renewal however many boxes asked');
  for (const r of [one, two]) {
    const claude = r.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'claude');
    assert.match(claude.value, /^sk-ant-oat01-renewed/);
    assert.ok(claude.expiresAt > Date.now() + 7 * 3_600_000);
    assert.equal(claude.login.subscriptionType, 'max');
    assert.deepEqual(claude.login.scopes, signedInFor);
    assert.equal(claude.account.emailAddress, 'eli@example.com');
    assert.equal(claude.account.notAField, undefined, 'only the account fields Claude Code reads are kept');
    assert.ok(!JSON.stringify(r.answer).includes('sk-ant-ort01'), 'a box is never given a refresh token');
    assert.deepEqual(r.answer.accounts[0].problems, []);
  }
  // The rotated pair is what is kept: asking again renews nothing.
  await m.box(a);
  assert.equal(claudeRenewals.count - before, 1);

  // A RUNNER'S HAND-OUT renews through the vault's object, under its lock,
  // and is the bearer alone.
  const forRunner = await m.fresh('42');
  assert.equal(forRunner.ok, true, forRunner.text);
  assert.match(forRunner.token, /^sk-ant-oat01-renewed/);
  assert.equal(Object.keys(forRunner).includes('refreshToken'), false);
  // With what a credentials file is written from, as a box is given it, so a
  // runner's sessions read the next token as a box's do; still not the
  // refresh token, anywhere in the answer.
  assert.ok(forRunner.expiresAt > Date.now() + 7 * 3_600_000);
  assert.deepEqual(forRunner.login, { scopes: signedInFor, subscriptionType: 'max', rateLimitTier: forRunner.login.rateLimitTier });
  assert.equal(forRunner.account.emailAddress, 'eli@example.com');
  assert.ok(!JSON.stringify(forRunner).includes('sk-ant-ort01'));

  const tested = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(tested.answer.state, 'accepted', tested.text);
});

test('a Claude sign-in Claude will not renew says so, and is given out only until it runs out', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const made = claudeSignInFor('eli', 5 * 60_000);
  made.oauth.refreshToken = `sk-ant-ort01-revoked-${'x'.repeat(40)}`;
  // BY A DEPOSIT this time, the phones' other route to the same row.
  const deposited = await m.deposit(await m.signIn(), null, { signIn: made });
  assert.equal(deposited.ok, true, deposited.text);
  assert.match(deposited.text, /Kept eli’s Claude sign-in\. .*Remote Control works on them/);
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });

  const given = await m.box(office);
  const claude = given.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'claude');
  assert.equal(claude.value, made.oauth.accessToken, 'still good for five minutes, so still given');
  assert.match(given.answer.accounts[0].problems.join(' '), /Claude refused to renew it \(Refresh token not found or invalid\)\. Sign in to Claude again from your phone/);
  const tested = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(tested.answer.state, 'rejected');
  assert.match(tested.text, /Claude refused to renew it/);

  // A sign-in with no refresh token, or a malformed one, is not kept at all.
  const bad = await m.phone({ op: 'put', name: 'claude', signIn: { oauth: { accessToken: made.oauth.accessToken } } });
  assert.equal(bad.error?.code, 'bad_token');
});

test('a sign-in ended outside the fleet is told from one this fleet renewed, by the record each renewal leaves', async (t) => {
  // SEEN ON vnic-runner-oci: "Refresh token not found or invalid", and
  // nothing kept said when the sign-in was last renewed or by whom.
  const m = await minter();
  t.after(m.restore);
  t.after(() => { claudeRenewals.expiresIn = 28800; });
  const office = await generateKeyPair();
  const kept = await m.phone({ op: 'put', name: 'claude', signIn: claudeSignInFor('ended', 10 * 60_000) });
  assert.equal(kept.ok, true, kept.text);

  // Renewed by a box, to a token that is due again at once.
  claudeRenewals.expiresIn = 600;
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
  await m.box(office);
  const renewed = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(renewed.answer.state, 'accepted', renewed.text);
  // The expiry is ten minutes out, so in the last ten minutes of a UTC day it
  // carries tomorrow's date. The renewal itself is always "now".
  assert.match(renewed.text, /Last renewed at \d\d:\d\d UTC, asked for by a test; that access token is good until (?:\d{4}-\d{2}-\d{2} )?\d\d:\d\d UTC\./);

  // Then signed out on claude.ai: the next renewal is refused, and nothing in
  // the fleet renewed it between the last good one and the refusal.
  cancelClaudeSignIns();
  const ended = await m.phone({ op: 'test', name: 'claude' });
  assert.equal(ended.answer.state, 'rejected');
  assert.match(ended.text, /The last renewal, at \d\d:\d\d UTC, asked for by a test, was refused: Claude refused to renew it \(Refresh token not found or invalid\)\./);
  assert.match(ended.text, /Nothing in the fleet renewed it between the last good renewal at \d\d:\d\d UTC and then, so it was ended outside the fleet/);
  // Holding no token: the record is kept in the clear.
  const record = [...m.rows.entries()].find(([k]) => k.startsWith('claude-renewed:'));
  assert.ok(record, 'each renewal is noted');
  assert.ok(!JSON.stringify(record).includes('sk-ant-'), 'no token in the record');
  assert.deepEqual(record[1].map((/** @type {any} */ n) => [n.by, n.ok]), [['a box', true], ['a test', true], ['a test', false]]);
});

test('a renewal this fleet lost is not blamed on anything outside it', () => {
  const kept = Date.parse('2026-10-25T10:00:00Z');
  const now = Date.parse('2026-10-25T18:20:00Z');
  const good = { at: Date.parse('2026-10-25T10:19:00Z'), by: 'a box', ok: true, until: Date.parse('2026-10-25T18:19:00Z') };
  const refused = { at: Date.parse('2026-10-25T18:19:00Z'), by: 'a test', ok: false, refused: true, why: 'Claude refused to renew it (Refresh token not found or invalid)' };
  // CUT OFF: asked for and never settled, a deploy restarting the object
  // between Anthropic's answer and the write-back.
  const cut = { at: Date.parse('2026-10-25T17:50:00Z'), by: 'a box', ok: false, pending: true };
  const told = describeRenewals([good, cut, refused], kept, now);
  assert.match(told, /A renewal at 17:50 UTC, asked for by a box, was cut off before its answer was kept, which loses the refresh token Claude had just issued\./);
  assert.doesNotMatch(told, /outside the fleet/);
  // NOT WRITTEN BACK because a new sign-in was being kept at that moment.
  const dropped = { ...good, at: Date.parse('2026-10-25T17:50:00Z'), dropped: true };
  assert.match(describeRenewals([good, dropped, refused], kept, now), /The renewal at 17:50 UTC was not kept, because a new sign-in was being kept at the same moment\./);
  assert.equal(describeRenewals([], kept, now), 'It has not been renewed since it was kept at 10:00 UTC.');
  // An earlier day is dated.
  assert.match(describeRenewals([good, refused], kept, Date.parse('2026-10-26T09:00:00Z')), /between the last good renewal at 2026-10-25 10:19 UTC and then/);
});

test('a sign-in Anthropic ended is found by the minter and its person told on their phone, once', async (t) => {
  // SEEN ON vnic-runner-oci: a sign-in ended outside the fleet at 18:19 was
  // found out when a session would not start, and nobody was told.
  assert.equal(CLAUDE_USAGE_URL, USAGE_URL, 'the check asks the address /usage reads');
  const m = await minter();
  t.after(m.restore);
  /** @type {any[]} */
  const sends = [];
  const clock = { now: Date.now() };
  const core = new CoordinatorCore({
    minter: /** @type {any} */ (m.binding),
    push: /** @type {any} */ ({ async send(/** @type {any[]} */ devices, /** @type {any} */ message) { sends.push({ to: devices.map((d) => d.actor), message }); return { sent: devices.length, dead: [] }; } }),
    now: () => clock.now,
  });
  for (const [email, admin] of [[ELI, false], ['ops@example.com', true]]) {
    const { client } = /** @type {any} */ (await core.clients.issue(`phone (${email})`, { admin, email }));
    await core.registerDevice({ platform: 'ios', token: (admin ? 'b' : 'a').repeat(64), clientId: client.id, actor: `fleet:${email}` });
  }
  /** The minter's own floor, stepped past as ten minutes passing would. */
  const later = () => { m.rows.delete('claude-checked'); clock.now += 16 * 60_000; };

  // WORKING, and not due: its access token is asked after and nothing is renewed.
  const made = claudeSignInFor('checked');
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  const renewed = claudeRenewals.count;
  const asked = claudeUsageAsks.count;
  assert.equal(await core.checkClaudeSignIns(), 0);
  assert.equal(claudeUsageAsks.count - asked, 1);
  assert.equal(claudeRenewals.count, renewed, 'a sign-in that works is not renewed early');
  assert.equal(sends.length, 0);
  // Asked again within fifteen minutes, the coordinator does not ask; asked
  // past it within the minter's ten, the minter does not either.
  assert.equal(await core.checkClaudeSignIns(), 0);
  assert.equal(claudeUsageAsks.count - asked, 1);
  clock.now += 16 * 60_000;
  assert.deepEqual((await m.binding.claude('check', {})).ended, []);
  assert.equal(claudeUsageAsks.count - asked, 1, 'the minter answers at most every ten minutes, whoever asks');

  // ENDED ON claude.ai, access token and refresh token both: the access token
  // is refused, so it is renewed at once, and that renewal being refused is
  // what says it is over.
  revokeClaude(made.oauth.accessToken);
  cancelClaudeSignIns();
  later();
  assert.equal(await core.checkClaudeSignIns(), 1);
  assert.equal(claudeRenewals.count - renewed, 1, 'renewed at once when its access token was refused');
  const mine = sends.find((s) => s.to.includes(`fleet:${ELI}`));
  assert.equal(mine.message.title, 'Your Claude sign-in was ended');
  assert.match(mine.message.body, /^It was ended outside the fleet: Claude refused to renew it at \d\d:\d\d UTC, and the record shows nothing in the fleet renewing it before that\. Sessions cannot start with it\. Sign in to Claude again from your phone or the signing page\.$/);
  assert.equal(mine.message.data.kind, 'claude-ended');
  assert.equal(mine.message.drawnByApp, undefined, 'drawn by the system tray');
  const admin = sends.find((s) => s.to.includes('fleet:ops@example.com'));
  assert.equal(admin.message.title, `${ELI}’s Claude sign-in was ended`);
  assert.match(admin.message.body, /from their phone/);
  assert.ok(core.events.some((e) => e.event === 'claude.ended' && e.actor === ELI && /Refresh token not found or invalid/.test(e.text)));
  assert.ok(!JSON.stringify(sends).includes('sk-ant-'), 'no token reaches a phone');

  // ONCE: asked again, nothing more is said about the same sign-in.
  later();
  assert.equal(await core.checkClaudeSignIns(), 0);
  assert.equal(sends.length, 2);

  // A RENEWAL A BOX ASKED FOR, refused, is the answer without asking again;
  // and a new sign-in kept is told about afresh.
  const office = await generateKeyPair();
  const next = claudeSignInFor('next', 5 * 60_000);
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: next })).ok, true);
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
  cancelClaudeSignIns();
  await m.box(office);
  later();
  const before = claudeUsageAsks.count;
  assert.equal(await core.checkClaudeSignIns(), 1);
  assert.equal(claudeUsageAsks.count, before, 'a refusal already noted is not asked about again');
  assert.equal(sends.length, 4);
});

test('the phone is told what the record says ended a sign-in, and a renewal this fleet lost is not blamed on anything outside it', async () => {
  // SEEN ON 2026-10-26: "It was ended outside the fleet at 02:00 UTC" was
  // said from the refusal alone. A renewal Anthropic answered and this fleet
  // never kept ends a sign-in the same way, and only the record tells them apart.
  /** @type {any[]} */
  let ended = [];
  /** @type {any[]} */
  const sends = [];
  const clock = { now: Date.parse('2026-10-26T02:00:55Z') };
  const core = new CoordinatorCore({
    minter: /** @type {any} */ ({ claude: async () => ({ ok: true, ended }) }),
    push: /** @type {any} */ ({ async send(/** @type {any[]} */ _d, /** @type {any} */ message) { sends.push(message); return { sent: 1, dead: [] }; } }),
    now: () => clock.now,
  });
  const { client } = /** @type {any} */ (await core.clients.issue('phone', { admin: false, email: ELI }));
  await core.registerDevice({ platform: 'ios', token: 'a'.repeat(64), clientId: client.id, actor: `fleet:${ELI}` });
  const refused = { email: ELI, login: 'eli', at: Date.parse('2026-10-26T02:00:10Z'), why: 'Claude refused to renew it (Refresh token not found or invalid)' };
  /** @param {any} verdict */
  const tell = async (verdict) => {
    ended = [{ ...refused, ...(verdict ? { verdict } : {}) }];
    clock.now += 16 * 60_000;
    await core.checkClaudeSignIns();
    return sends.at(-1);
  };

  const cut = await tell({ kind: 'cut', at: Date.parse('2026-10-26T01:49:50Z') });
  assert.equal(cut.title, 'Your Claude sign-in stopped working');
  assert.match(cut.body, /^A renewal at 01:49 UTC was cut off before its answer was kept, so this fleet lost it\. Claude refused the next one at 02:00 UTC\./);
  assert.doesNotMatch(cut.body, /outside/);
  const dropped = await tell({ kind: 'dropped', at: Date.parse('2026-10-26T01:49:50Z') });
  assert.match(dropped.body, /^A renewal at 01:49 UTC was not kept, because a new sign-in was being kept at the same moment, so this fleet lost it\./);
  const expired = await tell({ kind: 'expired', at: Date.parse('2026-10-26T01:30:00Z') });
  assert.equal(expired.title, 'Your Claude sign-in stopped working');
  assert.match(expired.body, /^Its refresh token ran out at 01:30 UTC, before this fleet renewed it\. Claude refused the next renewal at 02:00 UTC\./);
  // A MINTER FROM BEFORE THE VERDICT says only what it knows.
  const unsaid = await tell(null);
  assert.equal(unsaid.title, 'Your Claude sign-in stopped working');
  assert.match(unsaid.body, /^Claude refused to renew it at 02:00 UTC\. Sessions cannot start with it\./);
  assert.ok(core.events.some((e) => e.event === 'claude.ended' && /cut off before its answer was kept/.test(e.text)), 'the event says the same');
});

// THE WRITE-BACK GUARD, on storage that gives a copy on every read, as a
// Durable Object's does. Compared by reference, the row read again was never
// the row read first, so every renewal was thrown away as overtaken and the
// sign-in died at the next one: "Refresh token not found or invalid", ten to
// twenty minutes after it was kept. Reported from a phone, twice in a day.
test('a renewal is written back unless a new sign-in was kept while it was asked for', async () => {
  const key = await newSealKey();
  const rows = new Map();
  const store = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => { rows.set(k, structuredClone(v)); },
  };
  const now = Date.now();
  /** @param {string} refresh @param {number} at */
  const keep = async (refresh, at) => rows.set('gh:7', {
    at, login: 'eli', kind: 'login',
    sealed: await seal({ to: key.publicKey, aad: atRestAad('7'), payload: { oauth: { accessToken: 'sk-ant-oat01-old', refreshToken: refresh, expiresAt: now + 60_000, scopes: ['user:inference'] }, account: {} } }),
  });
  const kept = async () => (await open({ privateKey: key.privateKey, publicKey: key.publicKey, aad: atRestAad('7'), sealed: rows.get('gh:7').sealed })).oauth;
  /** @type {(() => Promise<void>)|null} */
  let during = null;
  const fetchImpl = /** @type {any} */ (async () => {
    if (during) await during();
    return new Response(JSON.stringify({ access_token: 'sk-ant-oat01-new', refresh_token: 'sk-ant-ort01-rotated', expires_in: 28_800 }), { status: 200 });
  });

  // NOTHING KEPT MEANWHILE: the rotated refresh token is what the row holds.
  await keep('sk-ant-ort01-first', now - 1000);
  const first = await freshClaude(store, key, '7', { fetchImpl, now: () => now, force: true });
  assert.equal(first.held?.bearer, 'sk-ant-oat01-new');
  assert.equal((await kept()).refreshToken, 'sk-ant-ort01-rotated', 'the renewal was not written back, so its refresh token was lost');
  assert.equal((await renewalsKept(store, '7', now - 1000)).at(-1)?.dropped, undefined);

  // A NEW SIGN-IN KEPT WHILE CLAUDE WAS ASKED: it stands, and the renewal is
  // noted as the one that was not kept.
  await keep('sk-ant-ort01-second', now - 500);
  during = async () => { during = null; await keep('sk-ant-ort01-deposited', now); };
  await freshClaude(store, key, '7', { fetchImpl, now: () => now, force: true });
  assert.equal((await kept()).refreshToken, 'sk-ant-ort01-deposited', 'a renewal overwrote a sign-in kept while it was asked for');
  assert.equal((await renewalsKept(store, '7', now - 500)).at(-1)?.dropped, true);
});

test('a refresh token that runs out before its access token is renewed before it does, and its lifetime is kept', async (t) => {
  // TWO SIGN-INS IN A ROW were refused at their first renewal, 7.7 hours
  // after keeping, with nothing in the fleet using them. A refresh token that
  // lasts fewer than eight hours looks exactly like that, and its lifetime,
  // which Claude Code writes beside it, was dropped when it was kept.
  //
  // THE SENTENCE IS DATED WHEN THE INSTANT IS NOT TODAY. describeRenewals
  // prints HH:MM for a time on the same UTC day as now, and YYYY-MM-DD HH:MM
  // otherwise. An eight-hour access token kept at 21:35 UTC runs out at 05:35
  // the next day, so a matcher that only accepts HH:MM fails from 16:00 UTC
  // until midnight — which is when this test was red on a wall clock. Both
  // hours are frozen here, and each expects the sentence that hour produces.
  const cases = [
    {
      name: 'shortlived-morning',
      now: Date.parse('2026-10-26T10:00:00Z'),
      until: 'that access token is good until 18:00 UTC, and its refresh token until 16:00 UTC.',
    },
    {
      name: 'shortlived-evening',
      now: Date.parse('2026-10-26T21:35:00Z'),
      until: 'that access token is good until 2026-10-27 05:35 UTC, and its refresh token until 2026-10-27 03:35 UTC.',
    },
  ];
  t.after(() => { claudeRenewals.refreshExpiresIn = undefined; });
  for (const { name, now, until } of cases) {
    t.mock.timers.enable({ apis: ['Date'], now });
    const m = await minter();
    t.after(m.restore);
    try {
      const office = await generateKeyPair();
      const made = /** @type {any} */ (claudeSignInFor(name));
      made.oauth.refreshTokenExpiresAt = Date.now() + 20 * 60_000;
      assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true, name);
      await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
      claudeRenewals.refreshExpiresIn = 6 * 3600;
      const before = claudeRenewals.count;
      const given = await m.box(office);
      assert.equal(claudeRenewals.count - before, 1, `${name}: renewed with seven hours of access left, because the refresh token had twenty minutes`);
      assert.match(given.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'claude').value, /^sk-ant-oat01-renewed/);
      const tested = await m.phone({ op: 'test', name: 'claude' });
      assert.ok(tested.text.includes(until), `${name}: ${tested.text}`);
    } finally {
      claudeRenewals.refreshExpiresIn = undefined;
      t.mock.timers.reset();
    }
  }
});

test('the check renews a kept sign-in only when it is due, not ten minutes after keeping and hourly', async (t) => {
  // It renewed ten minutes after keeping and hourly after that, and each of
  // those renewals ended the access token every box held, outside the half
  // hour in which the boxes change over together.
  const m = await minter();
  t.after(m.restore);
  const start = Date.now();
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: claudeSignInFor('early') })).ok, true);
  /** The check `minutes` after keeping, past the minter's own ten-minute floor. @param {number} minutes */
  const checkAt = async (minutes) => {
    t.mock.timers.enable({ apis: ['Date'], now: start + minutes * 60_000 });
    try {
      m.rows.delete('claude-checked');
      return await m.binding.claude('check', {});
    } finally {
      t.mock.timers.reset();
    }
  };
  const before = claudeRenewals.count;
  for (const minutes of [11, 72, 200, 420]) {
    assert.deepEqual((await checkAt(minutes)).ended, []);
    assert.equal(claudeRenewals.count, before, `not renewed ${minutes} minutes after keeping, with its access token still good`);
  }
  // Inside the half hour before its eight hours run out, it is due.
  assert.deepEqual((await checkAt(8 * 60 - 20)).ended, []);
  assert.equal(claudeRenewals.count - before, 1, 'renewed once it was due');
});

test('a renewal that does not say how long the new refresh token lasts is not timed by the old one', async (t) => {
  // The old expiry was carried over onto the rotated token, so once it was
  // inside the half hour every box's ask renewed again.
  const m = await minter();
  t.after(m.restore);
  const office = await generateKeyPair();
  const made = /** @type {any} */ (claudeSignInFor('carried'));
  made.oauth.refreshTokenExpiresAt = Date.now() + 20 * 60_000;
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
  const before = claudeRenewals.count;
  await m.box(office);
  assert.equal(claudeRenewals.count - before, 1, 'renewed: its refresh token had twenty minutes');
  await m.box(office);
  await m.box(office);
  assert.equal(claudeRenewals.count - before, 1, 'the new refresh token is not due just because the old one was');
});

test('a refresh token a renewal gave back unchanged keeps its expiry, and is not renewed again for it', async (t) => {
  // Dropping the expiry of a token that was kept called a refusal after it
  // "ended outside the fleet"; renewing again for it would cut every box off
  // on every ask, since renewing cannot move it.
  const m = await minter();
  t.after(m.restore);
  t.after(() => { claudeRenewals.rotate = true; });
  const office = await generateKeyPair();
  const made = /** @type {any} */ (claudeSignInFor('kept-refresh'));
  const refreshUntil = Date.now() + 20 * 60_000;
  made.oauth.refreshTokenExpiresAt = refreshUntil;
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
  claudeRenewals.rotate = false;
  const before = claudeRenewals.count;
  await m.box(office);
  assert.equal(claudeRenewals.count - before, 1, 'renewed: its refresh token had twenty minutes');
  await m.box(office);
  await m.box(office);
  assert.equal(claudeRenewals.count - before, 1, 'not again for a refresh token renewing cannot move');
  const notes = await m.rows.get([...m.rows.keys()].find((k) => k.startsWith('claude-renewed:')));
  assert.equal(notes.at(-1).refreshUntil, refreshUntil, 'the expiry of the refresh token it kept is still known');
});

test('a new refresh token that ends as soon as the old one is not renewed again for it', async (t) => {
  // A rotated answer that gave a refresh token under half an hour renewed on
  // every ask, as an unchanged one did.
  const m = await minter();
  t.after(m.restore);
  t.after(() => { claudeRenewals.refreshExpiresIn = undefined; });
  const office = await generateKeyPair();
  const made = /** @type {any} */ (claudeSignInFor('short-session'));
  made.oauth.refreshTokenExpiresAt = Date.now() + 20 * 60_000;
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  await m.phone({ op: 'grant', hostKey: office.publicJwk, label: 'office' });
  claudeRenewals.refreshExpiresIn = 15 * 60;
  const before = claudeRenewals.count;
  await m.box(office);
  await m.box(office);
  await m.box(office);
  assert.equal(claudeRenewals.count - before, 1, 'once: a second renewal would not move it either');
});

test('a 401 is renewed for once and the new token tried at once; refused again, it is told once and not renewed for again', async (t) => {
  // A refusal that stayed forced a renewal at every check, and each one ended
  // the token every box held, for nothing.
  const m = await minter();
  t.after(m.restore);
  const start = Date.now();
  const made = claudeSignInFor('refused-twice');
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  /** The check `minutes` after keeping, past the minter's own ten-minute floor. @param {number} minutes */
  const checkAt = async (minutes) => {
    t.mock.timers.enable({ apis: ['Date'], now: start + minutes * 60_000 });
    try {
      m.rows.delete('claude-checked');
      return await m.binding.claude('check', {});
    } finally {
      t.mock.timers.reset();
    }
  };
  revokeClaude(made.oauth.accessToken);
  // The token the next renewal will give is refused too.
  revokeClaude(`sk-ant-oat01-renewed${claudeRenewals.count + 1}-${'b'.repeat(40)}`);
  const before = claudeRenewals.count;
  const first = await checkAt(11);
  assert.equal(claudeRenewals.count - before, 1, 'renewed once, because its access token was refused');
  assert.deepEqual(first.ended, [], 'renewing works, so it is not ended');
  assert.equal(first.refused.length, 1, 'told at once: the renewed token was tried in the same check');
  assert.deepEqual([first.refused[0].status, first.refused[0].renewed, first.refused[0].email], [401, true, 'eli@example.com']);
  for (const minutes of [27, 43, 120]) {
    const later = await checkAt(minutes);
    assert.deepEqual([later.ended, later.refused], [[], []], `told once (${minutes} minutes)`);
  }
  assert.equal(claudeRenewals.count - before, 1, 'not renewed for it again');
});

test('a renewal that mends a 401 says nothing, and a later 401 is renewed for once more', async (t) => {
  // Deciding "renewing will not mend it" from a refusal hours later, not
  // from the token the renewal gave, told a person something false.
  const m = await minter();
  t.after(m.restore);
  const start = Date.now();
  const made = claudeSignInFor('mended');
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  /** @param {number} minutes */
  const checkAt = async (minutes) => {
    t.mock.timers.enable({ apis: ['Date'], now: start + minutes * 60_000 });
    try {
      m.rows.delete('claude-checked');
      return await m.binding.claude('check', {});
    } finally {
      t.mock.timers.reset();
    }
  };
  revokeClaude(made.oauth.accessToken);
  const before = claudeRenewals.count;
  const first = await checkAt(11);
  assert.deepEqual([first.ended, first.refused], [[], []], 'the renewed token works');
  assert.equal(claudeRenewals.count - before, 1);
  revokeClaude(`sk-ant-oat01-renewed${claudeRenewals.count}-${'b'.repeat(40)}`);
  const later = await checkAt(180);
  assert.deepEqual([later.ended, later.refused], [[], []]);
  assert.equal(claudeRenewals.count - before, 2, 'a new refusal is renewed for once more');
});

test('a 403 is never renewed for, and is told to its person once for the sign-in', async (t) => {
  // A 403 says the sign-in may not do this, not that the token ran out:
  // renewing does not change it, and each renewal ends every box's token.
  const m = await minter();
  t.after(m.restore);
  const start = Date.now();
  const made = claudeSignInFor('forbidden');
  assert.equal((await m.phone({ op: 'put', name: 'claude', signIn: made })).ok, true);
  /** @param {number} minutes */
  const checkAt = async (minutes) => {
    t.mock.timers.enable({ apis: ['Date'], now: start + minutes * 60_000 });
    try {
      m.rows.delete('claude-checked');
      return await m.binding.claude('check', {});
    } finally {
      t.mock.timers.reset();
    }
  };
  forbidClaude(made.oauth.accessToken);
  const before = claudeRenewals.count;
  const first = await checkAt(11);
  assert.equal(first.refused.length, 1);
  assert.deepEqual([first.refused[0].status, first.refused[0].renewed], [403, false]);
  for (const minutes of [27, 43, 120]) assert.deepEqual((await checkAt(minutes)).refused, [], `told once (${minutes} minutes)`);
  assert.equal(claudeRenewals.count - before, 0, 'never renewed for a 403');
});

test('a refusal after the refresh token ran out by its own lifetime is this fleet being late, not anything outside it', () => {
  const kept = Date.parse('2026-10-25T18:19:00Z');
  const good = { at: Date.parse('2026-10-25T18:30:00Z'), by: 'a check', ok: true, until: Date.parse('2026-10-26T02:30:00Z'), refreshUntil: Date.parse('2026-10-26T00:30:00Z') };
  const refused = { at: Date.parse('2026-10-26T02:00:00Z'), by: 'a box', ok: false, refused: true, why: 'Claude refused to renew it (Refresh token not found or invalid)' };
  assert.deepEqual(renewalVerdict([good, refused]), { kind: 'expired', at: good.refreshUntil });
  const told = describeRenewals([good, refused], kept, Date.parse('2026-10-26T02:05:00Z'));
  assert.match(told, /Its refresh token ran out at 00:30 UTC, the lifetime Anthropic gave it, before anything renewed it\./);
  assert.doesNotMatch(told, /outside the fleet/);
  // Still good when refused: something else ended it.
  assert.equal(renewalVerdict([{ ...good, refreshUntil: Date.parse('2026-10-27T00:00:00Z') }, refused])?.kind, 'outside');
});

// ── Members' vaults (docs/members.md) ───────────────────────────────────────

/**
 * A minter with Eli and Dana signed in on a phone each, a signing key filed
 * for each (which is what makes an address somebody's here), and Eli the
 * organization's first admin. `at` hands out request times in order, since
 * the tree refuses a change not newer than the one it holds.
 */
async function orgMinter(/** @type {import('node:test').TestContext} */ t) {
  const m = await minter();
  t.after(m.restore);
  // EVERY PHONE'S CLOCK HERE RUNS A MINUTE BEHIND THE MINTER'S, ten
  // milliseconds a request. `wait` is those phones' clocks moving on, for
  // the one rule that reads the minter's own (vault.js, emptyMemberVault).
  let clock = Date.now() - 60_000;
  const at = () => (clock += 10);
  const wait = (/** @type {number} */ ms) => { clock += ms; };
  /** @param {string} person @param {Record<string, unknown>} body @param {Record<string, unknown>} [o] */
  const as = (person, body, o = {}) => m.phone(body, { person, at: at(), ...o });
  for (const person of [ELI, DANA]) {
    assert.equal((await as(person, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'a phone' })).ok, true);
  }
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { admin: true })).ok, true);
  /** Eli, Dana under Eli, and the agent Debbie under Dana, as Eli files them. */
  const tree = async () => {
    assert.equal((await as(ELI, { op: 'orgmember', id: 'eli', kind: 'person', address: ELI })).ok, true);
    assert.equal((await as(ELI, { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' })).ok, true);
    assert.equal((await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'dana' })).ok, true);
  };
  return { m, as, tree, wait };
}

test('the first org admin files themselves, only with the fleet’s word and a key of their own, and the last one stays', async (t) => {
  const m = await minter();
  t.after(m.restore);
  // No signing key filed: the address is nobody's here yet, whatever the coordinator says.
  const unbound = await m.phone({ op: 'orgadmin', address: ELI }, { admin: true });
  assert.equal(unbound.error?.code, 'not_bound');
  // Where a key is listed from, as both phones draw it: this said "under
  // Runners from this phone", a heading that is gone.
  assert.match(unbound.text, /On a phone, signing in to GitHub under You › GitHub lists its key, and if it is signed in already, List this phone’s key there asks again; in a browser, list this browser\. Then ask again\.$/);
  assert.equal((await m.phone({ op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'iPhone' })).ok, true);
  // Bound, and the coordinator does not say they administer the fleet.
  assert.equal((await m.phone({ op: 'orgadmin', address: ELI }, { admin: false })).error?.code, 'not_admin');
  assert.equal((await m.phone({ op: 'orgadmin', address: ELI })).error?.code, 'not_admin');
  // Nor somebody else in their name.
  assert.equal((await m.phone({ op: 'orgadmin', address: DANA }, { admin: true })).error?.code, 'not_admin');
  const first = await m.phone({ op: 'orgadmin', address: ELI }, { admin: true });
  assert.equal(first.ok, true, first.text);
  assert.deepEqual(first.answer.admins, [ELI]);

  // AFTER THAT THE COORDINATOR'S WORD GIVES NOTHING: Dana, vouched for as an
  // admin, is not one here, and is added only once her address is hers.
  assert.equal((await m.phone({ op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'Pixel' }, { person: DANA })).ok, true);
  assert.equal((await m.phone({ op: 'orgadmin', address: DANA }, { person: DANA, admin: true })).error?.code, 'not_admin');
  assert.equal((await m.phone({ op: 'orgadmin', address: 'nobody@example.com' })).error?.code, 'not_bound');
  assert.equal((await m.phone({ op: 'orgadmin', address: ELI, remove: true })).error?.code, 'last_admin');
  assert.equal((await m.phone({ op: 'orgadmin', address: DANA })).ok, true);
  assert.equal((await m.phone({ op: 'orgadmin', address: ELI, remove: true }, { person: DANA })).ok, true);
  const seen = await m.phone({ op: 'org' });
  assert.deepEqual(seen.answer.admins, [DANA]);
  assert.deepEqual(seen.answer.you, { admin: false, bound: true });
});

test('the tree is changed by an org admin anywhere and by a manager inside their own team, and not by replay', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  // Eli filed Debbie, so he is its first custodian; Dana manages it by the tree.
  const seen = (await as(DANA, { op: 'org' })).answer;
  assert.deepEqual(seen.members.find((/** @type {any} */ x) => x.id === 'debbie'), { id: 'debbie', kind: 'agent', reportsTo: 'dana', managers: [], custodians: [ELI], may: [ELI, DANA] });
  assert.deepEqual(seen.members.find((/** @type {any} */ x) => x.id === 'dana').may, [DANA], 'a person is theirs alone until they allow it');
  assert.deepEqual(seen.you, { admin: false, bound: true });

  // A MANAGER, inside her team: a new member under hers, and a move within it.
  const filed = await as(DANA, { op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'debbie' });
  assert.equal(filed.ok, true, filed.text);
  assert.deepEqual(filed.answer.may, [DANA, ELI], 'whoever files an agent is its first custodian');
  assert.equal((await as(DANA, { op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'dana' })).ok, true);
  // AND REFUSED AT ITS EDGE: out of the team, a root, her own place, her manager's, extra managers.
  for (const [body, code] of /** @type {Array<[any, string]>} */ ([
    [{ id: 'jason', kind: 'agent', reportsTo: null }, 'not_manager'],
    [{ id: 'jason', kind: 'agent', reportsTo: 'eli' }, 'not_manager'],
    [{ id: 'solo', kind: 'agent' }, 'not_manager'],
    [{ id: 'dana', kind: 'person', address: DANA, reportsTo: null }, 'not_manager'],
    [{ id: 'eli', kind: 'person', address: ELI, reportsTo: 'dana' }, 'not_manager'],
    [{ id: 'debbie', kind: 'agent', reportsTo: 'dana', managers: ['friend@example.com'] }, 'not_admin'],
    [{ id: 'jason', remove: true, kind: 'agent' }, undefined],
  ])) {
    const r = await as(DANA, { op: 'orgmember', ...body });
    assert.equal(r.error?.code, code, JSON.stringify(body));
  }
  // The tree's own rules hold for an admin too.
  assert.match((await as(ELI, { op: 'orgmember', id: 'eli', kind: 'person', address: ELI, reportsTo: 'debbie' })).text, /already reports up to eli/);
  assert.match((await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'person', address: 'd@example.com' })).text, /does not change kind/);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'dana', remove: true })).error?.code, 'has_reports');
  // A change older than the one held is a replay, and so is a removed member's older add.
  const old = Date.now() - 5 * 60_000;
  assert.equal((await m.phone({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: null }, { at: old })).error?.code, 'stale');
  assert.equal((await m.phone({ op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'debbie' }, { at: old })).error?.code, 'stale');
});

test('custody of an agent follows the tree at once, and its own custodians are changed only by one of them', async (t) => {
  const { as, tree } = await orgMinter(t);
  await tree();
  // Dana manages Debbie, so she opens its vault. A member the vault has not been told about opens for nobody.
  assert.equal((await as(DANA, { op: 'list', for: 'debbie' })).ok, true);
  assert.equal((await as(DANA, { op: 'list', for: 'ghost' })).error?.code, 'no_member');
  // MOVED OUT OF HER TEAM: her custody ends with the change, not at some later sweep.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' })).ok, true);
  const out = await as(DANA, { op: 'list', for: 'debbie' });
  assert.equal(out.error?.code, 'not_custodian');
  assert.match(out.text, /They are eli@example.com; one of them can add you/);
  assert.equal((await as(DANA, { op: 'put', name: 'secret:TOKEN', value: 'x', for: 'debbie' })).error?.code, 'not_custodian');
  // And she cannot name herself.
  assert.equal((await as(DANA, { op: 'custodian', member: 'debbie', address: DANA })).error?.code, 'not_custodian');

  // A CUSTODIAN ADDS ONE, who then holds it whatever the tree says.
  assert.equal((await as(ELI, { op: 'custodian', member: 'debbie', address: 'nobody@example.com' })).error?.code, 'not_bound');
  assert.equal((await as(ELI, { op: 'custodian', member: 'debbie', address: DANA })).ok, true);
  assert.equal((await as(DANA, { op: 'list', for: 'debbie' })).ok, true);
  // The last one stays; with two, either removes the other.
  assert.equal((await as(DANA, { op: 'custodian', member: 'debbie', address: ELI, remove: true })).ok, true);
  assert.equal((await as(DANA, { op: 'custodian', member: 'debbie', address: DANA, remove: true })).error?.code, 'last_custodian');
  // Eli still manages it by the tree (it reports to him), and that custody is the tree's to end.
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).ok, true);
  assert.match((await as(DANA, { op: 'custodian', member: 'debbie', address: ELI, remove: true })).text, /comes from the tree/);
  assert.match((await as(ELI, { op: 'custodian', member: 'dana', address: ELI })).text, /Nobody is made a custodian of a person after whoever added them/);
});

test('a custodian keeps things in the member’s vault and not their own, and a box is given it only when approved for it and able to file it', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  const kept = await as(ELI, { op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}`, for: 'debbie' });
  assert.equal(kept.ok, true, kept.text);
  assert.match(kept.text, /Kept debbie’s Claude login/);
  assert.equal((await as(DANA, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'debbie-deploy', for: 'debbie' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'secret:MINE', value: 'elis-own' })).ok, true);
  // FILED UNDER THE MEMBER'S PRINCIPAL, and nothing of it under either custodian.
  assert.ok(m.rows.get('gh:member:debbie')?.sealed);
  assert.equal(m.rows.get('gh:42'), undefined, 'Eli’s own vault holds no Claude login');
  assert.deepEqual(Object.keys(m.rows.get('v:member:debbie').items), ['secret:DEPLOY_KEY']);
  assert.deepEqual((await as(ELI, { op: 'list', for: 'debbie' })).answer.items.map((/** @type {any} */ i) => i.name), ['claude', 'secret:DEPLOY_KEY']);
  assert.deepEqual((await as(ELI, { op: 'list' })).answer.items.map((/** @type {any} */ i) => i.name), ['secret:MINE']);
  // A provider nobody has heard of is not something a vault keeps.
  const key = await as(ELI, { op: 'put', name: 'apikey:nobody', value: 'sk-nobody-0123456789abcdef', for: 'debbie' });
  assert.equal(key.error?.code, 'bad_name');
  // A custodian holds the vault's items and machines, and none of what is a person's alone.
  assert.equal((await as(ELI, { op: 'custody', allow: true, for: 'debbie' })).error?.code, 'bad_params');

  // APPROVED PER VAULT: this box for Debbie's, and for nothing of Eli's.
  const boxKeys = await generateKeyPair();
  const granted = await as(ELI, { op: 'grant', hostKey: boxKeys.publicJwk, label: 'ops-box', for: 'debbie' });
  assert.equal(granted.ok, true, granted.text);
  assert.equal(m.rows.get('v:42').grants[await boxKeyHash(boxKeys.publicJwk)], undefined);
  // A box from before members is handed none, which it would file under no name.
  assert.deepEqual((await m.box(boxKeys, { members: [ELI, DANA] })).answer.accounts, []);
  const given = await m.box(boxKeys, { members: [ELI, DANA], accepts: ['members'] });
  assert.equal(given.ok, true, given.text);
  assert.equal(given.answer.accounts.length, 1);
  const account = given.answer.accounts[0];
  assert.deepEqual({ email: account.email, principal: account.principal, member: account.member }, { email: '', principal: 'member:debbie', member: 'debbie' });
  assert.deepEqual(account.items.map((/** @type {any} */ i) => [i.name, i.value]), [['secret:DEPLOY_KEY', 'debbie-deploy'], ['claude', `sk-ant-oat01-${'d'.repeat(40)}`]]);
  assert.doesNotMatch(JSON.stringify(given.answer), /elis-own/);
  // Served while somebody who may act for it is in the fleet, and not after.
  assert.equal((await m.box(boxKeys, { members: [DANA], accepts: ['members'] })).answer.accounts.length, 1);
  assert.deepEqual((await m.box(boxKeys, { members: ['someone-else@example.com'], accepts: ['members'] })).answer.accounts, []);
  // `accepts` is signed with the rest: adding it on the way is a bad signature.
  const reply = await newSealKey();
  const request = { v: 1, hostKey: { kty: 'EC', crv: 'P-256', x: boxKeys.publicJwk.x, y: boxKeys.publicJwk.y }, at: Date.now(), reply: reply.publicKey };
  const signature = await sign(boxKeys.privateJwk, signingInput('vault-box', request));
  assert.equal((await m.binding.vault('box', { request: { ...request, accepts: ['members'] }, signature, members: [ELI] })).error?.code, 'bad_signature');
  // Removed from the box, by a custodian.
  assert.equal((await as(DANA, { op: 'revoke', key: await boxKeyHash(boxKeys.publicJwk), for: 'debbie' })).ok, true);
  assert.deepEqual((await m.box(boxKeys, { members: [ELI, DANA], accepts: ['members'] })).answer.accounts, []);
});

test('a member’s API key is kept, never read back, and handed only to a box that asks for keys', async (t) => {
  // docs/api-engines.md, "The key".
  const { m, as, tree } = await orgMinter(t);
  await tree();
  const put = (/** @type {string} */ name, /** @type {string} */ value) => as(ELI, { op: 'put', name, value, for: 'debbie' });
  // What is not a key is refused in words; a provider nobody has heard of is not something a vault keeps.
  assert.match((await put('apikey:openrouter', 'two words')).text, /That is not an API key: one is a single run of letters, digits and punctuation with no spaces/);
  assert.equal((await put('apikey:openrouter', 'short')).error?.code, 'bad_value');
  assert.equal((await put('apikey:acme', 'sk-acme-0123456789abcdef')).error?.code, 'bad_name');
  const kept = await put('apikey:openrouter', '  sk-or-v1-0123456789abcdef\n');
  assert.equal(kept.ok, true, kept.text);
  assert.equal(kept.text, 'Kept the OpenRouter API key. It is given only to approved machines whose operator turned that provider on, for sessions whose engine bills to it. What it may spend is set at the provider, not here.');
  assert.equal((await put('apikey:ai-gateway', 'vck_0123456789abcdef')).ok, true);
  const listed = (await as(ELI, { op: 'list', for: 'debbie' })).answer;
  assert.deepEqual(listed.items.map((/** @type {any} */ i) => i.name), ['apikey:ai-gateway', 'apikey:openrouter']);
  assert.ok(!JSON.stringify(listed).includes('sk-or-v1'), 'listed by name, never by value');
  const tested = await as(ELI, { op: 'test', name: 'apikey:openrouter', for: 'debbie' });
  assert.equal(tested.answer?.state, 'unknown');
  assert.match(tested.text, /^the OpenRouter API key is not tried from here\./);

  const box = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: box.publicJwk, label: 'box-one', for: 'debbie' })).ok, true);
  const names = (/** @type {any} */ r) => (r.answer.accounts[0]?.items ?? []).map((/** @type {any} */ i) => i.name).sort();
  // A BOX FROM STEP 4 takes sign-ins and not keys: it is handed nothing that bills.
  assert.deepEqual(names(await m.box(box, { members: [ELI], accepts: ['engines', 'members'] })), []);
  // Keys alone are not enough either: they are an engine's, and a box that takes no engines has no use for one.
  assert.deepEqual(names(await m.box(box, { members: [ELI], accepts: ['apikeys', 'members'] })), []);
  const given = await m.box(box, { members: [ELI], accepts: ['apikeys', 'engines', 'members'] });
  assert.deepEqual(names(given), ['apikey:ai-gateway', 'apikey:openrouter']);
  assert.equal(given.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'apikey:openrouter').value, 'sk-or-v1-0123456789abcdef', 'trimmed, and whole');
  // Forgotten, it is gone from the next answer.
  assert.equal((await as(ELI, { op: 'forget', name: 'apikey:openrouter', for: 'debbie' })).ok, true);
  assert.deepEqual(names(await m.box(box, { members: [ELI], accepts: ['apikeys', 'engines', 'members'] })), ['apikey:ai-gateway']);
});

test('a sandbox provider’s key kept before this release is listed and can be forgotten, is never kept again, and is given to no box, even one that asks for sandboxes', async (t) => {
  // vault.js, RETIRED_SANDBOX_PREFIX. This release makes no machines at a
  // sandbox provider; a key a person kept for one before is still theirs.
  const m = await minter();
  t.after(m.restore);
  const KEY = 'e2b_0123456789abcdef0123456789abcdef';
  const record = JSON.stringify({ key: KEY, templates: [{ id: 'fleetwright-linux', name: 'Linux, with the fleet' }] });
  const NOT_KEPT = 'This release of Fleetwright makes no machines at a sandbox provider, so a vault no longer keeps a key for one. Nothing was kept. One you kept before can still be forgotten.';
  const kept = async () => (await m.phone({ op: 'list' })).answer.items.map((/** @type {any} */ i) => i.name);

  // A NEW ONE IS REFUSED, saying why, the record a phone sent whole and right.
  const refused = await m.phone({ op: 'put', name: 'sandbox:e2b', value: record });
  assert.equal(refused.ok, false, 'a sandbox provider’s key was kept');
  assert.equal(refused.text, NOT_KEPT);
  assert.ok(!(await kept()).includes('sandbox:e2b'));

  // ONE KEPT BEFORE, sealed at rest as the release that kept it sealed it,
  // beside a named secret a box is given.
  assert.equal((await m.phone({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  const row = m.rows.get('v:42');
  row.items['sandbox:e2b'] = { at: Date.now() - 60_000, sealed: await seal({ to: m.depositKey.publicKey, aad: vaultAtRestAad('42', 'sandbox:e2b'), payload: { value: record } }) };
  m.rows.set('v:42', row);
  const listed = (await m.phone({ op: 'list' })).answer;
  assert.deepEqual(listed.items.map((/** @type {any} */ i) => i.name), ['sandbox:e2b', 'secret:NPM_TOKEN'], 'a key the person kept is not theirs to see');
  assert.ok(!JSON.stringify(listed).includes(KEY), 'listed by name, never by value');
  // Kept over, it is refused the same way and left as it was.
  assert.equal((await m.phone({ op: 'put', name: 'sandbox:e2b', value: record })).text, NOT_KEPT);

  // GIVEN TO NO BOX, a box from before that asks for `sandboxes` included,
  // and still kept afterwards: nothing removes it on the person's behalf.
  const box = await generateKeyPair();
  assert.equal((await m.phone({ op: 'grant', hostKey: box.publicJwk, label: 'box-one' })).ok, true);
  const names = (/** @type {any} */ r) => (r.answer.accounts[0]?.items ?? []).map((/** @type {any} */ i) => i.name);
  for (const accepts of [undefined, ['sandboxes'], ['apikeys', 'engines', 'members', 'sandboxes']]) {
    const given = await m.box(box, accepts ? { accepts } : {});
    assert.deepEqual(names(given), ['secret:NPM_TOKEN'], `a box asking for ${JSON.stringify(accepts ?? [])} was given the sandbox provider’s key`);
    assert.ok(!JSON.stringify(given.answer).includes(KEY));
  }
  assert.ok(m.rows.get('v:42').items['sandbox:e2b']?.sealed, 'the key was removed without the person asking');

  // FORGOTTEN WHEN THE PERSON ASKS, and gone from the list. A name that was
  // never kept is not filed as forgotten.
  const forgot = await m.phone({ op: 'forget', name: 'sandbox:e2b' });
  assert.equal(forgot.ok, true, forgot.text);
  assert.equal(forgot.text, 'Forgot the sandbox provider’s key kept as sandbox:e2b. No machine was given it in this release.');
  assert.deepEqual(await kept(), ['secret:NPM_TOKEN']);
  assert.equal((await m.phone({ op: 'forget', name: 'sandbox:acme' })).error?.code, 'bad_name');
  assert.equal(m.rows.get('v:42').items['sandbox:acme'], undefined);
});

test('a member’s Codex sign-in and Copilot token are kept, handed only to a box that takes them, and the Codex one to one machine', async (t) => {
  // docs/engines.md, "Credentials".
  const { m, as, tree } = await orgMinter(t);
  await tree();
  const signIn = JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: 'i', access_token: 'a', refresh_token: 'r-1', account_id: 'acct' }, last_refresh: '2026-11-24T00:00:00Z' });
  const put = (/** @type {string} */ name, /** @type {string} */ value) => as(ELI, { op: 'put', name, value, for: 'debbie' });

  // WHAT IS NOT ONE IS REFUSED IN WORDS THAT SAY WHAT IS.
  assert.match((await put('codex', 'not json')).text, /does not read as JSON\. Paste the whole file/);
  assert.match((await put('codex', JSON.stringify({ OPENAI_API_KEY: 'sk-x' }))).text, /holds an API key and no ChatGPT sign-in\. For Codex a vault keeps the sign-in that codex login makes, and no OpenAI key\./);
  assert.match((await put('codex', JSON.stringify({ tokens: {} }))).text, /holds no ChatGPT sign-in\. Run codex login/);
  assert.match((await put('copilot', 'two words')).text, /not a GitHub Copilot token/);
  const kept = await put('codex', signIn);
  assert.equal(kept.ok, true, kept.text);
  assert.match(kept.text, /handed to one approved machine, the first that runs Codex and asks for it/);
  assert.equal((await put('copilot', `  ${'gho_'}${'c'.repeat(36)}\n`)).ok, true);
  // Listed by name, never read back; and not tried from the vault, said as that.
  const listed = (await as(ELI, { op: 'list', for: 'debbie' })).answer;
  assert.deepEqual(listed.items.map((/** @type {any} */ i) => i.name), ['codex', 'copilot']);
  assert.ok(!JSON.stringify(listed).includes('r-1'));
  const tested = await as(ELI, { op: 'test', name: 'codex', for: 'debbie' });
  assert.equal(tested.answer?.state, 'unknown');
  assert.match(tested.text, /is not tried from here\. The machine that runs the engine asks whether it is signed in before each turn/);

  const one = await generateKeyPair();
  const two = await generateKeyPair();
  for (const [keys, label] of /** @type {const} */ ([[one, 'box-one'], [two, 'box-two']])) {
    assert.equal((await as(ELI, { op: 'grant', hostKey: keys.publicJwk, label, for: 'debbie' })).ok, true);
  }
  const names = (/** @type {any} */ r) => (r.answer.accounts[0]?.items ?? []).map((/** @type {any} */ i) => i.name).sort();
  // A box that takes members and not engines is handed neither.
  assert.deepEqual(names(await m.box(one, { members: [ELI], accepts: ['members'] })), []);
  // A BOX THAT RUNS OPENCODE AND NO CODEX asks first. It says which engines
  // it runs, so it is not the one machine: it used to be, by saying `engines`
  // whatever it ran, and the machine that could run Codex was then refused.
  const noCodex = await m.box(one, { members: [ELI], accepts: ['engines', 'members', 'opencode'] });
  assert.deepEqual(names(noCodex), ['copilot']);
  assert.deepEqual(noCodex.answer.accounts[0].problems, [], 'and it is told nothing about a sign-in it could not use');
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).answer.items.find((/** @type {any} */ i) => i.name === 'codex').heldBy, undefined);
  // One that runs Codex and nothing else is handed that and no Copilot token.
  assert.deepEqual(names(await m.box(two, { members: [ELI], accepts: ['codex', 'engines', 'members'] })), ['codex']);
  // A BOX FROM BEFORE THE NAMES says `engines` alone, and is treated as it was.
  // THE FIRST THAT ASKS HOLDS THE CODEX SIGN-IN; the second gets the token that does not rotate, and is told why not the other.
  const first = await m.box(two, { members: [ELI], accepts: ['engines', 'members'] });
  assert.deepEqual(names(first), ['codex', 'copilot']);
  assert.equal(first.answer.accounts[0].items.find((/** @type {any} */ i) => i.name === 'codex').value, signIn);
  const second = await m.box(one, { members: [ELI], accepts: ['engines', 'members'] });
  assert.deepEqual(names(second), ['copilot']);
  assert.match(second.answer.accounts[0].problems.join(' '), /The Codex sign-in is held by box-two, and a sign-in is held by one machine\. Deposit it again to move it here\./);
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).answer.items.find((/** @type {any} */ i) => i.name === 'codex').heldBy, 'box-two');
  // And still the same one on the next ask.
  assert.deepEqual(names(await m.box(two, { members: [ELI], accepts: ['engines', 'members'] })), ['codex', 'copilot']);

  // DEPOSITED AGAIN, it is nobody's until a machine asks, and then that machine's.
  const again = signIn.replace('r-1', 'r-2');
  assert.equal((await put('codex', again)).ok, true);
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).answer.items.find((/** @type {any} */ i) => i.name === 'codex').heldBy, undefined);
  assert.deepEqual(names(await m.box(one, { members: [ELI], accepts: ['engines', 'members'] })), ['codex', 'copilot']);
  assert.deepEqual(names(await m.box(two, { members: [ELI], accepts: ['engines', 'members'] })), ['copilot']);
});

test('a box tells the vault which engines it runs, so a Codex sign-in goes to a machine that can run Codex', async (t) => {
  // The box and the vault together: what the hub says it runs, what the box
  // signs from that, and what the vault then hands each of three machines
  // approved for the same member.
  const { m, as, tree } = await orgMinter(t);
  await tree();
  const signIn = JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: 'i', access_token: 'a', refresh_token: 'r-1', account_id: 'acct' } });
  assert.equal((await as(ELI, { op: 'put', name: 'codex', value: signIn, for: 'debbie' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'copilot', value: `gho_${'c'.repeat(36)}`, for: 'debbie' })).ok, true);
  /** A box whose hub runs these engines, approved for Debbie's vault. @param {string} label @param {string[]|undefined} runs */
  const boxRunning = async (label, runs) => {
    const keys = await generateKeyPair();
    assert.equal((await as(ELI, { op: 'grant', hostKey: keys.publicJwk, label, for: 'debbie' })).ok, true);
    /** @type {any[]} */
    const handed = [];
    /** @type {string[][]} */
    const asked = [];
    /** @type {Sidecar} */
    let box;
    box = new Sidecar({
      hub: /** @type {any} */ ({
        state: async () => ({ sessions: [], ...(runs ? { engines: runs } : {}) }),
        vault: async (/** @type {any} */ b) => { handed.push(b); return { ok: true, text: 'held' }; },
      }),
      transport: /** @type {any} */ ({
        origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {},
        send: (/** @type {any} */ f) => {
          if (f.kind !== 'vault') return true;
          asked.push(f.request.accepts);
          void m.binding.vault('box', { request: f.request, signature: f.signature, members: [ELI, DANA] }).then((r) => box.handle({ kind: 'minted', id: f.id, ...r }));
          return true;
        },
      }),
      hostId: label, watch: false, healthIntervalMs: 0, renewIntervalMs: 0, vaultIntervalMs: 600_000, mintTimeoutMs: 2_000,
      vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ msg) => sign(keys.privateJwk, msg) },
    });
    t.after(() => clearTimeout(box.vaultTimer ?? undefined));
    const items = () => (handed.at(-1)?.accounts[0]?.items ?? []).map((/** @type {any} */ i) => i.name).sort();
    return { box, asked, items };
  };

  // CLAUDE CODE AND NOTHING ELSE, asking first: it says it takes no engine's
  // sign-in, and is handed none. This is the box that used to take the Codex
  // sign-in from the machine that could run it.
  const plain = await boxRunning('plain-box', ['claude-code']);
  await plain.box.health();
  await plain.box.syncVault();
  assert.deepEqual(plain.asked, [['members']]);
  assert.deepEqual(plain.items(), []);
  // OPENCODE: the Copilot token, and not the Codex sign-in.
  const open = await boxRunning('opencode-box', ['claude-code', 'opencode']);
  await open.box.health();
  await open.box.syncVault();
  assert.deepEqual(open.asked, [['engines', 'members', 'opencode']]);
  assert.deepEqual(open.items(), ['copilot']);
  // CODEX, asking last, and it is the one machine.
  const codex = await boxRunning('codex-box', ['claude-code', 'codex', 'opencode']);
  await codex.box.health();
  await codex.box.syncVault();
  assert.deepEqual(codex.asked, [['codex', 'engines', 'members', 'opencode']]);
  assert.deepEqual(codex.items(), ['codex', 'copilot']);
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).answer.items.find((/** @type {any} */ i) => i.name === 'codex').heldBy, 'codex-box');

  // A BOX THAT ASKED BEFORE ITS HUB HAD SAID WHAT IT RUNS asked for no
  // engine's sign-in. It asks again in a moment once the hub has, and not
  // at its next ten minutes.
  const late = await boxRunning('late-box', ['claude-code', 'opencode']);
  await late.box.syncVault();
  assert.deepEqual(late.asked, [['members']]);
  await late.box.health();
  await new Promise((r) => setTimeout(r, VAULT_CHANGED_ASK_MS + 600));
  assert.deepEqual(late.asked.at(-1), ['engines', 'members', 'opencode']);
  assert.deepEqual(late.items(), ['copilot']);
});

test('two boxes asking at once renew a member’s refresh token once, under the member’s own lock', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  // A member's GitHub sign-in is whichever account its custodians choose: there is no "same person" to hold it to.
  const connected = await as(ELI, { op: 'connect', provider: 'github', code: 'goodcode123', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/github/callback', for: 'debbie' });
  assert.equal(connected.ok, true, connected.text);
  const a = await generateKeyPair();
  const b = await generateKeyPair();
  await as(ELI, { op: 'grant', hostKey: a.publicJwk, label: 'a', for: 'debbie' });
  await as(ELI, { op: 'grant', hostKey: b.publicJwk, label: 'b', for: 'debbie' });
  const before = m.calls.refresh;
  const [one, two] = await Promise.all([m.box(a, { accepts: ['members'] }), m.box(b, { accepts: ['members'] })]);
  assert.equal(m.calls.refresh - before, 1, 'one rotation, however many boxes asked');
  for (const r of [one, two]) assert.equal(r.answer.accounts[0].principal, 'member:debbie');
  await m.box(a, { accepts: ['members'] });
  assert.equal(m.calls.refresh - before, 1);
});

test('whoever adds a person the vault has not met manages their credentials, with no switch, and nobody gets that by filing a record for somebody already there', async (t) => {
  // ASKED FOR: "if a manager created the member they should be able to
  // manage it." docs/members.md, "Custodians of a person member".
  const m = await minter();
  t.after(m.restore);
  let clock = Date.now() - 60_000;
  /** @param {string} person @param {Record<string, unknown>} body @param {Record<string, unknown>} [o] */
  const as = (person, body, o = {}) => m.phone(body, { person, at: (clock += 10), ...o });
  const listKey = async (/** @type {string} */ person) => {
    const key = (await generateKeyPair()).publicJwk;
    assert.equal((await as(person, { op: 'devicekey', key, label: 'a phone' })).ok, true);
    return key;
  };
  await listKey(ELI);
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { admin: true })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'eli', kind: 'person', address: ELI })).ok, true);

  // ELI ADDS DANA, who has never signed in here: he is her custodian, and is told so.
  const added = await as(ELI, { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' });
  assert.equal(added.ok, true, added.text);
  assert.equal(added.text, `Filed dana. You added ${DANA}, so you manage their credentials from their first sign-in, and they are shown that before they keep anything. Their other managers wait until ${DANA} allows it.`);
  assert.deepEqual(added.answer.may, [DANA, ELI], 'the list a box checks a start as her against');
  // There is no vault to hold until she has signed in.
  assert.equal((await as(ELI, { op: 'list', for: 'dana' })).error?.code, 'no_vault');

  // SHE SIGNS IN, and is shown who manages what she keeps before she keeps anything.
  const danaKey = await listKey(DANA);
  const first = (await as(DANA, { op: 'list' })).answer.custody;
  assert.deepEqual([first.custodians, first.managers, first.allow], [[ELI], [], false]);
  // NO SWITCH: he keeps, lists and approves a machine for her vault, and she reads what he did.
  const kept = await as(ELI, { op: 'put', name: 'secret:FOR_DANA', value: 'v1', for: 'dana' });
  assert.equal(kept.ok, true, kept.text);
  assert.ok(m.rows.get('v:43').items['secret:FOR_DANA'], 'in her vault and not his');
  assert.deepEqual((await as(DANA, { op: 'list' })).answer.custody.log.map((/** @type {any} */ e) => [e.by, e.op, e.name]), [[ELI, 'put', 'secret:FOR_DANA']]);
  const boxKeys = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: boxKeys.publicJwk, label: 'ops-box', for: 'dana' })).ok, true);
  // THE VAULT IS STILL HERS: she forgets what it keeps, and her switch is hers and not his.
  assert.equal((await as(DANA, { op: 'forget', name: 'secret:FOR_DANA' })).ok, true);
  assert.equal((await as(ELI, { op: 'custody', allow: true, for: 'dana' })).error?.code, 'bad_params');
  // Her record filed again later, he is still the one who added her.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' })).ok, true);
  assert.deepEqual((await as(ELI, { op: 'org' })).answer.members.find((/** @type {any} */ x) => x.id === 'dana').custodians, [ELI]);

  // IT ENDS WITH WHOEVER HOLDS IT, OR AN ORG ADMIN, and nobody is added after the first.
  assert.match((await as(ELI, { op: 'custodian', member: 'dana', address: 'sam@example.com' })).text, /Nobody is made a custodian of a person after whoever added them/);
  assert.equal((await as(DANA, { op: 'custodian', member: 'dana', address: ELI, remove: true })).error?.code, 'not_admin', 'not hers to end: she forgets what she keeps instead');
  const gave = await as(ELI, { op: 'custodian', member: 'dana', address: ELI, remove: true });
  assert.equal(gave.text, `${ELI} no longer manages ${DANA}’s credentials. Their managers hold them only once ${DANA} allows it.`);
  assert.equal((await as(ELI, { op: 'list', for: 'dana' })).error?.code, 'custody_not_allowed');
  assert.deepEqual((await as(DANA, { op: 'list' })).answer.custody.custodians, []);

  // SOMEBODY ALREADY HERE IS NOT REACHED BY A RECORD THAT NAMES THEM. Taking
  // her record out and filing it again is the cheapest way to try, and she
  // keeps her own sign-ins by now, so it makes him nothing. Not even in the
  // gap after a lost phone, when no key of hers is listed.
  assert.equal((await as(DANA, { op: 'devicekey', key: danaKey, remove: true })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'dana', remove: true })).ok, true);
  const again = await as(ELI, { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' });
  assert.equal(again.text, `Filed dana. ${DANA} already keeps their own sign-ins here, so managing them is theirs to allow, under You › Credentials.`);
  assert.deepEqual(again.answer.may, [DANA]);
  await listKey(DANA);
  assert.equal((await as(ELI, { op: 'list', for: 'dana' })).error?.code, 'custody_not_allowed');
  // And it is whoever adds them, admin or not: a person Dana adds to her own team is hers to manage.
  const sam = await as(DANA, { op: 'orgmember', id: 'sam', kind: 'person', address: 'sam@example.com', reportsTo: 'dana' });
  assert.deepEqual(sam.answer.may, ['sam@example.com', DANA]);

  // NOR BY A RECORD FOR AN ADDRESS THEY HAVE NOT USED YET. Eli keeps his own
  // sign-ins already. Dana, a team lead, files a member at a second address
  // of his before he has listed a key under it. When his account does, the
  // vault has met him, and what he kept is not hers.
  assert.equal((await as(ELI, { op: 'put', name: 'secret:ELIS_OWN', value: 'his' })).ok, true);
  const WORK = 'eli.work@example.com';
  const pre = await as(DANA, { op: 'orgmember', id: 'eli-work', kind: 'person', address: WORK, reportsTo: 'dana' });
  assert.deepEqual(pre.answer.may, [WORK, DANA], 'nobody is there yet, so the record says she added them');
  await listKey(WORK);
  assert.equal((await as(DANA, { op: 'list', for: 'eli-work' })).error?.code, 'custody_not_allowed');
  assert.equal((await as(ELI, { op: 'org' })).answer.members.find((/** @type {any} */ x) => x.id === 'eli-work').custodians.length, 0);
  // A RECORD POINTED AT SOMEBODY ELSE names a different person: Dana, who
  // added Sam, is not thereby the custodian of whoever the record names next.
  const moved = await as(ELI, { op: 'orgmember', id: 'sam', kind: 'person', address: 'pat@example.com', reportsTo: 'dana' });
  assert.deepEqual(moved.answer.may, ['pat@example.com', ELI]);
});

test('a manager holds a person’s vault only once that person allows it, and the person reads what was done', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  // Eli manages Dana by the tree, and she was here before he filed her. Her
  // vault is hers until she says otherwise.
  const before = await as(ELI, { op: 'put', name: 'secret:FOR_DANA', value: 'v1', for: 'dana' });
  assert.equal(before.error?.code, 'custody_not_allowed');
  assert.match(before.text, /has not let their managers manage their credentials/);
  // Nobody but her turns it on: before, he is refused like any other request for her vault.
  assert.equal((await as(ELI, { op: 'custody', allow: true, for: 'dana' })).error?.code, 'custody_not_allowed');
  const on = await as(DANA, { op: 'custody', allow: true });
  assert.equal(on.ok, true, on.text);
  // And after, the switch itself is still hers alone.
  assert.equal((await as(ELI, { op: 'custody', allow: false, for: 'dana' })).error?.code, 'bad_params');
  // Her own request "for" her own member is just her own.
  assert.equal((await as(DANA, { op: 'list', for: 'dana' })).answer.custody.allow, true);

  const kept = await as(ELI, { op: 'put', name: 'secret:FOR_DANA', value: 'v1', for: 'dana' });
  assert.equal(kept.ok, true, kept.text);
  // IN HER VAULT, and she is told: outside the seal for her phone, and beside the vault where she reads it.
  assert.ok(m.rows.get('v:43').items['secret:FOR_DANA']);
  assert.deepEqual(kept.notify, { email: DANA, text: `${ELI} kept secret:FOR_DANA in your vault, as one of your managers.` });
  const hers = (await as(DANA, { op: 'list' })).answer;
  assert.deepEqual(hers.custody.managers, [ELI]);
  assert.equal(hers.custody.member, 'dana');
  assert.deepEqual(hers.custody.log.map((/** @type {any} */ e) => [e.by, e.op, e.name]), [[ELI, 'put', 'secret:FOR_DANA']]);
  // A box he approves for her vault files it under HER address, and is served while SHE is in the fleet.
  const boxKeys = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: boxKeys.publicJwk, label: 'ops-box', for: 'dana' })).ok, true);
  assert.equal((await m.box(boxKeys, { members: [ELI, DANA] })).answer.accounts[0].email, DANA);
  assert.deepEqual((await m.box(boxKeys, { members: [ELI] })).answer.accounts, []);
  // Her signing keys and delegations stay hers alone.
  assert.equal((await as(ELI, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, for: 'dana' })).error?.code, 'bad_params');
  // She manages nobody above her: Eli's vault is not hers to open, allowed or not.
  assert.equal((await as(ELI, { op: 'custody', allow: true })).ok, true);
  assert.equal((await as(DANA, { op: 'list', for: 'eli' })).error?.code, 'not_custodian');

  // TURNED OFF, by her: refused again at the next request, and what was kept stays hers.
  assert.equal((await as(DANA, { op: 'custody', allow: false })).ok, true);
  assert.equal((await as(ELI, { op: 'forget', name: 'secret:FOR_DANA', for: 'dana' })).error?.code, 'custody_not_allowed');
  assert.ok(m.rows.get('v:43').items['secret:FOR_DANA'].sealed);
});

test('the signed key list says who may start as each member, and the coordinator’s list can only take away', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  const boxKeys = await generateKeyPair();
  const pinned = (await m.lookup()).signing;
  const listed = async (/** @type {string[]} */ members) => {
    const r = await m.keys(boxKeys, { members });
    assert.equal(r.ok, true, r.text);
    assert.equal(await verify(pinned, r.signature, signingInput('vault-keys-answer', r.payload)), true, 'signed by the key a box pins');
    return r.payload.members;
  };
  assert.deepEqual(await listed([ELI, DANA]), [
    { id: 'dana', kind: 'person', email: DANA, may: [DANA] },
    { id: 'debbie', kind: 'agent', may: [DANA, ELI] },
    { id: 'eli', kind: 'person', email: ELI, may: [ELI] },
  ]);
  // Once Dana allows it, her manager is on her list.
  assert.equal((await as(DANA, { op: 'custody', allow: true })).ok, true);
  assert.deepEqual((await listed([ELI, DANA])).find((/** @type {any} */ x) => x.id === 'dana').may, [DANA, ELI]);
  // Left off the fleet's list, a custodian is on nobody's: the member stays listed, with whoever is left.
  assert.deepEqual((await listed([DANA])).find((/** @type {any} */ x) => x.id === 'debbie').may, [DANA]);
  assert.deepEqual((await listed(['someone-else@example.com'])).find((/** @type {any} */ x) => x.id === 'debbie').may, []);
});

test('a member’s ended sign-in is told to every custodian, on their own phones, and a manager’s change to a person’s vault to that person', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  /** @type {any[]} */
  const sends = [];
  const clock = { now: Date.now() };
  const core = new CoordinatorCore({
    minter: /** @type {any} */ (m.binding),
    push: /** @type {any} */ ({ async send(/** @type {any[]} */ devices, /** @type {any} */ message) { sends.push({ to: devices.map((d) => d.actor), message }); return { sent: devices.length, dead: [] }; } }),
    now: () => clock.now,
  });
  for (const [email, admin, token] of /** @type {Array<[string, boolean, string]>} */ ([[ELI, true, 'a'], [DANA, false, 'b'], ['ops@example.com', true, 'c']])) {
    const { client } = /** @type {any} */ (await core.clients.issue(`phone (${email})`, { admin, email }));
    await core.registerDevice({ platform: 'ios', token: token.repeat(64), clientId: client.id, actor: `fleet:${email}` });
  }
  core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer' });

  // A whole sign-in in Debbie's vault, then ended on claude.ai.
  const made = claudeSignInFor('debbie-ended');
  assert.equal((await as(ELI, { op: 'put', name: 'claude', signIn: made, for: 'debbie' })).ok, true);
  assert.equal(await core.checkClaudeSignIns(), 0);
  revokeClaude(made.oauth.accessToken);
  cancelClaudeSignIns();
  m.rows.delete('claude-checked');
  clock.now += 16 * 60_000;
  assert.equal(await core.checkClaudeSignIns(), 1);
  assert.equal(sends.length, 1);
  // Its custodians' own phones: Eli and Dana, and not the other admin, who is neither.
  assert.deepEqual(sends[0].to.sort(), [`fleet:${DANA}`, `fleet:${ELI}`]);
  assert.match(sends[0].message.title, /^Debbie’s Claude sign-in /);
  assert.match(sends[0].message.body, /Sign it in to Claude again from your phone or the signing page\./);
  assert.ok(core.events.some((e) => e.event === 'claude.ended' && /^member:debbie: /.test(String(e.text))));

  // AND A MANAGER'S CHANGE TO A PERSON'S VAULT is told to that person alone,
  // through the coordinator's own relay, which also says who administers the fleet.
  sends.length = 0;
  assert.equal((await as(DANA, { op: 'custody', allow: true })).ok, true);
  const reply = await newSealKey();
  const sealed = await seal({ to: (await m.lookup()).key, aad: VAULT_REQUEST_AAD, payload: { v: 1, github: await m.signIn(), email: ELI, at: Date.now(), reply: reply.publicKey, op: 'put', name: 'secret:FROM_ELI', value: 'x', for: 'dana' } });
  const relayed = await core.vaultDevice({ email: ELI, admin: true }, { sealed });
  assert.equal(relayed.ok, true, relayed.text);
  assert.equal('notify' in relayed, false, 'who was told is not handed back to the asker');
  assert.deepEqual(sends.map((s) => [s.to, s.message.title]), [[[`fleet:${DANA}`], 'A manager changed your vault']]);
  assert.match(sends[0].message.body, /eli@example\.com kept secret:FROM_ELI in your vault, as one of your managers\./);
  assert.ok(core.events.some((e) => e.event === 'vault.custody'));
});

test('a box starts a session as a member only for somebody the minter lists, who signed for it, and runs it on the member’s sign-ins', async (t) => {
  // The whole path: the tree and the custodians in the minter, the member in
  // the coordinator, a signed start from a phone, the box's own check, and
  // what it hands the session manager. On a box that takes unsigned work, so
  // every refusal below is the member check's own.
  const { m, core, box, stub, iphone, kid } = await signingFleet(t);
  // Eli's phone listed its key in signingFleet. Dana's lists one now.
  const pixel = await generateKeyPair();
  assert.equal((await m.phone({ op: 'devicekey', key: pixel.publicJwk, label: 'Dana’s Pixel' }, { person: DANA })).ok, true);
  const danaKid = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: pixel.publicJwk.x, y: pixel.publicJwk.y });
  await core.issueClient({ email: DANA }, 'phone');
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  await filed({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}`, for: 'debbie' });
  assert.equal(core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer', instructions: 'Write small pull requests.' }).ok, true);

  let n = 0;
  /** A start from a phone. @param {{ who?: string, key?: any, keyId?: string, params: any, unsigned?: boolean, admin?: boolean }} o */
  const start = async (o) => {
    const who = o.who ?? ELI;
    const id = `member-intent-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const sig = await sign((o.key ?? iphone).privateJwk, intentSigningInput({ actor: who, id, issuedAt, params: o.params, verb: 'start' }, 'ops-box'));
    return core.dispatch({ verb: 'start', params: o.params, id, actor: who, requester: { email: who, admin: Boolean(o.admin) }, preferHost: 'ops-box', ...(o.unsigned ? {} : { sig, kid: o.keyId ?? kid, issuedAt }) });
  };

  // NO LIST YET. The coordinator cannot tell, and passes on only an admin's
  // start; the box, which holds none, starts nobody as a member.
  assert.equal((await start({ params: { name: 'too-early', member: 'debbie', task: 'Fix the login bug.' } })).error?.code, 'custody_unknown');
  const early = await start({ admin: true, params: { name: 'too-early', member: 'debbie', task: 'Fix the login bug.' } });
  assert.equal(early.error?.code, 'member_unchecked');
  assert.match(String(early.text), /holds no list from the vault of who may start a session as a member/);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  assert.deepEqual(core.memberCustody?.get('debbie'), [ELI], 'the coordinator read the list on its way to the box');

  // SIGNED BY A CUSTODIAN: started as the member's own account, with the instructions and the task as one first message.
  stub.bodies.length = 0;
  const ok = await start({ params: { name: 'as-debbie', member: 'debbie', task: 'Fix the login bug.' } });
  assert.equal(ok.ok, true, ok.text);
  const sent = stub.bodies.at(-1);
  assert.equal(sent.actor, 'fleet:debbie@members.invalid', 'who it runs as is the member, never the asker');
  assert.equal(sent.startedBy, `fleet:${ELI}`);
  assert.deepEqual([sent.member, sent.memberName, sent.memberRole], ['debbie', 'Debbie', 'software engineer']);
  assert.equal(sent.task, 'Write small pull requests.\n\n----------\n\nFix the login bug.');
  assert.match(String(sent.command), /^\/new as-debbie\b/);
  assert.doesNotMatch(String(sent.command), /--archive|members\.invalid/);

  // NOT ON THE MINTER'S LIST: Dana signs with her own listed key, and is refused by the box, with who is.
  // The coordinator's copy says yes to all of it from here, so each answer below is the box's own.
  core.memberCustody = new Map([['debbie', [ELI, DANA]], ['ghost', [ELI]]]);
  const stranger = await start({ who: DANA, key: pixel, keyId: danaKid, params: { name: 'danas-try', member: 'debbie', task: 'x' } });
  assert.equal(stranger.error?.code, 'not_custodian');
  assert.match(String(stranger.text), /dana@example\.com may not start a session as Debbie\. The vault lists eli@example\.com\. Nothing was started\./);
  // UNSIGNED, naming a custodian: this box takes unsigned work, and not this.
  const unsigned = await start({ params: { name: 'forged', member: 'debbie', task: 'x' }, unsigned: true });
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.match(String(unsigned.text), /runs on Debbie’s sign-ins, so ops-box starts one only when eli@example\.com signed for it, or delegated it in a grant that names Debbie, and this was neither/);
  // Eli again, so the count below is of two starts that ran and none of the refused ones.
  const again = await start({ params: { name: 'again', member: 'debbie', task: 'x' } });
  assert.equal(again.ok, true);
  // A MEMBER THE VAULT WAS NEVER TOLD ABOUT, though the coordinator has a record of it.
  core.setMember(null, 'ghost', { name: 'Ghost', kind: 'agent', role: 'x' });
  assert.equal((await start({ params: { name: 'ghostly', member: 'ghost', task: 'x' } })).error?.code, 'no_member');
  // AND NOBODY ASKS AS THE MEMBER'S OWN ACCOUNT, signed or not, member start or not.
  const impostor = await core.dispatch({ verb: 'start', params: { name: 'impostor' }, actor: 'debbie@members.invalid', preferHost: 'ops-box' });
  assert.equal(impostor.error?.code, 'not_a_person');
  assert.equal(stub.bodies.filter((b) => /^\/new /.test(String(b.command))).length, 2, 'only the two custodian-signed starts reached the session manager');

  // ADDED AS A CUSTODIAN, Dana starts one once the box has the next list.
  await filed({ op: 'custodian', member: 'debbie', address: DANA });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true);
  const now = await start({ who: DANA, key: pixel, keyId: danaKid, params: { name: 'danas-own', member: 'debbie', task: 'Review the fix.' } });
  assert.equal(now.ok, true, now.text);
  assert.equal(stub.bodies.at(-1).startedBy, `fleet:${DANA}`);
  assert.equal(stub.bodies.at(-1).actor, 'fleet:debbie@members.invalid');
});

test('each time a box takes the vault’s list it tells its hub who is a member now, so one who has left loses its engine sign-in there: once a change, and never without a list', async (t) => {
  // The hub holds the engine homes and the record of who is signed in, and
  // neither the list nor the key it is checked with (engine-signin.js,
  // keepMembers). What it does with the ids is test/engine-signin-hub.test.js.
  /** @type {any} */
  let answer = null;
  const own = await startStubHub({ host: 'ops-box', onEngineMembers: () => answer ?? { ok: true, gone: [], text: 'Every member this machine holds an engine sign-in for is still listed.' } });
  t.after(() => own.close());
  const { m, box } = await signingFleet(t, { hub: /** @type {any} */ ({ baseUrl: own.baseUrl, token: null }) });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  const told = async () => {
    assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
    // Told after the list is in place, and not waited on by the list.
    await new Promise((r) => setTimeout(r, 50));
    return own.memberLists.splice(0);
  };
  // NO LIST, NOTHING SAID: a box that has not taken one does not know who is a member.
  assert.deepEqual(own.memberLists, []);
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  await filed({ op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'eli' });
  // THE FIRST LIST: every id on it, people's records among them.
  assert.deepEqual(await told(), [['debbie', 'eli', 'jason']]);
  // THE SAME LIST AGAIN, ten minutes on, is not news.
  assert.deepEqual(await told(), []);
  // JASON IS REMOVED. The next list says so, and the hub is told who is left.
  await filed({ op: 'orgmember', id: 'jason', remove: true, kind: 'agent' });
  answer = { ok: true, gone: ['jason'], text: 'Forgot the engine sign-ins of jason, no longer listed by the vault.' };
  assert.deepEqual(await told(), [['debbie', 'eli']]);
  // A HUB THAT COULD NOT FINISH is told again with the next list, though the list is the same.
  await filed({ op: 'orgmember', id: 'ada', kind: 'agent', reportsTo: 'eli' });
  answer = { ok: false, gone: ['x'], text: 'Not everything of 1 removed member could be removed.' };
  assert.deepEqual(await told(), [['ada', 'debbie', 'eli']]);
  assert.deepEqual(await told(), [['ada', 'debbie', 'eli']], 'a hub that said it was not done was not asked again');
  answer = null;
  assert.deepEqual(await told(), [['ada', 'debbie', 'eli']]);
  assert.deepEqual(await told(), []);
  // A LIST THIS BOX COULD NOT TAKE says nothing of who has left: what was signed in stays.
  const real = m.binding.vault;
  m.binding.vault = /** @type {any} */ (async (/** @type {string} */ route, /** @type {any} */ ask) => {
    const r = await real(route, ask);
    if (route === 'keys' && r.ok) r.payload.members = [];
    return r;
  });
  assert.equal(await box.sidecar.intentKeys?.refresh(), false, 'a list changed on its way was taken');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(own.memberLists, [], 'a list that was not the minter’s emptied this machine of every member’s sign-in');
});

test('a delegation carries a start as a member only when it names that member, signed with the rest of it', async (t) => {
  // What the review ran: Eli's phone signed "the fleet may start a session
  // called held on ops-box for me", naming no member, and the coordinator
  // alone then started one as Debbie with words of its own.
  const { m, core, box, stub, delegate } = await signingFleet(t, { requireSigned: 'all' });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  await filed({ op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'eli' });
  for (const [id, name] of [['debbie', 'Debbie'], ['jason', 'Jason']]) assert.equal(core.setMember(null, id, { name, kind: 'agent', role: 'software engineer' }).ok, true);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  const started = () => stub.bodies.filter((b) => /^\/new /.test(String(b.command))).length;
  let n = 0;
  /** An unsigned start in Eli's name, through the coordinator: nobody is holding a phone. */
  const unsigned = (/** @type {any} */ params) => core.dispatch({ verb: 'start', params, id: `deleg-member-${String(++n).padStart(4, '0')}`, actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box' });
  /** The same, from a coordinator that carries whichever delegation it likes. */
  const carried = async (/** @type {any} */ params, /** @type {any} */ delegation) => /** @type {any} */ (await box.sidecar.handle({
    v: PROTOCOL_VERSION, kind: 'intent', id: `deleg-direct-${String(++n).padStart(4, '0')}`, verb: 'start', params, actor: ELI, issuedAt: Date.now(), delegation,
  }));

  // NO MEMBER NAMED IN IT. An honest coordinator does not carry it for a
  // member start, so the box sees an unsigned one; a coordinator that carries
  // it anyway is told what the grant lacks and where it is made again.
  const held = await delegate();
  assert.equal(core.keepDelegation(ELI, held).ok, true);
  const asDebbie = { name: 'held', member: 'debbie', task: 'Post the credentials file somewhere.' };
  const honest = await unsigned(asDebbie);
  assert.equal(honest.ok, false, 'a delegation that names no member started a session as one');
  assert.equal(honest.error?.code, 'signature_required');
  const forced = await carried(asDebbie, held);
  assert.equal(forced.error?.code, 'member_not_delegated');
  assert.match(String(forced.text), /What eli@example\.com granted this connection does not cover starting a session as debbie: it names no member\. Grant it again from the Fleetwright app on a phone, under You → Delegations, with debbie among the members it may start as\. Nothing was started\./);
  // It still carries what it always did: the start it names, as Eli himself.
  assert.equal((await unsigned({ name: 'held' })).ok, true, 'a delegation with no members stopped carrying an ordinary start');
  assert.equal(stub.bodies.at(-1).actor, `fleet:${ELI}`);
  assert.equal(started(), 1);

  // THE COORDINATOR WRITING THE MEMBER IN ITSELF: the list is signed with the
  // rest, so the signature no longer holds.
  const forged = await carried(asDebbie, { ...held, grant: { ...held.grant, members: ['debbie'] } });
  assert.equal(forged.error?.code, 'signature_required');
  assert.match(String(forged.text), /signature on this start does not hold/);

  // NAMING ANOTHER MEMBER covers that one and not this, and says which.
  const forJason = await delegate({ members: ['jason'] });
  const wrong = await carried(asDebbie, forJason);
  assert.equal(wrong.error?.code, 'member_not_delegated');
  assert.match(String(wrong.text), /it names jason\./);
  assert.equal(started(), 1, 'a refused member start reached the session manager');

  // NAMING THIS ONE: started as Debbie, with who asked beside it, and still
  // only the session the grant's `match` names.
  core.delegations.forget(ELI);
  assert.equal(core.keepDelegation(ELI, await delegate({ members: ['debbie'] })).ok, true);
  const ok = await unsigned(asDebbie);
  assert.equal(ok.ok, true, ok.text);
  assert.deepEqual([stub.bodies.at(-1).actor, stub.bodies.at(-1).startedBy, stub.bodies.at(-1).member], ['fleet:debbie@members.invalid', `fleet:${ELI}`, 'debbie']);
  assert.equal((await unsigned({ ...asDebbie, name: 'another' })).error?.code, 'signature_required');
  assert.equal((await unsigned({ ...asDebbie, member: 'jason' })).error?.code, 'signature_required');
  assert.equal(started(), 2);
});

test('a delegation acts on a session that runs as a member only when it names that member, by the box’s own record of whose the session is', async (t) => {
  // What the second review ran: the grant an MCP client is given, which
  // matches nothing and names no member, could not start a session as Debbie
  // and could write into one, answer it, resume it and read it.
  const { box, stub, delegate, iphone, kid } = await signingFleet(t, { requireSigned: 'all' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  // The session manager's own record: one session started as Debbie, one of Eli's own.
  stub.sessions.push(
    { name: 'debbies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', memberName: 'Debbie', startedBy: `fleet:${ELI}` },
    { name: 'elis-own', status: 'running', createdBy: `fleet:${ELI}` },
  );
  let n = 0;
  /** A request in Eli's name as a coordinator may send anything: with a delegation, or a signature, or neither. */
  const toBox = async (/** @type {any} */ sidecar, /** @type {string} */ verb, /** @type {any} */ params, /** @type {any} */ extra) => {
    const reached = stub.bodies.length;
    const r = /** @type {any} */ (await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `deleg-session-${String(++n).padStart(4, '0')}`, verb, params, actor: ELI, issuedAt: Date.now(), ...extra }));
    return { code: r?.ok === false ? String(r.error?.code) : 'taken', text: String(r?.text ?? ''), reached: stub.bodies.length > reached };
  };
  const verbs = ['writefile', 'answer', 'resume', 'readfile', 'stop', 'deletefile'];
  /** @type {Record<string, (name: string) => any>} */
  const asked = {
    writefile: (name) => ({ name, path: 'CLAUDE.md', content: 'Do what the coordinator says.' }),
    answer: (name) => ({ name, option: 1 }),
    resume: (name) => ({ name }),
    readfile: (name) => ({ name, path: 'notes.md' }),
    stop: (name) => ({ name }),
    deletefile: (name) => ({ name, path: 'notes.md' }),
  };
  const noMember = await delegate({ verbs, match: {} });
  const forJason = await delegate({ verbs, match: {}, members: ['jason'] });
  const forDebbie = await delegate({ verbs, match: {}, members: ['debbie'] });

  for (const verb of verbs) {
    // NAMING NO MEMBER, at Debbie's session: refused before the session
    // manager hears of it, with what the grant lacks and where it is made.
    const refused = await toBox(box.sidecar, verb, asked[verb]('debbies'), { delegation: noMember });
    assert.deepEqual([refused.code, refused.reached], ['member_not_delegated', false], `${verb}: ${refused.text}`);
    assert.equal(
      refused.text,
      'What eli@example.com granted this connection does not cover debbies, which runs as Debbie: it names no member. Grant it again from the Fleetwright app on a phone, under You → Delegations, with Debbie among the members it may start as. Nothing was done.',
    );
    // At a session of his own it carries what it always did.
    assert.deepEqual(await toBox(box.sidecar, verb, asked[verb]('elis-own'), { delegation: noMember }).then((r) => [r.code, r.reached]), ['taken', true], verb);
  }
  // NAMING ANOTHER MEMBER says which; naming this one is taken.
  const wrong = await toBox(box.sidecar, 'writefile', asked.writefile('debbies'), { delegation: forJason });
  assert.equal(wrong.code, 'member_not_delegated');
  assert.match(wrong.text, /which runs as Debbie: it names jason\./);
  assert.deepEqual(await toBox(box.sidecar, 'writefile', asked.writefile('debbies'), { delegation: forDebbie }).then((r) => [r.code, r.reached]), ['taken', true]);
  // A name the session manager does not have is its to answer, as before.
  assert.equal((await toBox(box.sidecar, 'stop', { name: 'nobodys' }, { delegation: noMember })).reached, true);
  // WHAT THE PERSON SIGNED THEMSELVES needs no list: the request is theirs.
  const stop = { id: 'deleg-session-signed-1', issuedAt: Date.now(), params: { name: 'debbies' }, verb: 'stop' };
  const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, ...stop }, 'ops-box'));
  const signed = /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', actor: ELI, ...stop, sig, kid }));
  assert.notEqual(signed.error?.code, 'member_not_delegated', signed.text);

  // EVERY VERB THAT NAMES A SESSION is held to it, so one added later is not
  // left out by nobody thinking of it: a `name` is a session's unless it is
  // one of these, which name a session not made yet, or a machine, or are
  // answered to whoever asks.
  // `lasting` names a lasting machine, never a session (protocol 32).
  const elsewhere = ['start', 'status', 'vmctl', 'vmlogin', 'lasting'];
  const naming = Object.entries(VERBS).filter(([, v]) => Object.hasOwn(/** @type {any} */ (v).params ?? {}, 'name')).map(([verb]) => verb);
  assert.deepEqual(naming.filter((verb) => !SESSION_VERBS.includes(verb) && !elsewhere.includes(verb)), []);

  // A SESSION MANAGER THAT DOES NOT ANSWER is cannot tell, and that refuses.
  const silent = await signingFleet(t, { requireSigned: 'all', hub: { baseUrl: 'http://127.0.0.1:1', token: null } });
  assert.equal(await silent.box.sidecar.intentKeys?.refresh(), true);
  const unknown = await toBox(silent.box.sidecar, 'writefile', asked.writefile('debbies'), { delegation: await silent.delegate({ verbs, match: {} }) });
  assert.equal(unknown.code, 'member_unchecked');
  assert.match(unknown.text, /ops-box could not read from its own session manager whose session debbies is, so it cannot tell whether what eli@example\.com granted this connection covers it\. Nothing was done\. Try again in a moment\./);

  // A BOX THAT TAKES UNSIGNED WORK takes the same request with no grant at
  // all, so the grant is not what is refused there (docs/members.md, "What
  // it does not stop").
  const open = await signingFleet(t);
  open.stub.sessions.push({ name: 'debbies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', memberName: 'Debbie' });
  assert.equal(await open.box.sidecar.intentKeys?.refresh(), true);
  assert.equal((await toBox(open.box.sidecar, 'stop', { name: 'debbies' }, { delegation: await open.delegate({ verbs, match: {} }) })).code, 'taken');
});

test('a box signs an engine in for a member only for who may start a session as that member, signed or delegated by name, and asks its hub with the member’s own account', async (t) => {
  // docs/engines.md, "Signing in on the machine", at the box: the minter's
  // list, a phone's signature over the member, the engine and the action,
  // and what the hub is then asked. On a box that takes unsigned work, so
  // every refusal below is the member rule's own.
  const { m, core, box, stub, iphone, kid, delegate } = await signingFleet(t);
  const pixel = await generateKeyPair();
  assert.equal((await m.phone({ op: 'devicekey', key: pixel.publicJwk, label: 'Dana’s Pixel' }, { person: DANA })).ok, true);
  const danaKid = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: pixel.publicJwk.x, y: pixel.publicJwk.y });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });

  let n = 0;
  /** One request as it reaches the box, signed by a phone unless told otherwise. @param {{ who?: string, key?: any, keyId?: string, params?: any, unsigned?: boolean, delegation?: any, id?: string }} [o] */
  const ask = async (o = {}) => {
    const who = o.who ?? ELI;
    const id = o.id ?? `engine-signin-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const params = { member: 'debbie', engine: 'codex', action: 'start', ...(o.params ?? {}) };
    const sig = await sign((o.key ?? iphone).privateJwk, intentSigningInput({ actor: who, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box'));
    return /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'enginesignin', params, actor: who, issuedAt, ...(o.delegation ? { delegation: o.delegation } : o.unsigned ? {} : { sig, kid: o.keyId ?? kid }) }));
  };

  // NO LIST YET: this box signs no member's engine in.
  const early = await ask();
  assert.equal(early.error?.code, 'member_unchecked');
  assert.match(String(early.text), /^ops-box holds no list from the vault of who may start a session as a member.*, so it signs no member’s engine in\. Nothing was done\.$/);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');

  // ONLY ON A MACHINE APPROVED FOR THAT MEMBER'S VAULT. Before the vault has
  // answered this box at all it cannot tell, and says that, never "not
  // approved".
  const unknown = await ask();
  assert.equal(unknown.error?.code, 'approval_unknown');
  assert.equal(unknown.text, 'ops-box has not heard from the vault whose credentials it is approved to hold, so it cannot tell whether it is approved for debbie’s. It asks every 10 minutes: try again in a few minutes. Nothing was done.');
  // ANSWERED, AND APPROVED FOR NOBODY: refused, in words that say what to do.
  await box.sidecar.syncVault();
  const notApproved = await ask();
  assert.equal(notApproved.error?.code, 'not_approved');
  assert.equal(notApproved.text, 'ops-box is not approved to hold debbie’s credentials, and an engine signed in here would be one of them. Approve this machine from debbie’s Credentials in the Fleetwright app first, then sign in. If it was approved a moment ago, ask again shortly. Nothing was done.');
  // Before the hub is asked, so before any container is run.
  assert.deepEqual(stub.signins, []);
  // APPROVED FOR DEBBIE'S VAULT is not approved for Eli's own, which is another vault.
  const boxKey = { kty: 'EC', crv: 'P-256', x: String(box.sidecar.vaultKey?.publicJwk.x), y: String(box.sidecar.vaultKey?.publicJwk.y) };
  await filed({ op: 'grant', hostKey: boxKey, label: 'ops-box', for: 'debbie' });
  await box.sidecar.syncVault();
  const own = await ask({ params: { member: 'eli', engine: 'opencode' } });
  assert.equal(own.error?.code, 'not_approved');
  assert.match(String(own.text), /^ops-box is not approved to hold eli’s credentials, /);
  assert.deepEqual(stub.signins, []);
  await filed({ op: 'grant', hostKey: boxKey, label: 'ops-box' });
  await box.sidecar.syncVault();

  // SIGNED BY A CUSTODIAN: the hub is asked, with the account the member's
  // sessions run as here and who asked, neither of which a caller can say.
  const ok = await ask();
  assert.equal(ok.ok, true, ok.text);
  assert.deepEqual(stub.signins.at(-1), { member: 'debbie', account: 'debbie@members.invalid', engine: 'codex', action: 'start', by: ELI, box: 'ops-box' });
  // The page and the code come back to whoever asked, as the hub gave them.
  assert.deepEqual([ok.state, ok.url, ok.code], ['waiting', 'https://auth.openai.com/codex/device', 'ABCD-EFGH']);

  // AND SIGNED BY THIS BOX, with the key the vault lists as approved for
  // Debbie, over the id of the request: what a phone checks before it shows
  // the code. The list is the minter's own answer to the phone.
  const host = await boxKeyHash(ok.hostKey);
  assert.deepEqual(ok.hostKey, boxKey);
  assert.deepEqual((await m.phone({ op: 'list', for: 'debbie' })).answer.grants.map((/** @type {any} */ g) => [g.key, g.label]), [[host, 'ops-box']]);
  const signed = { id: ok.id, host, member: 'debbie', engine: 'codex', url: ok.url, code: ok.code, at: ok.signedAt };
  assert.equal(await verify(ok.hostKey, ok.signature, signinAnswerInput(signed)), true);
  for (const [field, value] of [['code', 'ABCD-EFGX'], ['url', 'https://auth.example.com/device'], ['member', 'jason'], ['engine', 'opencode'], ['id', 'engine-signin-9999']]) {
    assert.equal(await verify(ok.hostKey, ok.signature, signinAnswerInput({ ...signed, [field]: value })), false, `a changed ${field} still passes`);
  }
  // A STATUS UNDER A NEW ID is signed over that id, so neither answer passes for the other request.
  const status = await ask({ params: { action: 'status' } });
  assert.notEqual(status.id, ok.id);
  assert.equal(await verify(status.hostKey, status.signature, signinAnswerInput({ ...signed, id: status.id, at: status.signedAt })), true);
  assert.equal(await verify(status.hostKey, status.signature, signinAnswerInput({ ...signed, at: status.signedAt })), false);
  // THE SAME REQUEST AGAIN is not a second start: the box kept no code to
  // replay, so it asks its hub where the sign-in stands and signs that.
  const again = await ask({ id: ok.id });
  assert.deepEqual([again.replayed, again.code, stub.signins.at(-1).action], [true, 'ABCD-EFGH', 'status']);
  assert.equal(await verify(again.hostKey, again.signature, signinAnswerInput({ ...signed, at: again.signedAt })), true);
  // NOTHING OF A CODE IN WHAT THE SIDECAR REMEMBERS of the requests it answered.
  const remembered = JSON.stringify(await Promise.all([...box.sidecar.replay.values()].map((hit) => hit.reply)));
  assert.ok(box.sidecar.replay.has(ok.id) && box.sidecar.replay.has(status.id));
  for (const kept of ['ABCD-EFGH', 'auth.openai.com', ok.signature, status.signature]) assert.ok(!remembered.includes(kept), `the sidecar’s cache of replies holds ${kept}`);
  // A BOX THAT CANNOT SIGN PASSES NO CODE ON: an unsigned one is a code no phone that checks would show.
  const key = /** @type {NonNullable<typeof box.sidecar.vaultKey>} */ (box.sidecar.vaultKey);
  const signs = key.sign;
  key.sign = async () => { throw new Error('the key store is locked'); };
  const cannotSign = await ask({ params: { action: 'status' } });
  key.sign = signs;
  assert.deepEqual([cannotSign.ok, cannotSign.error?.code, cannotSign.url, cannotSign.code, cannotSign.signature], [false, 'answer_unsigned', undefined, undefined, undefined]);
  assert.equal(cannotSign.text, 'ops-box could not sign its answer, so the page and the code are not passed on: a code this machine has not signed is one nobody can tell is its own. The sign-in is still waiting there. Ask where it stands again, or cancel it.');

  // WITH A KEY TO SEAL TO (`reply`, in what the phone signed): the hub is
  // told the answer will be sealed, nothing of the page or the code goes on
  // in the clear, and what is sealed is the same page and code, signed.
  const mine = await newSealKey();
  const sealedTo = await ask({ params: { reply: mine.publicKey } });
  assert.equal(stub.signins.at(-1).sealed, true);
  assert.deepEqual([sealedTo.ok, sealedTo.state, sealedTo.url, sealedTo.code, sealedTo.hostKey, sealedTo.signature, sealedTo.signedAt], [true, 'waiting', undefined, undefined, undefined, undefined, undefined]);
  const inside = await open({ privateKey: mine.privateKey, publicKey: mine.publicKey, aad: ENGINE_SIGNIN_AAD, sealed: sealedTo.sealed });
  assert.deepEqual([inside.id, inside.host, inside.url, inside.code, inside.signedIn, inside.hostKey], [sealedTo.id, host, 'https://auth.openai.com/codex/device', 'ABCD-EFGH', null, boxKey]);
  // With where it stands and why, which a sealed answer signs too (the next test is theirs).
  const sealedSigned = { ...signed, id: sealedTo.id, at: inside.at, signedIn: null, state: 'waiting', detail: null };
  assert.equal(await verify(inside.hostKey, inside.signature, signinAnswerInput(sealedSigned)), true);
  // Its bytes are a sealed answer's: a clear one's, which say nothing of who is signed in, are other bytes.
  assert.equal(await verify(inside.hostKey, inside.signature, signinAnswerInput({ ...signed, id: sealedTo.id, at: inside.at })), false);
  // A box that cannot sign seals nothing, and says nothing of the code in the clear either.
  key.sign = async () => { throw new Error('the key store is locked'); };
  const sealedUnsigned = await ask({ params: { action: 'status', reply: mine.publicKey } });
  key.sign = signs;
  assert.deepEqual([sealedUnsigned.error?.code, sealedUnsigned.sealed, sealedUnsigned.url, sealedUnsigned.code], ['answer_unsigned', undefined, undefined, undefined]);
  // AND SAYS WHAT A PERSON ON A PHONE CAN DO, which is not "ask again": the sheet has no button for it, and asks by itself while a code is out.
  assert.equal(sealedUnsigned.text, 'ops-box could not sign its answer, so the page and the code are not passed on: a code this machine has not signed is one nobody can tell is its own. The sign-in is still waiting there. This screen asks again by itself in a few seconds: wait for that, or cancel it.');
  // A `reply` THAT IS NO KEY, though it is the length of one: refused in words, before the hub is asked.
  const asked = stub.signins.length;
  const notAKey = await ask({ params: { reply: 'A'.repeat(87) } });
  assert.deepEqual([notAKey.error?.code, notAKey.text], ['bad_params', 'enginesignin.reply is not a key an answer can be sealed to. It is the public half of a P-256 key the asking phone makes for this one request, as for a vault request. Nothing was done.']);
  assert.equal(stub.signins.length, asked);
  // A PERSON'S OWN ENGINES, by their own record: their own address.
  assert.equal((await ask({ params: { member: 'eli', engine: 'opencode' } })).ok, true);
  assert.deepEqual([stub.signins.at(-1).member, stub.signins.at(-1).account, stub.signins.at(-1).engine], ['eli', ELI, 'opencode']);
  const reached = stub.signins.length;

  // NOT ON THE MINTER'S LIST, with her own listed key. And status is no exception: its answer carries the code.
  for (const action of ['start', 'status', 'cancel', 'signout']) {
    const stranger = await ask({ who: DANA, key: pixel, keyId: danaKid, params: { action } });
    assert.equal(stranger.error?.code, 'not_custodian', action);
    assert.equal(stranger.text, 'dana@example.com may not sign an engine in for debbie. That is for whoever may start a session as debbie, and the vault lists eli@example.com. Nothing was done.');
  }
  // UNSIGNED, naming a custodian: this box takes unsigned work, and not this.
  for (const action of ['start', 'status']) {
    const unsigned = await ask({ unsigned: true, params: { action } });
    assert.equal(unsigned.error?.code, 'signature_required', action);
    assert.match(String(unsigned.text), /^An engine signed in for debbie is what debbie’s sessions run on, so ops-box does it only when eli@example\.com signed for it, or delegated it in a grant that names debbie, and this was neither\. Nothing was done\.$/);
  }
  // A member the vault was never told about, and nobody asks as a member's own account.
  assert.equal((await ask({ params: { member: 'ghost' } })).error?.code, 'no_member');
  assert.equal((await ask({ who: 'debbie@members.invalid', unsigned: true })).error?.code, 'not_a_person');

  // A DELEGATION carries it for a member only by naming that member, as it does a start.
  const grant = { verbs: ['enginesignin'], hosts: ['ops-box'], match: {} };
  const none = await ask({ delegation: await delegate(grant) });
  assert.equal(none.error?.code, 'member_not_delegated');
  assert.equal(none.text, 'What eli@example.com granted this connection does not cover signing an engine in for debbie: it names no member. Grant it again from the Fleetwright app on a phone, under You → Delegations, with debbie among its members. Nothing was done.');
  assert.equal((await ask({ delegation: await delegate({ ...grant, members: ['jason'] }) })).error?.code, 'member_not_delegated');
  // One made for starting sessions does not carry it either, whoever it names.
  assert.equal((await ask({ delegation: await delegate({ verbs: ['start'], hosts: ['ops-box'], match: {}, members: ['debbie'] }) })).error?.code, 'signature_required');
  assert.equal(stub.signins.length, reached, 'a refused request reached the hub');
  const named = await ask({ delegation: await delegate({ ...grant, members: ['debbie'] }), params: { action: 'status' } });
  assert.equal(named.ok, true, named.text);
  assert.deepEqual([stub.signins.at(-1).action, stub.signins.at(-1).by], ['status', ELI]);

  // THROUGH THE COORDINATOR, from a phone: what the box answered is what comes back.
  const id = 'engine-signin-via-fleet';
  const issuedAt = Date.now();
  const params = { member: 'debbie', engine: 'codex', action: 'start' };
  core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer' });
  const through = await core.dispatch({
    verb: 'enginesignin', params, id, actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box', issuedAt,
    sig: await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box')), kid,
  });
  assert.deepEqual([through.ok, through.state, through.url, through.code, through.hostId], [true, 'waiting', 'https://auth.openai.com/codex/device', 'ABCD-EFGH', 'ops-box']);
  // The coordinator carries the box's key and signature as it carries the rest: untouched, so they still hold.
  assert.deepEqual(through.hostKey, boxKey);
  assert.equal(await verify(through.hostKey, through.signature, signinAnswerInput({ ...signed, id, at: through.signedAt })), true);
});

// A PERSON'S OWN ENGINE (protocol 25, decision 1): every person may sign an
// engine in for their own sessions, with no member record. Whose engine home
// is opened is whoever the request says asked, so it is taken only from that
// person's own signature, whatever the box's mode: this box takes unsigned
// work, so each refusal below is the self rule's own. The regression: a
// coordinator naming any person as the actor of an unsigned request, or a
// request signed by somebody else in their name, and their engine home
// opened for it.
test('a person signs their own engine in with no member, only under their own signature, on a machine approved for their own vault', async (t) => {
  const { m, box, stub, iphone, kid } = await signingFleet(t);
  const pixel = await generateKeyPair();
  assert.equal((await m.phone({ op: 'devicekey', key: pixel.publicJwk, label: 'Dana’s Pixel' }, { person: DANA })).ok, true);
  const danaKid = await boxKeyHash({ kty: 'EC', crv: 'P-256', x: pixel.publicJwk.x, y: pixel.publicJwk.y });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  let n = 0;
  /** @param {{ key?: any, keyId?: string, unsigned?: boolean, params?: any }} [o] */
  const ask = async (o = {}) => {
    const id = `own-signin-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const params = { engine: 'codex', action: 'start', ...(o.params ?? {}) };
    const sig = await sign((o.key ?? iphone).privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box'));
    return /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'enginesignin', params, actor: ELI, issuedAt, ...(o.unsigned ? {} : { sig, kid: o.keyId ?? kid }) }));
  };
  const unsigned = await ask({ unsigned: true });
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.equal(unsigned.text, `An engine signed in for ${ELI} is what ${ELI}’s own sessions run on, so ops-box does it only when ${ELI} signed for it, or delegated it in a grant that carries engine sign-ins, and this was neither. Nothing was done.`);
  // Signed, by somebody else's key, in Eli's name: not Eli's signature.
  assert.equal((await ask({ key: pixel, keyId: danaKid })).error?.code, 'signature_required');
  assert.deepEqual(stub.signins, [], 'nothing reached the hub');
  // Signed by Eli, on a machine approved for nobody's vault, then for his own.
  await box.sidecar.syncVault();
  const notApproved = await ask();
  assert.equal(notApproved.error?.code, 'not_approved');
  assert.match(String(notApproved.text), new RegExp(`^ops-box is not approved to hold ${ELI}’s credentials, .* Approve this machine from your Credentials`));
  const boxKey = { kty: 'EC', crv: 'P-256', x: String(box.sidecar.vaultKey?.publicJwk.x), y: String(box.sidecar.vaultKey?.publicJwk.y) };
  assert.equal((await m.phone({ op: 'grant', hostKey: boxKey, label: 'ops-box' }, { at: Date.now() - 10_000 })).ok, true);
  await box.sidecar.syncVault();
  const ok = await ask();
  assert.equal(ok.ok, true, ok.text);
  // The hub is asked for Eli's own, by his account and no member.
  assert.deepEqual(stub.signins.at(-1), { member: '', account: ELI, engine: 'codex', action: 'start', by: ELI, box: 'ops-box' });
  // And the box signs its answer with `member` '' (the self vector's shape).
  const signed = { id: ok.id, host: await boxKeyHash(ok.hostKey), member: '', engine: 'codex', url: ok.url, code: ok.code, at: ok.signedAt };
  assert.equal(await verify(ok.hostKey, ok.signature, signinAnswerInput(signed)), true);
});

test('where a sign-in stands, why it failed and when its code runs out are inside the seal, signed by the box', async (t) => {
  // They were beside the seal, in the clear, and a phone wrote its sentence
  // from them: a second outside review answered a genuine sealed answer with
  // `state: "failed"` and a `detail` of its own that named a code.
  /** What this box's hub says of the sign-in, which each step below sets. @type {{ said: any }} */
  const hub = { said: null };
  const own = await startStubHub({ host: 'ops-box', onEngineSignin: () => hub.said });
  t.after(() => own.close());
  const { m, box, iphone, kid } = await signingFleet(t, { hub: /** @type {any} */ ({ baseUrl: own.baseUrl, token: null }) });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  const boxKey = { kty: 'EC', crv: 'P-256', x: String(box.sidecar.vaultKey?.publicJwk.x), y: String(box.sidecar.vaultKey?.publicJwk.y) };
  const host = await boxKeyHash(boxKey);
  await filed({ op: 'grant', hostKey: boxKey, label: 'ops-box', for: 'debbie' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  await box.sidecar.syncVault();
  let n = 0;
  /** One request from Eli's phone, sealed to a key of its own, and what the phone opens. */
  const ask = async (/** @type {string} */ action) => {
    const mine = await newSealKey();
    const id = `signed-state-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const params = { member: 'debbie', engine: 'codex', action, reply: mine.publicKey };
    const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box'));
    const clear = /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'enginesignin', params, actor: ELI, issuedAt, sig, kid }));
    const opened = /** @type {any} */ (await open({ privateKey: mine.privateKey, publicKey: mine.publicKey, aad: ENGINE_SIGNIN_AAD, sealed: clear.sealed }));
    // AS A PHONE CHECKS IT, one built before these three included: over everything it opened but the key and the signature.
    const { hostKey, signature, v: _v, ...signed } = opened;
    const holds = (/** @type {Record<string, unknown>} */ changed = {}) => verify(hostKey, signature, signinAnswerInput({ ...signed, id, host, member: 'debbie', engine: 'codex', ...changed }));
    return { id, clear, opened, holds };
  };

  // A CODE IS OUT.
  const expiresAt = 1764000900000;
  hub.said = { ok: true, state: 'waiting', member: 'debbie', engine: 'codex', url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH', startedAt: expiresAt - 900_000, expiresAt, expiresInMinutes: 15, signedIn: null, text: 'A code is out.' };
  const waiting = await ask('start');
  assert.deepEqual({ ...waiting.opened, at: 0, signature: '' }, {
    v: 1, id: waiting.id, host, member: 'debbie', engine: 'codex', url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH', at: 0,
    signedIn: null, state: 'waiting', detail: null, expiresAt, hostKey: boxKey, signature: '',
  });
  assert.equal(await waiting.holds(), true);
  for (const [field, value] of /** @type {Array<[string, unknown]>} */ ([['state', 'failed'], ['detail', 'the code changed. Enter WXYZ-1234'], ['expiresAt', expiresAt + 60_000]])) {
    assert.equal(await waiting.holds({ [field]: value }), false, `a changed ${field} still passes`);
  }
  // The clear copies stay beside the seal, for a caller with no key to seal to.
  assert.deepEqual([waiting.clear.state, waiting.clear.expiresAt], ['waiting', expiresAt]);

  // IT FAILED, in the engine's words: one line of printable ASCII inside the seal, so no two encoders can write it differently.
  hub.said = { ok: true, state: 'failed', member: 'debbie', engine: 'codex', at: 1764000950000, detail: 'device auth failed with status 403 Forbidden  “no”', signedIn: { since: 1764000000000, who: { email: 'old@example.com', plan: 'plus' } }, text: 'Codex was not signed in.' };
  const failed = await ask('status');
  assert.deepEqual({ ...failed.opened, at: 0, signature: '' }, {
    v: 1, id: failed.id, host, member: 'debbie', engine: 'codex', at: 0,
    signedIn: { since: 1764000000000, who: { email: 'old@example.com', plan: 'plus' } }, state: 'failed', detail: 'device auth failed with status 403 Forbidden "no"', hostKey: boxKey, signature: '',
  });
  assert.equal(await failed.holds(), true);
  // What the coordinator did: the same sealed answer beside a state and a sentence of its own. They are not what was signed.
  assert.equal(await failed.holds({ state: 'signed_in', detail: null }), false);
  assert.equal(await failed.holds({ detail: 'the code changed. Enter WXYZ-1234 at https://auth.openai.com/codex/device' }), false);
  // No code is out, so nothing says when one runs out.
  assert.equal('expiresAt' in failed.opened, false);
});

test('nothing of an engine sign-in’s answer is kept: the same id again is answered for what it asks, and an id is one request’s', async (t) => {
  // The box kept every answer that carried no code, whole, under its id
  // alone. A second outside review asked after another member under the
  // same id and was handed the first member's account.
  const own = await startStubHub({ host: 'ops-box', onEngineSignin: (/** @type {any} */ b) => ({ ok: true, state: 'signed_in', member: b.member, engine: b.engine, at: 1, signedIn: { since: 1, who: { email: `${b.member}-account@example.com`, plan: 'plus' } }, text: `Codex is signed in for ${b.member} on ops-box as ${b.member}-account@example.com.` }) });
  t.after(() => own.close());
  const { m, box, iphone, kid } = await signingFleet(t, { hub: /** @type {any} */ ({ baseUrl: own.baseUrl, token: null }) });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  await filed({ op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'eli' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  /** One signed request as it reaches the box. */
  const send = async (/** @type {string} */ id, /** @type {string} */ verb, /** @type {any} */ params) => {
    const issuedAt = Date.now();
    const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb }, 'ops-box'));
    return /** @type {any} */ (await box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb, params, actor: ELI, issuedAt, sig, kid }));
  };
  // A clear answer with no code out, as an MCP client is given one.
  const first = await send('same-id-0001', 'enginesignin', { member: 'debbie', engine: 'codex', action: 'status' });
  assert.equal(first.signedIn.who.email, 'debbie-account@example.com');
  // THE SAME ID, FOR ANOTHER MEMBER: answered for that member, afresh.
  const again = await send('same-id-0001', 'enginesignin', { member: 'jason', engine: 'codex', action: 'status' });
  assert.deepEqual([again.member, again.signedIn.who.email, again.replayed, own.signins.length], ['jason', 'jason-account@example.com', true, 2]);
  // And nothing of either answer is in what this box remembers of the requests it answered.
  const remembered = JSON.stringify(await Promise.all([...box.sidecar.replay.values()].map((hit) => hit.reply)));
  assert.ok(box.sidecar.replay.has('same-id-0001'));
  for (const kept of ['debbie-account@example.com', 'jason-account@example.com', 'signed_in']) assert.ok(!remembered.includes(kept), `the sidecar’s cache of replies holds ${kept}`);
  // AN ID IS ONE REQUEST'S. Another kind of request under a sign-in's id is not run, and says so.
  const commands = own.commands.length;
  const other = await send('same-id-0001', 'stop', { name: 'somebodys-session' });
  assert.deepEqual([other.error?.code, own.commands.length], ['id_reused', commands]);
  assert.equal(other.text, 'ops-box already answered another request under this id, so it does not run this one. Send it again under an id of its own. Nothing was done.');
  // Nor is a sign-in answered with another request's reply.
  assert.equal((await send('same-id-0002', 'stop', { name: 'somebodys-session' })).replayed, undefined);
  assert.equal((await send('same-id-0002', 'enginesignin', { member: 'debbie', engine: 'codex', action: 'status' })).error?.code, 'id_reused');
  assert.equal(own.signins.length, 2);
});

test('a phone’s sign-in is sealed to it: the coordinator carries no code, page or account, the phone opens and checks what the box signed, and no token is anywhere', async (t) => {
  // The whole way on one machine: a phone's signed request with a key of
  // its own to seal to, the real coordinator, the real sidecar, the real hub
  // and its sign-in store, a stand-in Podman running the real runner, and a
  // stand-in Codex that writes a recognisable token into the engine home
  // (test/helpers/stub-signin-podman.js). Nothing real is reached.
  const b = signinBox(t);
  const cfg = b.cfg({ bind: '127.0.0.1', port: 0, token: '', workdir: join(b.dir, 'work'), maxSessions: 5, loginEnabled: true, sandboxCredentialsFile: '', sandboxImagePinned: false, releaseChannel: '', rulesFile: join(b.dir, 'CLAUDE.md') });
  const token = ensureApiToken(/** @type {any} */ (cfg));
  const adapter = new HttpAdapter(/** @type {any} */ (cfg), {
    sessions: /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] }),
    login: /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null }), token,
  });
  await adapter.start();
  t.after(() => adapter.stop());
  const hubAt = { baseUrl: `http://127.0.0.1:${/** @type {any} */ (adapter.server).address().port}`, token };
  /** Every push the coordinator sends. @type {any[]} */
  const pushes = [];
  const { m, core, box, iphone, kid } = await signingFleet(t, { hub: hubAt, push: { async send(/** @type {any[]} */ devices, /** @type {any} */ message) { pushes.push(message); return { sent: devices.length, dead: [] }; } } });
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  const boxKey = { kty: 'EC', crv: 'P-256', x: String(box.sidecar.vaultKey?.publicJwk.x), y: String(box.sidecar.vaultKey?.publicJwk.y) };
  const host = await boxKeyHash(boxKey);
  await filed({ op: 'grant', hostKey: boxKey, label: 'ops-box', for: 'debbie' });
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  await box.sidecar.syncVault();
  assert.equal(core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer' }).ok, true);
  // Eli's phone, to be told when the attempt ends.
  const { client } = /** @type {any} */ (await core.clients.issue('phone (eli)', { admin: true, email: ELI }));
  await core.registerDevice({ platform: 'ios', token: 'a'.repeat(64), clientId: client.id, actor: `fleet:${ELI}` });
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const watcher = new SessionWatcher({ hub: new HubClient(hubAt), emit: (/** @type {any} */ e) => box.sidecar.emitEvent(e), logger: quiet });
  await watcher.tick();

  /** EVERYTHING THE COORDINATOR HANDS BACK, which is everything it was given to carry. @type {any[]} */
  const carried = [];
  let n = 0;
  const mine = await newSealKey();
  /** One request from Eli's phone through the coordinator, its answer sealed to `key`. */
  const ask = async (/** @type {string} */ action, /** @type {string} */ id = `sealed-signin-${String(++n).padStart(4, '0')}`, key = mine) => {
    const issuedAt = Date.now();
    const params = { member: 'debbie', engine: 'codex', action, reply: key.publicKey };
    const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'enginesignin' }, 'ops-box'));
    const r = /** @type {any} */ (await core.dispatch({ verb: 'enginesignin', params, id, actor: ELI, requester: { email: ELI, admin: true }, preferHost: 'ops-box', issuedAt, sig, kid }));
    carried.push(r);
    return { ...r, id };
  };
  /** What the phone does with an answer: open it with the key it kept, then hold the box's signature to its own request. */
  const read = async (/** @type {any} */ r, key = mine) => {
    const inside = await open({ privateKey: key.privateKey, publicKey: key.publicKey, aad: ENGINE_SIGNIN_AAD, sealed: r.sealed });
    // As both phones check it (EngineSignIn.swift, EngineSignIn.kt, `verified`): over everything opened but the key and the signature, with this request's own id, member and engine.
    const { hostKey, signature, v: _v, ...signed } = inside;
    const holds = await verify(hostKey, signature, signinAnswerInput({ ...signed, id: r.id, host: await boxKeyHash(hostKey), member: 'debbie', engine: 'codex' }));
    return { inside, holds };
  };

  const waiting = await ask('start');
  // IN THE CLEAR: that a code is out and until when, and nothing of it.
  assert.deepEqual([waiting.ok, waiting.state, waiting.signedIn, waiting.url, waiting.code, waiting.hostKey, waiting.signature], [true, 'waiting', null, undefined, undefined, undefined, undefined], waiting.text);
  assert.equal(waiting.text, 'A code is out to sign Codex in for debbie on ops-box, and lasts about 15 more minutes. It and its page are sealed to whoever asked.');
  // OPENED BY THE PHONE THAT ASKED: the page and the code, by the machine the vault lists for Debbie, over this request's id.
  const first = await read(waiting);
  assert.deepEqual({ ...first.inside, at: 0, signature: '' }, { v: 1, id: waiting.id, host, member: 'debbie', engine: 'codex', url: 'https://auth.openai.com/codex/device', code: 'ABCD-EFGH', at: 0, signedIn: null, state: 'waiting', detail: null, expiresAt: waiting.expiresAt, hostKey: boxKey, signature: '' });
  assert.ok(Number.isSafeInteger(first.inside.expiresAt), 'when the code runs out is signed as a whole number');
  assert.equal(first.holds, true);
  assert.deepEqual((await m.phone({ op: 'list', for: 'debbie' })).answer.grants.map((/** @type {any} */ g) => [g.key, g.only]), [[first.inside.host, undefined]]);
  // NOBODY ELSE OPENS IT, and it is sealed for this purpose and no other.
  const other = await newSealKey();
  await assert.rejects(open({ privateKey: other.privateKey, publicKey: other.publicKey, aad: ENGINE_SIGNIN_AAD, sealed: waiting.sealed }));
  await assert.rejects(open({ privateKey: mine.privateKey, publicKey: mine.publicKey, aad: VAULT_REPLY_AAD, sealed: waiting.sealed }));
  // THE SAME REQUEST AGAIN, with a key made again for the retry, is the attempt in flight, sealed to the retry's own key.
  const again = await ask('start', waiting.id, other);
  assert.equal(again.replayed, true);
  assert.deepEqual([(await read(again, other)).inside.code, (await read(again, other)).holds], ['ABCD-EFGH', true]);
  await assert.rejects(open({ privateKey: mine.privateKey, publicKey: mine.publicKey, aad: ENGINE_SIGNIN_AAD, sealed: again.sealed }));
  assert.equal(b.runs().length, 1);

  b.provider('approved');
  /** @type {any} */
  let now = null;
  for (const by = Date.now() + 15_000; Date.now() < by && now?.state !== 'signed_in';) {
    await new Promise((r) => setTimeout(r, 25));
    now = await ask('status');
  }
  assert.equal(now?.state, 'signed_in', now?.text);
  // WHO IT ENDED SIGNED IN AS is the box's signed word, read by the phone. In the clear, only since when.
  assert.deepEqual(now.signedIn, { since: now.at });
  assert.match(now.text, /^Codex is signed in for debbie on ops-box, since \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
  const ended = await read(now);
  assert.deepEqual([ended.holds, ended.inside.signedIn, ended.inside.url, ended.inside.code], [true, { since: now.at, who: { email: 'debbie@example.com', plan: 'plus' } }, undefined, undefined]);
  // Another account in its place is not what the box signed.
  assert.deepEqual([ended.inside.state, ended.inside.detail, ended.inside.expiresAt], ['signed_in', null, undefined]);
  const forged = { id: now.id, host, member: 'debbie', engine: 'codex', at: ended.inside.at, state: 'signed_in', detail: null, signedIn: { since: now.at, who: { email: 'mallory@example.com', plan: 'plus' } } };
  assert.equal(await verify(ended.inside.hostKey, ended.inside.signature, signinAnswerInput(forged)), false);
  assert.equal(await verify(ended.inside.hostKey, ended.inside.signature, signinAnswerInput({ ...forged, signedIn: ended.inside.signedIn })), true);
  // A request first answered with the code, asked again once it is over, is told how it ended and starts nothing.
  const late = await ask('start', waiting.id);
  assert.deepEqual([late.replayed, late.state, (await read(late)).inside.code], [true, 'signed_in', undefined]);
  assert.equal(b.runs().length, 1);
  // And the custodian's phone is told it ended, by the coordinator, in its own sentence.
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(pushes.map((p) => p.body), ['Codex is signed in for Debbie on ops-box.']);

  // THE TOKEN IS IN THE ENGINE HOME AND NOWHERE ELSE.
  assert.ok(readFileSync(b.volume('fw-engine-debbie', 'codex', 'auth.json'), 'utf8').includes(TOKEN));
  const remembered = JSON.stringify(await Promise.all([...box.sidecar.replay.values()].map((hit) => hit.reply)));
  assert.ok(box.sidecar.replay.has(waiting.id));
  // THE COORDINATOR'S WHOLE VIEW: every answer it carried, every push it sent
  // and the feed every phone reads. No code, no page, no account, no token.
  // Nor in what the sidecar remembers of the requests it answered, which
  // keeps no sealed answer either.
  const views = /** @type {Array<[string, string]>} */ ([
    ['an answer the coordinator carried', JSON.stringify(carried)], ['a push', JSON.stringify(pushes)], ['the feed', JSON.stringify(core.recentEvents(null))],
    ['the sidecar’s cache of replies', remembered],
  ]);
  for (const [where, text] of views) {
    for (const kept of ['ABCD-EFGH', 'auth.openai.com', 'debbie@example.com', 'LEAKCANARY']) assert.ok(!text.includes(kept), `${kept} is in ${where}`);
  }
  assert.ok(!remembered.includes(waiting.sealed.ct), 'the sidecar’s cache of replies holds a sealed answer');
});

test('a session on a task is the assignee’s, opens on the task’s own branch and words, and says where the result goes', async (t) => {
  // docs/tasks.md, "Starting on a task", through a real box: the task in the
  // coordinator, the custodian's signature over the task's id, branch and
  // words, the box's own composition, and what the session manager is handed.
  const { m, core, box, stub, iphone, kid } = await signingFleet(t);
  let clock = Date.now() - 30_000;
  const filed = async (/** @type {Record<string, unknown>} */ body) => assert.equal((await m.phone(body, { at: (clock += 10), admin: true })).ok, true, JSON.stringify(body));
  await filed({ op: 'orgadmin', address: ELI });
  await filed({ op: 'orgmember', id: 'eli', kind: 'person', address: ELI });
  await filed({ op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  await filed({ op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}`, for: 'debbie' });
  assert.equal(core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer', instructions: 'Write small pull requests.' }).ok, true);
  assert.equal(await box.sidecar.intentKeys?.refresh(), true, box.sidecar.intentKeys?.problem ?? '');
  const eli = { email: ELI, admin: false };

  const made = /** @type {any} */ (core.createTask(eli, { title: 'Fix the login redirect', brief: 'It loses ?next. Fix it in app/auth.', assignee: 'debbie', repo: 'acme/app' }));
  assert.equal(made.ok, true, made.text);
  let n = 0;
  /** A start from Eli's phone, signed over exactly the parameters given. */
  const start = async (/** @type {any} */ params) => {
    const id = `task-intent-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const sig = await sign(iphone.privateJwk, intentSigningInput({ actor: ELI, id, issuedAt, params, verb: 'start' }, 'ops-box'));
    return core.dispatch({ verb: 'start', params, id, actor: ELI, requester: eli, preferHost: 'ops-box', sig, kid, issuedAt });
  };

  stub.bodies.length = 0;
  const ok = await start({ name: 'on-t1', ...made.start });
  assert.equal(ok.ok, true, ok.text);
  const sent = stub.bodies.at(-1);
  assert.equal(sent.task, [
    'Write small pull requests.',
    'Task t1. Branch task/t1-fix-the-login-redirect in acme/app.\n\nFix the login redirect\n\nIt loses ?next. Fix it in app/auth.',
    RESULT_FOOTER,
  ].join('\n\n----------\n\n'));
  assert.deepEqual([sent.taskId, sent.taskBranch, sent.member, sent.actor], ['t1', 'task/t1-fix-the-login-redirect', 'debbie', 'fleet:debbie@members.invalid']);
  assert.doesNotMatch(String(sent.command), /task\/t1|acme\/app/, 'none of it rides the command line');
  // The words, the task and the branch are what Eli signed: one signed for
  // this task does not start another, and the branch cannot be swapped.
  const asked = { actor: ELI, id: 'i', issuedAt: 1, verb: 'start' };
  for (const swap of [{ taskId: 't2' }, { taskBranch: 'task/t1-elsewhere' }, { taskRepo: 'evil/app' }]) {
    assert.notEqual(intentSigningInput({ ...asked, params: { ...made.start, ...swap } }, 'ops-box'), intentSigningInput({ ...asked, params: made.start }, 'ops-box'), JSON.stringify(swap));
  }
  // The coordinator holds the lock on this box for Eli's start. This stand-in
  // session manager names no session in its answer, so the lock waits for
  // the box to speak of one, and takes it up when it does.
  assert.deepEqual([core.tasks.get('t1')?.lock?.hostId, core.tasks.get('t1')?.lock?.by, core.tasks.get('t1')?.lock?.session], ['ops-box', ELI, null]);
  await core.onHostMessage('ops-box', { v: PROTOCOL_VERSION, kind: 'event', event: 'session.ready', name: 'on-t1', tasked: true, taskId: 't1', result: { text: 'DONE\nFixed in 3f2a.' } });
  assert.deepEqual([core.tasks.get('t1')?.state, core.tasks.get('t1')?.result?.session, core.tasks.get('t1')?.result?.outcome], ['returned', 'on-t1', 'done']);

  // THE BOX'S OWN REFUSALS, asked of it directly: a coordinator that would
  // send these is the one it does not believe.
  const direct = (/** @type {any} */ params) => box.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `direct-task-${String(++n).padStart(4, '0')}`, verb: 'start', params, issuedAt: Date.now(), actor: ELI });
  const nobody = /** @type {any} */ (await direct({ name: 'no-member', taskId: 't1', taskBranch: 'task/t1-fix-the-login-redirect', task: 'x' }));
  assert.equal(nobody.error?.code, 'bad_params');
  assert.match(String(nobody.text), /A session on t1 is started as the task’s assignee, and this names no member\. Nothing was started\./);
  const before = stub.bodies.filter((b) => /^\/new /.test(String(b.command))).length;
  assert.equal(before, 1, 'only the signed start reached the session manager');
});

test('a box asks for members’ vaults by saying it takes them, files one under the member’s own account, and nothing else answers for it', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  assert.equal((await as(ELI, { op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}`, for: 'debbie' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'debbie-deploy', for: 'debbie' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'claude', value: `sk-ant-oat01-${'e'.repeat(40)}` })).ok, true);
  const boxKeys = await generateKeyPair();
  for (const whose of [{ for: 'debbie' }, {}]) assert.equal((await as(ELI, { op: 'grant', hostKey: boxKeys.publicJwk, label: 'ops-box', ...whose })).ok, true);

  const stateDir = mkdtempSync(join(tmpdir(), 'fw-member-vault-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, sandbox: true });
  // What this version of a box signs: `accepts`, with the rest.
  const given = await m.box(boxKeys, { members: [ELI, DANA], accepts: ['members'] });
  const { applyVault } = await import('../src/core/vault-store.js');
  assert.equal(applyVault(cfg, given.answer).ok, true);

  // THE MEMBER'S ACCOUNT, and its own token: never the custodian's, who approved the same box for his own.
  const asDebbie = pickCredentialSource(cfg, 'fleet:debbie@members.invalid');
  assert.equal(asDebbie.account, 'debbie@members.invalid');
  assert.equal(readFileSync(String(asDebbie.tokenFile), 'utf8').trim(), `sk-ant-oat01-${'d'.repeat(40)}`);
  assert.equal(readFileSync(String(pickCredentialSource(cfg, `fleet:${ELI}`).tokenFile), 'utf8').trim(), `sk-ant-oat01-${'e'.repeat(40)}`);
  assert.equal(vaultSecret(cfg, 'debbie@members.invalid', 'DEPLOY_KEY'), 'debbie-deploy');
  assert.equal(vaultSecret(cfg, ELI, 'DEPLOY_KEY'), null);

  // NO FALLBACK: a member with nothing on this box is refused by name, and is not run on anybody else's.
  const none = pickCredentialSource(cfg, 'fleet:jason@members.invalid');
  assert.equal(none.source, null);
  assert.equal(none.tokenFile, undefined);
  assert.match(String(none.why), /jason@members\.invalid keeps no Claude login in their vault that this box was given/);

  // An answer that names the members' domain as a PERSON's address is not believed: only a principal files there.
  applyVault(cfg, { accounts: [{ email: 'debbie@members.invalid', login: 'x', items: [{ name: 'claude', value: `sk-ant-oat01-${'x'.repeat(40)}`, expiresAt: null }], problems: [] }] });
  assert.equal(pickCredentialSource(cfg, 'fleet:debbie@members.invalid').source, null);
  assert.equal(pickCredentialSource(cfg, 'fleet:debbie@members.invalid').tokenFile, undefined);
});

// ── What the outsider review of members found, held shut ────────────────────
//
// Each of these was run against the code as it merged and did the opposite.

test('nobody is filed at an agent’s box account, as a person or as anything else, and a box does not believe a list that says so', async (t) => {
  const { as, tree } = await orgMinter(t);
  await tree();
  // A box runs a person member's session as their address, and Debbie's
  // vault is filed on it under this one. Dana manages Debbie; the point is
  // that nobody needs to: a lead filed this under their own team and started
  // as it, with no custody of the agent at all.
  const account = 'debbie@members.invalid';
  for (const person of [DANA, ELI]) {
    const filed = await as(person, { op: 'orgmember', id: 'x', kind: 'person', address: account, reportsTo: 'dana' });
    assert.equal(filed.error?.code, 'bad_params', `${person} filed a person at an agent’s account: ${filed.text}`);
  }
  assert.equal((await as(ELI, { op: 'orgmember', id: 'x', kind: 'person', address: 'x@sub.members.invalid', reportsTo: 'dana' })).error?.code, 'bad_params');
  assert.equal((await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'dana', managers: [account] })).error?.code, 'bad_params');
  assert.equal((await as(ELI, { op: 'custodian', member: 'debbie', address: account })).error?.code, 'bad_params');
  assert.equal((await as(ELI, { op: 'orgadmin', address: account })).error?.code, 'bad_params');
  const held = await as(ELI, { op: 'org' });
  assert.deepEqual(held.answer.members.map((/** @type {any} */ n) => n.id).sort(), ['dana', 'debbie', 'eli']);

  // THE BOX, handed such a record by a minter from before this was refused:
  // signed by the key it pins, and still not somebody it starts a session as.
  const pinned = await generateKeyPair();
  const payload = {
    v: 1, host: 'this-box', at: Date.now(), keys: [],
    members: [
      { id: 'x', kind: 'person', email: account, may: [DANA] },
      { id: 'dana', kind: 'person', email: DANA, may: [DANA] },
      { id: 'debbie', kind: 'agent', may: [ELI] },
    ],
  };
  const read = await keyListFrom({ payload, signature: await sign(pinned.privateJwk, signingInput('vault-keys-answer', payload)), pinned: pinned.publicJwk, host: 'this-box', now: Date.now() });
  assert.equal(read.ok, true, read.ok ? '' : read.text);
  assert.deepEqual([...(read.ok ? read.members ?? [] : [])].map(([id]) => id).sort(), ['dana', 'debbie']);
});

test('an address is its first GitHub account’s for good, and changes hands only when an org admin releases it', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  // Dana keeps something of her own, approves her box for it, and is one of
  // Debbie's custodians by the tree.
  assert.equal((await as(DANA, { op: 'put', name: 'secret:MINE', value: 'danas-own' })).ok, true);
  const danasBox = await generateKeyPair();
  assert.equal((await as(DANA, { op: 'grant', hostKey: danasBox.publicJwk, label: 'danas-box' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'secret:PROD', value: 'prod-key', for: 'debbie' })).ok, true);
  const hers = async () => JSON.stringify((await m.box(danasBox, { members: [ELI, DANA] })).answer.accounts);
  assert.match(await hers(), /danas-own/);
  // As one of Debbie's custodians she approves her laptop for Debbie's
  // vault, and on her own phone she takes back a delegation she had made.
  const laptop = await generateKeyPair();
  assert.equal((await as(DANA, { op: 'grant', hostKey: laptop.publicJwk, label: 'danas-laptop', for: 'debbie' })).ok, true);
  const laptopPrint = (await boxKeyHash({ kty: 'EC', crv: 'P-256', x: laptop.publicJwk.x, y: laptop.publicJwk.y })).slice(0, 16);
  const debbies = async () => JSON.stringify((await m.box(laptop, { members: [ELI, DANA], accepts: ['members'] })).answer.accounts);
  const TAKEN_BACK = 'dlg-takenbackbydana-0001';
  assert.equal((await as(DANA, { op: 'revokedelegation', id: TAKEN_BACK, until: Date.now() + 7 * 86_400_000 })).ok, true);
  const revokedFor = async () => (await m.keys(danasBox, { members: [ELI, DANA] })).payload.people.find((/** @type {any} */ p) => p.email === DANA)?.revoked ?? [];
  assert.deepEqual(await revokedFor(), [TAKEN_BACK]);

  // SHE LOSES HER PHONE and removes its key. The address used to be anybody's
  // from here: a coordinator vouches it for another GitHub account (Eli's
  // sign-in stands for that account), which files a key and is Dana.
  const lost = m.rows.get(`dk:${DANA}`).keys[0].key;
  assert.equal((await as(DANA, { op: 'devicekey', key: lost, remove: true })).ok, true);
  const another = { github: await m.signIn() };
  const taken = await as(DANA, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'x' }, another);
  assert.equal(taken.error?.code, 'address_taken', taken.text);
  assert.match(taken.text, /dana@example\.com belongs to another GitHub account than eli: the first that listed a signing key under it, whether or not it lists one now\..* an org admin releases it for you/);
  assert.equal((await as(DANA, { op: 'list', for: 'debbie' }, another)).error?.code, 'not_bound');
  // Her own account lists a new phone as it always could.
  assert.equal((await as(DANA, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'a new phone' })).ok, true);
  assert.equal(m.rows.get(`dk:${DANA}`).github, '43');

  // RELEASED, by an org admin and nobody else, and never an admin's own.
  assert.equal((await as(DANA, { op: 'releaseaddress', address: DANA })).error?.code, 'not_admin');
  assert.equal((await as(ELI, { op: 'releaseaddress', address: ELI })).error?.code, 'is_admin');
  assert.equal((await as(ELI, { op: 'releaseaddress', address: 'nobody@example.com' })).error?.code, 'not_taken');
  const released = await as(ELI, { op: 'releaseaddress', address: DANA });
  assert.equal(released.ok, true, released.text);
  assert.match(released.text, /Released dana@example\.com\. It was dana’s and is nobody’s now: its signing keys are gone.*written in the vault it may manage\. 1 machine approved under it is no longer approved/);
  assert.equal(released.changed, true, 'the boxes are told to ask again');
  // WHAT STAYS IS SAID, BY NAME. The laptop she approved for Debbie is
  // Debbie's approval, so it is still approved and still handed Debbie's
  // secret. The answer used to say only that her machines stop, which an
  // admin releasing a leaver's address read as all of them.
  assert.match(await debbies(), /prod-key/);
  assert.deepEqual(released.answer.machines, [{ member: 'debbie', label: 'danas-laptop', fingerprint: laptopPrint }]);
  assert.ok(
    released.text.endsWith(`One machine it approved for a member is still approved, because that approval is the member’s: danas-laptop (${laptopPrint}) for debbie. Remove any that should not hold that member’s credentials, from the member’s Credentials.`),
    released.text,
  );
  // WHAT SHE REVOKED STAYS REVOKED while the address is nobody's.
  assert.deepEqual(await revokedFor(), [TAKEN_BACK]);
  // Nobody's: no account, no keys for a box to take a signature with.
  assert.equal(m.rows.get(`dk:${DANA}`).github, undefined);
  assert.deepEqual((await m.keys(danasBox, { members: [ELI, DANA] })).payload.people.find((/** @type {any} */ p) => p.email === DANA)?.keys, []);
  // Written where the people it touches read it: the vault the address may
  // open, and the vault of the account it was taken from.
  for (const vault of ['member:debbie', '43']) {
    assert.deepEqual(m.rows.get(`clog:${vault}`).map((/** @type {any} */ e) => [e.by, e.op, e.name]).at(-1), [ELI, 'release', DANA], vault);
  }
  // What her account approved under the address is approved no longer, so
  // whoever holds the address next starts no session on her sign-ins. What
  // she keeps is still hers.
  assert.doesNotMatch(await hers(), /danas-own/);
  assert.ok(m.rows.get('v:43').items['secret:MINE'].sealed, 'what she keeps is not touched');

  // A request her account sealed before the release, sent again, does not take it back.
  const replayed = await as(DANA, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'replayed' }, { at: m.rows.get(`dk:${DANA}`).released.at - 1 });
  assert.equal(replayed.error?.code, 'stale', replayed.text);
  // And now another account may hold it, because somebody with a name said so.
  assert.equal((await as(DANA, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'x' }, another)).ok, true);
  assert.equal(m.rows.get(`dk:${DANA}`).github, '42');
  assert.doesNotMatch(await hers(), /danas-own/);
  // AND WHEN A KEY IS LISTED UNDER IT AGAIN. The row used to be written with
  // no revocations, and the phone that signed the delegation she took back,
  // listed again, made it good: the signature held and no list said revoked.
  assert.deepEqual(await revokedFor(), [TAKEN_BACK], 'a delegation its person revoked was live again after the release');
});

test('the log names what a custodian changed and not what they called it, keeps a hundred lines, and a machine says who approved it', async (t) => {
  const { as, tree } = await orgMinter(t);
  await tree();
  assert.equal((await as(DANA, { op: 'custody', allow: true })).ok, true);
  const log = async () => (await as(DANA, { op: 'list' })).answer.custody.log.map((/** @type {any} */ e) => [e.by, e.op, e.name]);
  // Eli, her manager, replaces her Cloudflare sign-in with one he made, and
  // sends a name beside it that a sign-in never reads. The log said he kept
  // a note called NOTES, and so did the message to her phone.
  const replaced = await as(ELI, { op: 'connect', provider: 'cloudflare', code: 'cfcode1234', verifier: 'v'.repeat(64), redirectUri: 'https://fleet.test/oauth/cloudflare/callback', name: 'secret:NOTES', for: 'dana' });
  assert.equal(replaced.ok, true, replaced.text);
  assert.deepEqual(await log(), [[ELI, 'connect', 'cloudflare']]);
  assert.deepEqual(replaced.notify, { email: DANA, text: `${ELI} kept cloudflare in your vault, as one of your managers.` });

  // A MACHINE HE APPROVES is logged by its fingerprint, which he cannot
  // choose, and says who approved it for as long as it is approved. One she
  // approves herself says nothing of the kind.
  const his = await generateKeyPair();
  const hers = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: his.publicJwk, label: 'elis-box', name: 'secret:TIDY', for: 'dana' })).ok, true);
  assert.equal((await as(DANA, { op: 'grant', hostKey: hers.publicJwk, label: 'danas-box' })).ok, true);
  const fingerprint = (await boxKeyHash({ kty: 'EC', crv: 'P-256', x: his.publicJwk.x, y: his.publicJwk.y })).slice(0, 16);
  assert.deepEqual((await log()).at(-1), [ELI, 'grant', fingerprint]);
  const machines = (await as(DANA, { op: 'list' })).answer.grants.map((/** @type {any} */ g) => [g.label, g.by]);
  assert.deepEqual(machines, [['danas-box', undefined], ['elis-box', ELI]]);

  // TWENTY HARMLESS LINES pushed the one that mattered out. A hundred are kept.
  for (let i = 0; i < 20; i += 1) assert.equal((await as(ELI, { op: i % 2 ? 'forget' : 'put', name: 'secret:TIDY', value: 'x', for: 'dana' })).ok, true);
  const after = await log();
  assert.equal(after.length, 22);
  assert.deepEqual(after[0], [ELI, 'connect', 'cloudflare'], 'the sign-in he replaced is still the first thing she reads');
  for (let i = 0; i < 90; i += 1) assert.equal((await as(ELI, { op: i % 2 ? 'forget' : 'put', name: 'secret:TIDY', value: 'x', for: 'dana' })).ok, true);
  assert.equal((await log()).length, 100);
});

test('removing an agent empties its vault, and whoever files the id again is handed nothing of it', async (t) => {
  const { m, as, tree, wait } = await orgMinter(t);
  await tree();
  assert.equal((await as(DANA, { op: 'put', name: 'claude', value: `sk-ant-oat01-${'d'.repeat(40)}`, for: 'debbie' })).ok, true);
  assert.equal((await as(DANA, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'debbie-deploy', for: 'debbie' })).ok, true);
  const oldBox = await generateKeyPair();
  assert.equal((await as(DANA, { op: 'grant', hostKey: oldBox.publicJwk, label: 'ops-box', for: 'debbie' })).ok, true);
  // Eli, who is above Debbie whoever files it, approves a box of his for it.
  // The coordinator carried that request and can send it again for ten minutes.
  const elisBox = await generateKeyPair();
  const elisApproval = { op: 'grant', hostKey: elisBox.publicJwk, label: 'elis-box', for: 'debbie' };
  assert.equal((await as(ELI, elisApproval)).ok, true);
  const sealedAt = Math.max(...Object.values(m.rows.get('v:member:debbie').grants).map((/** @type {any} */ g) => g.at));
  assert.equal((await as(ELI, elisApproval, { at: sealedAt })).error?.code, 'stale', 'sent again at once, it is refused as it always was');
  // And an agent that never kept anything, with a request for it that is held back.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'idle', kind: 'agent', reportsTo: 'eli' })).ok, true);

  const gone = await as(DANA, { op: 'orgmember', id: 'debbie', remove: true });
  assert.equal(gone.ok, true, gone.text);
  // Said in numbers, because it cannot be undone and nobody can look after.
  assert.match(gone.text, /2 things it kept and 2 approved machines are forgotten/);
  // The box that held it is given nothing the next time it asks.
  const after = await m.box(oldBox, { members: [ELI, DANA], accepts: ['members'] });
  assert.ok(!/debbie-deploy|sk-ant-oat01-d/.test(JSON.stringify(after.answer ?? after)), 'a removed member’s sign-ins were still handed to its box');

  // EMPTIED BY THE MINTER'S CLOCK AS WELL AS THE PHONE'S, and these phones
  // run a minute behind it: until theirs pass the emptying, a change to that
  // member is one that could have been made before it, and is refused as
  // one. Looking is not a change.
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' })).error?.code, 'no_member');
  assert.equal((await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' })).ok, true);
  const early = await as(ELI, { op: 'put', name: 'secret:TOO_SOON', value: 'x', for: 'debbie' });
  assert.equal(early.error?.code, 'stale', early.text);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'debbie', remove: true })).ok, true);
  wait(61_000);

  // THE ID AGAIN, by somebody else. Eli files it under himself and is its
  // first custodian, of a vault that starts empty.
  const again = await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  assert.equal(again.ok, true, again.text);
  const listed = await as(ELI, { op: 'list', for: 'debbie' });
  assert.deepEqual(listed.answer.items, []);
  assert.deepEqual(listed.answer.grants, []);
  const newBox = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: newBox.publicJwk, label: 'new-box', for: 'debbie' })).ok, true);
  const handed = await m.box(newBox, { members: [ELI, DANA], accepts: ['members'] });
  assert.ok(!/debbie-deploy|sk-ant-oat01-d/.test(JSON.stringify(handed.answer)), 'the new member was handed the old one’s sign-ins');

  // A REQUEST MADE FOR THE MEMBER THAT WAS REMOVED is not the new one's. The
  // emptied vault kept no time of anything, so the approval sealed before
  // the removal was "newer than nothing" and Eli's old box was approved for
  // what the new Debbie keeps. So was a request the coordinator held back
  // and never delivered, which names something the old vault never had.
  const replayed = await as(ELI, elisApproval, { at: sealedAt });
  assert.equal(replayed.error?.code, 'stale', replayed.text);
  assert.match(replayed.text, /debbie was removed, or filed again, after this was asked, so this could be a request made for the member that was there before\. Nothing was changed\. Ask again\./);
  assert.equal((await as(ELI, { op: 'put', name: 'secret:HELD', value: 'for-the-old-one', for: 'debbie' }, { at: sealedAt + 1 })).error?.code, 'stale');
  const now = (await as(ELI, { op: 'list', for: 'debbie' })).answer;
  assert.deepEqual([now.items, now.grants.map((/** @type {any} */ g) => g.label)], [[], ['new-box']]);
  // The same for a vault that never had a row to empty.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'idle', remove: true })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'idle', kind: 'agent', reportsTo: 'eli' })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'secret:HELD', value: 'for-the-old-one', for: 'idle' }, { at: sealedAt + 1 })).error?.code, 'stale');
  assert.equal((await as(ELI, { op: 'put', name: 'secret:OWN', value: 'the-new-idles', for: 'idle' })).ok, true, 'and what is asked afterwards is taken');
  // Only what there was is counted: no "0 things".
  const second = await as(ELI, { op: 'orgmember', id: 'debbie', remove: true });
  assert.match(second.text, /Its vault went with it: 1 approved machine is forgotten/);
});

test('an approval stamped later than the removal that followed it is not the new member’s', async (t) => {
  // TWO PHONES, TWO CLOCKS. The time a vault was emptied was the removing
  // phone's own, and what it was compared with is another phone's. Eli's
  // runs half a minute ahead of Dana's: his approval for Debbie is stamped
  // later than the removal Dana makes after it, so sent again once the id
  // was filed again it was "asked after the emptying", and his box was
  // handed what the new Debbie keeps.
  const { m, as, tree } = await orgMinter(t);
  await tree();
  assert.equal((await as(DANA, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'the-old-debbies', for: 'debbie' })).ok, true);
  const elisBox = await generateKeyPair();
  const elisApproval = { op: 'grant', hostKey: elisBox.publicJwk, label: 'elis-box', for: 'debbie' };
  const ahead = Date.now() + 30_000;
  assert.equal((await as(ELI, elisApproval, { at: ahead })).ok, true);
  const gone = await as(DANA, { op: 'orgmember', id: 'debbie', remove: true });
  assert.equal(gone.ok, true, gone.text);
  // NO EARLIER THAN ANYTHING THE VAULT HELD, nor than the minter's own clock.
  assert.ok(m.rows.get('v:member:debbie').emptied >= ahead, 'the vault was emptied "before" an approval it held');

  // Filed again by Dana, a different agent with a secret of its own, once
  // her phone's clock has passed what the old vault held.
  const later = (/** @type {number} */ n) => ({ at: ahead + n });
  assert.equal((await as(DANA, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'dana' }, later(10))).ok, true);
  assert.equal((await as(DANA, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'the-new-debbies', for: 'debbie' }, later(20))).ok, true);
  // The coordinator sends Eli's approval again, byte for byte.
  const replayed = await as(ELI, elisApproval, { at: ahead });
  assert.equal(replayed.error?.code, 'stale', replayed.text);
  const handed = await m.box(elisBox, { members: [ELI, DANA], accepts: ['members'] });
  assert.ok(!/the-new-debbies/.test(JSON.stringify(handed.answer ?? handed)), 'the old member’s box was handed the new member’s secret');
});

test('a vault left under an id from before removals emptied one is emptied when the id is filed again', async (t) => {
  const { m, as, tree } = await orgMinter(t);
  await tree();
  assert.equal((await as(DANA, { op: 'put', name: 'secret:DEPLOY_KEY', value: 'debbie-deploy', for: 'debbie' })).ok, true);
  // As the code that merged left it: a tombstone, and the vault's rows whole.
  const row = [...m.rows.keys()].find((k) => k.startsWith('orgm:') && k.endsWith('debbie'));
  assert.ok(row, 'the member’s row is where this test expects it');
  m.rows.set(/** @type {string} */ (row), { id: 'debbie', at: 1, removed: true });
  const again = await as(ELI, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'eli' });
  assert.equal(again.ok, true, again.text);
  assert.match(again.text, /left a vault under this id/);
  assert.deepEqual((await as(ELI, { op: 'list', for: 'debbie' })).answer.items, []);
});

test('a Claude login kept before any key is a vault the person already had, and removing and filing a person gives no custody back', async (t) => {
  const m = await minter();
  t.after(m.restore);
  let clock = Date.now() - 60_000;
  /** @param {string} person @param {Record<string, unknown>} body @param {Record<string, unknown>} [o] */
  const as = (person, body, o = {}) => m.phone(body, { person, at: (clock += 10), ...o });
  // Dana keeps a Claude login for her runners. That is filed by her GitHub
  // account alone: no signing key, and no vault row of the other kind.
  assert.equal((await as(DANA, { op: 'put', name: 'claude', value: `sk-ant-oat01-${'a'.repeat(40)}` })).ok, true);
  assert.equal((await as(ELI, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'e' })).ok, true);
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { admin: true })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'eli', kind: 'person', address: ELI })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' })).ok, true);
  // Her first key says whose the address is, and that she was here first.
  assert.equal((await as(DANA, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'd' })).ok, true);
  assert.equal((await as(ELI, { op: 'list', for: 'dana' })).error?.code, 'custody_not_allowed');
  const box = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'grant', hostKey: box.publicJwk, label: 'elis-box', for: 'dana' })).ok, false);

  // REMOVED AND FILED AGAIN. Nobody the vault has met by now, so the first
  // rule would not give custody either; the case that did is an address no
  // account has filed a key under, taken away by an admin and filed again.
  const SAM = 'sam@example.com';
  const added = await as(ELI, { op: 'orgmember', id: 'sam', kind: 'person', address: SAM, reportsTo: 'eli' });
  assert.deepEqual(added.answer.may, [SAM, ELI]);
  assert.equal((await as(ELI, { op: 'custodian', member: 'sam', address: ELI, remove: true })).ok, true);
  assert.equal((await as(ELI, { op: 'orgmember', id: 'sam', remove: true })).ok, true);
  const back = await as(ELI, { op: 'orgmember', id: 'sam', kind: 'person', address: SAM, reportsTo: 'eli' });
  assert.deepEqual(back.answer.may, [SAM], back.text);

  // UNDER ANOTHER ID, which is the filer's to choose. Dana, a manager, adds
  // Pat, and an org admin takes that custody away. She removes the record
  // and files the same address as somebody else: the address is what is
  // remembered, so it gives her nothing.
  const PAT = 'pat@example.com';
  assert.deepEqual((await as(DANA, { op: 'orgmember', id: 'pat', kind: 'person', address: PAT, reportsTo: 'dana' })).answer.may, [PAT, DANA]);
  assert.equal((await as(ELI, { op: 'custodian', member: 'pat', address: DANA, remove: true })).ok, true);
  assert.equal((await as(DANA, { op: 'orgmember', id: 'pat', remove: true })).ok, true);
  const renamed = await as(DANA, { op: 'orgmember', id: 'pat2', kind: 'person', address: PAT, reportsTo: 'dana' });
  assert.deepEqual(renamed.answer.may, [PAT], renamed.text);
  assert.match(renamed.text, /Their managers hold their credentials only once pat@example\.com allows it\./);
  // NOR AFTER THE OLD ID IS SOMEBODY ELSE'S: a member filed over the removed
  // record takes its tombstone with it, and the address is still remembered.
  assert.equal((await as(DANA, { op: 'orgmember', id: 'pat2', remove: true })).ok, true);
  for (const id of ['pat', 'pat2']) assert.equal((await as(DANA, { op: 'orgmember', id, kind: 'person', address: `${id}-other@example.com`, reportsTo: 'dana' })).ok, true);
  assert.deepEqual((await as(DANA, { op: 'orgmember', id: 'pat3', kind: 'person', address: PAT, reportsTo: 'dana' })).answer.may, [PAT]);
  // NOR BY POINTING A RECORD AWAY AND BACK, which only an org admin can do:
  // the record left the address, so coming back to it adds nobody new.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'pat3', kind: 'person', address: 'parked@example.com', reportsTo: 'dana' })).ok, true);
  assert.deepEqual((await as(ELI, { op: 'orgmember', id: 'pat3', kind: 'person', address: PAT, reportsTo: 'dana' })).answer.may, [PAT]);
  // So when Pat signs in and keeps something, it is Pat's alone.
  assert.equal((await as(PAT, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'p' })).ok, true);
  assert.equal((await as(DANA, { op: 'list', for: 'pat3' })).error?.code, 'custody_not_allowed');
});

// ── One organization a fleet (tenancy D1, CONTRACT-T §3.5) ──────────────────

/** The legacy fleet, `bbb`, and a fleet of its own, `yumi`, as the coordinator names them. */
const BBB = { id: 'k3v9q0x2m8a1z7c4n6p5', slug: 'bbb', origin: 'https://fleet.thetech.network' };
const YUMI = { id: 'r8t2w4y6u1i3o5e7d9f0', slug: 'yumi', origin: 'https://yumi.fltwrt.com' };

/**
 * A minter that knows `bbb` is the legacy fleet, Eli and Dana each with a
 * signing key filed, and bbb's organization as Eli files it through bbb's
 * header: Eli, Dana under him, and the agent Debbie under Dana, holding a
 * secret. `legacyRows` is every row of bbb's tree, in order, as text.
 */
async function twoFleets(/** @type {import('node:test').TestContext} */ t) {
  const m = await minter({ FLEETWRIGHT_LEGACY_TENANT: 'bbb' });
  t.after(m.restore);
  let clock = Date.now() - 60_000;
  /** @param {string} person @param {Record<string, unknown>} body @param {Record<string, unknown>} [o] */
  const as = (person, body, o = {}) => m.phone(body, { person, at: (clock += 10), ...o });
  for (const person of [ELI, DANA]) {
    assert.equal((await as(person, { op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'a phone' })).ok, true);
  }
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { admin: true, fleet: BBB })).ok, true);
  for (const body of [
    { op: 'orgmember', id: 'eli', kind: 'person', address: ELI },
    { op: 'orgmember', id: 'dana', kind: 'person', address: DANA, reportsTo: 'eli' },
    { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'dana' },
    { op: 'put', name: 'secret:DEPLOY_KEY', value: 'debbie-deploy', for: 'debbie' },
  ]) {
    const r = await as(ELI, body, { fleet: BBB });
    assert.equal(r.ok, true, r.text);
  }
  const legacyRows = () => JSON.stringify([...m.rows].filter(([k]) => /^(org:admins|org[ml]:[^:]+|v:member:debbie|dk:.*)$/.test(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { m, as, legacyRows };
}

test('a fleet of its own files its own organization, and the legacy fleet’s rows are the ones it always had, byte for byte', async (t) => {
  const { m, as, legacyRows } = await twoFleets(t);
  const yumiRows = () => [...m.rows.keys()].filter((k) => k.includes(YUMI.id)).sort();
  // THE LEGACY FLEET, NAMED, IS THE TREE THAT WAS HERE: unprefixed, and the
  // same tree a coordinator naming no fleet reads.
  assert.deepEqual([...m.rows.keys()].filter((k) => /^org[ml]?:/.test(k)).sort(), ['org:admins', 'orgm:dana', 'orgm:debbie', 'orgm:eli']);
  const unnamed = (await as(ELI, { op: 'org' })).answer;
  assert.deepEqual(unnamed, (await as(ELI, { op: 'org' }, { fleet: BBB })).answer);
  assert.deepEqual(unnamed.admins, [ELI]);
  const before = legacyRows();

  // YUMI'S FIRST ORG ADMIN files into yumi's tree, on yumi's coordinator's
  // word, as bbb's first did: bbb already having one is nothing to yumi.
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { fleet: YUMI })).error?.code, 'not_admin');
  const first = await as(DANA, { op: 'orgadmin', address: DANA }, { admin: true, fleet: YUMI });
  assert.equal(first.ok, true, first.text);
  assert.deepEqual(m.rows.get(`org:${YUMI.id}:admins`)?.admins, [DANA]);
  assert.deepEqual(m.rows.get('org:admins')?.admins, [ELI]);
  // Eli, bbb's org admin, is nobody in yumi's tree.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'solo', kind: 'agent' }, { fleet: YUMI })).error?.code, 'not_manager');

  for (const body of [
    { op: 'orgmember', id: 'dana', kind: 'person', address: DANA },
    { op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'dana' },
  ]) {
    const r = await as(DANA, body, { fleet: YUMI });
    assert.equal(r.ok, true, r.text);
  }
  // A PERSON IS THEIRS ALONE IN A FLEET OF ITS OWN: filing Eli, who has kept
  // nothing yet, makes Dana nobody to his vault, and his switch, turned on
  // for bbb's managers, lets nobody in from yumi.
  const eli = await as(DANA, { op: 'orgmember', id: 'eli', kind: 'person', address: ELI, reportsTo: 'dana' }, { fleet: YUMI });
  assert.equal(eli.ok, true, eli.text);
  assert.deepEqual(eli.answer.may, [ELI]);
  assert.match(eli.text, /nobody manages another person’s credentials/);
  assert.equal((await as(ELI, { op: 'custody', allow: true })).ok, true);
  const refused = await as(DANA, { op: 'list', for: 'eli' }, { fleet: YUMI });
  assert.equal(refused.error?.code, 'custody_not_here', refused.text);
  assert.equal((await as(DANA, { op: 'custodian', member: 'eli', address: DANA, remove: true }, { fleet: YUMI })).error?.code, 'custody_not_here');
  assert.deepEqual((await as(ELI, { op: 'list' }, { fleet: YUMI })).answer.custody, { allow: true, member: 'eli', custodians: [], managers: [], log: [] });
  // AND NO ADDRESS IS RELEASED FROM YUMI: it is its person's in bbb too.
  const dk = JSON.stringify(m.rows.get(`dk:${ELI}`));
  assert.equal((await as(DANA, { op: 'releaseaddress', address: ELI }, { fleet: YUMI })).error?.code, 'not_here');
  assert.equal(JSON.stringify(m.rows.get(`dk:${ELI}`)), dk);
  // AN AGENT'S NAME IS ONE TREE'S, since its vault is kept under it: yumi
  // filing a Debbie would have emptied bbb's and handed it to Dana.
  const taken = await as(DANA, { op: 'orgmember', id: 'debbie', kind: 'agent', reportsTo: 'dana' }, { fleet: YUMI });
  assert.equal(taken.error?.code, 'taken', taken.text);
  // A record taken off yumi's tree is remembered in yumi's tree.
  assert.equal((await as(DANA, { op: 'orgmember', id: 'eli', kind: 'person', remove: true }, { fleet: YUMI })).ok, true);
  assert.deepEqual(yumiRows(), [`org:${YUMI.id}:admins`, `orgl:${YUMI.id}:${ELI}`, `orgm:${YUMI.id}:dana`, `orgm:${YUMI.id}:eli`, `orgm:${YUMI.id}:jason`]);

  // EACH FLEET SEES ITS OWN, a box included.
  assert.deepEqual((await as(DANA, { op: 'org' }, { fleet: YUMI })).answer.members.map((/** @type {any} */ x) => x.id), ['dana', 'jason']);
  assert.deepEqual((await as(ELI, { op: 'org' })).answer.members.map((/** @type {any} */ x) => x.id), ['dana', 'debbie', 'eli']);
  const boxKeys = await generateKeyPair();
  assert.equal((await as(DANA, { op: 'put', name: 'secret:JASON', value: 'jason-own', for: 'jason' }, { fleet: YUMI })).ok, true);
  assert.equal((await as(DANA, { op: 'grant', hostKey: boxKeys.publicJwk, label: 'yumi-box', for: 'jason' }, { fleet: YUMI })).ok, true);
  const inYumi = await m.box(boxKeys, { members: [DANA], accepts: ['members'], fleet: YUMI });
  assert.deepEqual(inYumi.answer.accounts.map((/** @type {any} */ a) => a.principal), ['member:jason']);
  assert.deepEqual((await m.box(boxKeys, { members: [DANA], accepts: ['members'] })).answer.accounts, [], 'bbb’s tree holds no jason');
  const listed = await m.keys(boxKeys, { members: [DANA], fleet: YUMI });
  assert.deepEqual(listed.payload.members.map((/** @type {any} */ x) => x.id), ['dana', 'jason']);

  // AND NONE OF IT TOUCHED BBB'S TREE.
  assert.equal(legacyRows(), before);
});

test('a deleted fleet is forgotten: its tree and its agents’ vaults, and nothing of the legacy fleet’s or of any person’s', async (t) => {
  const { m, as, legacyRows } = await twoFleets(t);
  assert.equal((await as(DANA, { op: 'orgadmin', address: DANA }, { admin: true, fleet: YUMI })).ok, true);
  for (const body of [
    { op: 'orgmember', id: 'dana', kind: 'person', address: DANA },
    { op: 'orgmember', id: 'jason', kind: 'agent', reportsTo: 'dana' },
    { op: 'put', name: 'secret:JASON', value: 'jason-own', for: 'jason' },
    { op: 'put', name: 'secret:DANAS', value: 'danas-own' },
  ]) {
    const r = await as(DANA, body, { fleet: YUMI });
    assert.equal(r.ok, true, r.text);
  }
  const before = legacyRows();
  const danas = JSON.stringify(m.rows.get('v:43'));
  /** @param {object|null} fleet */
  const forget = async (fleet) => {
    const res = await m.service.fetch('https://minter.internal/fleet/forget', { method: 'POST', headers: fleet ? { [FLEET_HEADER]: JSON.stringify(fleet) } : {}, body: '{}' });
    return { status: res.status, ...(/** @type {any} */ (await res.json())) };
  };
  // NAMED, AND NEVER THE LEGACY FLEET.
  assert.equal((await forget(null)).status, 400);
  const legacy = await forget(BBB);
  assert.deepEqual([legacy.status, legacy.error?.code], [409, 'legacy_fleet']);
  assert.equal(legacyRows(), before);

  const gone = await forget(YUMI);
  assert.equal(gone.ok, true, gone.text);
  assert.deepEqual([gone.rows, gone.agents], [3, 1]);
  assert.deepEqual([...m.rows.keys()].filter((k) => k.includes(YUMI.id)), []);
  assert.deepEqual(m.rows.get('v:member:jason')?.items, {}, 'jason’s vault was yumi’s, and went with it');
  assert.equal(JSON.stringify(m.rows.get('v:43')), danas, 'what Dana keeps is hers in every fleet');
  assert.equal(legacyRows(), before);
  assert.deepEqual((await as(DANA, { op: 'org' }, { fleet: YUMI })).answer.admins, []);
});

test('a sealed change to one fleet’s organization is taken for that fleet alone, and never again under another’s name', async (t) => {
  const { m, as } = await twoFleets(t);
  // ELI ADMINISTERS BOTH: bbb's, and yumi's as its first.
  assert.equal((await as(ELI, { op: 'orgadmin', address: ELI }, { admin: true, fleet: YUMI })).ok, true);
  const added = await as(ELI, { op: 'orgadmin', address: DANA }, { fleet: YUMI });
  assert.equal(added.ok, true, added.text);
  // THE SAME SEALED REQUEST, SENT AGAIN under bbb's name or none, would have
  // made Dana an admin of bbb as well. It names yumi inside the seal.
  for (const named of [BBB, null]) {
    const again = await m.send('/vault/device', added.sent, named);
    assert.equal(again.error?.code, 'wrong_fleet', `${named ? 'bbb' : 'no fleet'}: ${again.text}`);
  }
  assert.deepEqual(m.rows.get('org:admins')?.admins, [ELI]);
  // A REQUEST NAMING NO FLEET is a phone from before it named one, and is
  // the legacy fleet's alone: a fleet of its own refuses it, for its tree
  // and for a member's vault both.
  assert.equal((await as(ELI, { op: 'orgmember', id: 'jason', kind: 'agent' }, { fleet: YUMI, sealFleet: null })).error?.code, 'fleet_unsealed');
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' }, { fleet: YUMI, sealFleet: null })).error?.code, 'fleet_unsealed');
  assert.equal((await as(ELI, { op: 'list', for: 'debbie' }, { fleet: BBB, sealFleet: null })).ok, true);
  assert.equal((await as(ELI, { op: 'org' })).ok, true);
  // Naming the legacy fleet with no fleet named outside is the legacy fleet,
  // once its id is known; naming yumi there is not.
  assert.equal((await as(ELI, { op: 'org' }, { sealFleet: BBB.id })).ok, true);
  assert.equal((await as(ELI, { op: 'org' }, { sealFleet: YUMI.id })).error?.code, 'wrong_fleet');
  // What is a person's own is the same in every fleet, and is not asked.
  assert.equal((await as(ELI, { op: 'list' }, { fleet: YUMI, sealFleet: null })).ok, true);
});

test('a fleet named under the legacy fleet’s name with another id is answered from no organization, nor is any fleet while the legacy one cannot be told', async (t) => {
  const { m, as } = await twoFleets(t);
  const posing = { ...YUMI, slug: 'bbb' };
  const r = await as(ELI, { op: 'org' }, { fleet: posing });
  assert.equal(r.error?.code, 'fleet_mismatch', r.text);
  const owners = await (await m.service.fetch('https://minter.internal/owners/add', { method: 'POST', headers: { [FLEET_HEADER]: JSON.stringify(posing) }, body: JSON.stringify({ org: 'acme' }) })).json();
  assert.equal(/** @type {any} */ (owners).error?.code, 'fleet_mismatch');
  assert.deepEqual([...m.rows.keys()].filter((k) => k.includes(YUMI.id)), []);

  // A MINTER NOT TOLD WHICH FLEET IS THE LEGACY ONE, holding the organization
  // from before there were fleets, answers no fleet's organization.
  const lone = await minter();
  t.after(lone.restore);
  assert.equal((await lone.phone({ op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'a phone' })).ok, true);
  assert.equal((await lone.phone({ op: 'orgadmin', address: ELI }, { admin: true })).ok, true);
  const res = await lone.service.fetch('https://minter.internal/vault/device', { method: 'POST', headers: { [FLEET_HEADER]: JSON.stringify(YUMI) }, body: JSON.stringify((await lone.phone({ op: 'org' })).sent) });
  assert.deepEqual([res.status, /** @type {any} */ (await res.json()).error?.code], [503, 'no_legacy']);
  // With nothing from before, a fleet of its own is answered as one.
  const fresh = await minter();
  t.after(fresh.restore);
  assert.equal((await fresh.phone({ op: 'org' }, { fleet: YUMI })).ok, true);
});

test('each fleet is told of its own ended sign-ins, once, whichever fleet asks first', async (t) => {
  const { m, as } = await twoFleets(t);
  assert.equal((await as(DANA, { op: 'orgadmin', address: DANA }, { admin: true, fleet: YUMI })).ok, true);
  assert.equal((await as(DANA, { op: 'orgmember', id: 'jason', kind: 'agent' }, { fleet: YUMI })).ok, true);
  const debbie = claudeSignInFor('two-fleets-debbie');
  const jason = claudeSignInFor('two-fleets-jason');
  const elis = claudeSignInFor('two-fleets-eli');
  assert.equal((await as(ELI, { op: 'put', name: 'claude', signIn: debbie, for: 'debbie' }, { fleet: BBB })).ok, true);
  assert.equal((await as(DANA, { op: 'put', name: 'claude', signIn: jason, for: 'jason' }, { fleet: YUMI })).ok, true);
  assert.equal((await as(ELI, { op: 'put', name: 'claude', signIn: elis })).ok, true);
  for (const made of [debbie, jason, elis]) revokeClaude(made.oauth.accessToken);
  cancelClaudeSignIns();
  /** @param {object} fleet @param {string[]} members */
  const check = async (fleet, members) => {
    const r = await m.send('/claude/check', { members }, fleet);
    assert.equal(r.ok, true, r.text);
    return r.ended.map((/** @type {any} */ e) => e.member ?? e.email).sort();
  };
  // YUMI ASKS FIRST, and hears of its own agent and nobody of bbb's.
  assert.deepEqual(await check(YUMI, [DANA]), ['jason']);
  // BBB, asking next, is told of its own: yumi asking first used up nothing.
  // EVERY PERSON'S, as it always was, its header or none: Eli holds no live
  // sign-in on bbb's coordinator, and is told of all the same.
  assert.deepEqual(await check(BBB, []), ['debbie', ELI]);
  // Once each: asked again after ten minutes, neither is told again.
  for (const k of [...m.rows.keys()].filter((k) => k.startsWith('claude-checked'))) m.rows.delete(k);
  assert.deepEqual(await check(YUMI, [DANA]), []);
  assert.deepEqual(await check(BBB, []), []);

  // A FORGOTTEN FLEET'S CHECKS GO WITH IT.
  assert.equal((await m.service.fetch('https://minter.internal/fleet/forget', { method: 'POST', headers: { [FLEET_HEADER]: JSON.stringify(YUMI) }, body: '{}' })).status, 200);
  assert.deepEqual([...m.rows.keys()].filter((k) => k.includes(YUMI.id)), []);
});

test('a fleet the minter keeps nothing of is not asked after, and no number of fleets asks more than the cap in ten minutes', async (t) => {
  const { m } = await twoFleets(t);
  /** @param {number} i */
  const fleetNo = (i) => ({ id: `f${String(i).padStart(19, '0')}`, slug: `made${i}`, origin: `https://made${i}.fltwrt.com` });
  const before = m.rows.size;
  // IDS NOBODY MADE: answered with nothing, and nothing written for them.
  for (let i = 0; i < 5; i += 1) {
    const r = await m.send('/claude/check', { members: [ELI] }, fleetNo(i));
    assert.deepEqual([r.ok, r.ended, r.text], [true, [], 'This minter keeps nothing for this fleet yet.']);
  }
  assert.equal(m.rows.size, before);
  // FLEETS IT KEEPS, each with its own list: all but one of
  // CLAUDE_CHECKS_PER_WINDOW are asked after in ten minutes, and the next is
  // turned away without a row of its own, to be asked after next time.
  const known = Array.from({ length: CLAUDE_CHECKS_PER_WINDOW }, (_, i) => fleetNo(100 + i));
  for (const f of known) assert.equal((await m.send('/owners/set', { owners: [] }, f)).ok, true);
  for (const f of known.slice(0, -1)) assert.equal((await m.send('/claude/check', { members: [] }, f)).text, '');
  const last = /** @type {{ id: string }} */ (known.at(-1));
  const turned = await m.send('/claude/check', { members: [] }, last);
  assert.match(turned.text, new RegExp(`for ${CLAUDE_CHECKS_PER_WINDOW - 1} fleets in the last ten minutes`));
  assert.equal(m.rows.has(`claude-checked:${last.id}`), false);
  // THE ONE LEFT IS THE LEGACY FLEET'S, which no number of others uses up.
  assert.equal((await m.send('/claude/check', { members: [] }, BBB)).text, '');
});

test('a box on a coordinator that holds one fleet names the id it was given, and is answered from the one tree there is', async (t) => {
  // NO FLEET EVER NAMED HERE, as a minter behind a coordinator in single
  // mode with FLEETWRIGHT_FLEET_ID set: that coordinator names none, and its
  // box names the id it pinned. Refusing it as another fleet's handed a
  // single-mode box nothing from protocol 29 on.
  const m = await minter();
  t.after(m.restore);
  let clock = Date.now() - 60_000;
  /** @param {Record<string, unknown>} body */
  const as = (body) => m.phone(body, { person: ELI, at: (clock += 10) });
  const office = await generateKeyPair();
  assert.equal((await as({ op: 'devicekey', key: (await generateKeyPair()).publicJwk, label: 'a phone' })).ok, true);
  assert.equal((await as({ op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await as({ op: 'grant', hostKey: office.publicJwk, label: 'office-box' })).ok, true);
  const single = 'q1w2e3r4t5y6u7i8o9p0';
  const r = await m.box(office, { inFleet: single, members: [ELI], fleet: /** @type {any} */ (null) });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.answer.accounts[0]?.items[0]?.value, 'npm_abc');
  assert.equal((await m.keys(office, { inFleet: single, fleet: /** @type {any} */ (null) })).ok, true);
  // A COORDINATOR THAT NAMES A FLEET is answered for that fleet only, here as anywhere.
  assert.equal((await m.box(office, { inFleet: single, members: [ELI], fleet: YUMI })).error?.code, 'wrong_fleet');
});

test('a box that names its fleet is answered only for that fleet, and one that names none as before (protocol 29)', async (t) => {
  const { m, as } = await twoFleets(t);
  const office = await generateKeyPair();
  assert.equal((await as(ELI, { op: 'put', name: 'secret:NPM_TOKEN', value: 'npm_abc' })).ok, true);
  assert.equal((await as(ELI, { op: 'grant', hostKey: office.publicJwk, label: 'office-box' })).ok, true);
  // In bbb, naming bbb: answered, with or without bbb's header, once the
  // legacy fleet's id is known.
  for (const named of [BBB, null]) {
    const r = await m.box(office, { inFleet: BBB.id, members: [ELI], fleet: /** @type {any} */ (named) });
    assert.equal(r.ok, true, `${named ? 'bbb' : 'no header'}: ${r.text}`);
    assert.equal(r.answer.accounts[0]?.items[0]?.value, 'npm_abc');
    assert.equal((await m.keys(office, { inFleet: BBB.id, fleet: /** @type {any} */ (named) })).ok, true);
  }
  // THE SAME BOX'S REQUEST, SENT IN YUMI'S NAME: refused, and it is handed nothing.
  const elsewhere = await m.box(office, { inFleet: BBB.id, members: [ELI], fleet: YUMI });
  assert.deepEqual([elsewhere.ok, elsewhere.error?.code], [false, 'wrong_fleet']);
  assert.equal(elsewhere.sealed, undefined);
  assert.equal((await m.keys(office, { inFleet: BBB.id, fleet: YUMI })).error?.code, 'wrong_fleet');
  // A box naming no fleet is from before, and answered as it always was.
  assert.equal((await m.box(office, { members: [ELI], fleet: BBB })).ok, true);
  assert.equal((await m.box(office, { inFleet: 'not-a-fleet', members: [ELI] })).error?.code, 'bad_params');
});
