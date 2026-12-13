// The GitHub organizations a fleet of its own mints runner tokens into, set by
// its own admins after a fresh GitHub sign-in proves to the minter that they
// own each one (Eli's decision 4; src/fleet/minter/org-proof.js).
//
// Through the Worker's front door (test/helpers/tenant-deployment.js), with
// the real minting Worker behind the fleets' MINTER binding, so what an admin
// adds is what the minter keeps, and GitHub stood in: its token endpoint and
// the three questions asked of its API with the admin's own token. The proof
// is sealed to the minter's key as a phone seals it, and the coordinator
// between them holds no GitHub client secret at all: it relays.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
import { newDepositKey, seal, ORG_PROOF_AAD } from '../src/fleet/seal.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { deployment as deploymentOf, LEGACY } from './helpers/tenant-deployment.js';

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

const CODE = 'a-code-from-github';
const VERIFIER = 'v'.repeat(43);
const REDIRECT = 'https://yumi.fltwrt.test/oauth/github/callback';

/**
 * GitHub as the coordinator asks it: `code` exchanges for a token for
 * `login`, who is `roles[org]` of each org, where the App is installed on
 * `installed`. Every call written down.
 *
 * `installs`, when given, is the status GitHub answers the installations
 * list with instead of 200.
 *
 * @param {{ login?: string, roles?: Record<string, string>, installed?: string[], codes?: string[], installs?: number }} o
 */
function github({ login = 'yumi-gh', roles = { acme: 'admin', globex: 'member' }, installed = ['Acme', 'globex'], codes = [CODE], installs } = {}) {
  /** @type {string[]} */
  const asked = [];
  const beneath = globalThis.fetch;
  const json = (/** @type {number} */ status, /** @type {any} */ body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'github.com' && u.hostname !== 'api.github.com') return beneath(url, init);
    asked.push(`${init.method || 'GET'} ${u.hostname}${u.pathname}`);
    if (u.pathname === '/login/oauth/access_token') {
      const form = new URLSearchParams(init.body);
      const good = codes.includes(String(form.get('code'))) && form.get('code_verifier') === VERIFIER && form.get('client_secret') === 'app-secret';
      return json(200, good ? { access_token: 'ghu_fresh' } : { error: 'bad_verification_code' });
    }
    if (init.headers?.authorization !== 'Bearer ghu_fresh' && !u.pathname.startsWith('/applications/')) return json(401, {});
    if (u.pathname === '/user') return json(200, { login });
    const member = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(u.pathname);
    if (member) {
      if (roles[member[1]] === 'hidden') return json(403, { message: 'Resource not accessible by integration' });
      return roles[member[1]] ? json(200, { role: roles[member[1]], state: 'active' }) : json(404, {});
    }
    if (u.pathname === '/user/installations') {
      if (installs) return json(installs, { message: 'API rate limit exceeded' });
      // A hundred a page at most, as GitHub pages them.
      const per = Math.min(Number(u.searchParams.get('per_page') ?? 30), 100);
      const page = Number(u.searchParams.get('page') ?? 1);
      return json(200, { installations: installed.slice((page - 1) * per, page * per).map((o) => ({ account: { login: o, type: 'Organization' } })) });
    }
    if (u.pathname.startsWith('/applications/')) return new Response(null, { status: 204 });
    return json(404, {});
  });
  return { asked, restore: () => { globalThis.fetch = beneath; } };
}

/** The minting Worker over a map, as a coordinator's binding reaches it, holding the GitHub App's secret. */
async function minter() {
  const deposit = await newDepositKey();
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  /** @type {Record<string, any>} */
  const env = { FLEETWRIGHT_LEGACY_TENANT: 'bbb', FLEETWRIGHT_MINTER_DEPOSIT_KEY: deposit.secret, FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'app-secret' };
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  /** @type {string[]} */
  const relayed = [];
  /** @type {string[]} */
  const fleets = [];
  return {
    rows,
    relayed,
    fleets,
    publicKey: deposit.publicKey,
    binding: {
      fetch: (/** @type {string} */ u, /** @type {any} */ i) => {
        relayed.push(String(i?.body ?? ''));
        if (i?.headers?.['x-fleetwright-fleet']) fleets.push(i.headers['x-fleetwright-fleet']);
        return minterWorker.fetch(new Request(u, i), env);
      },
    },
  };
}

async function setUp() {
  const m = await minter();
  const d = await deploymentOf(issuer, { MINTER: m.binding, FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST' });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  await d.call(d.YUMI, '/api/settings/allow', { method: 'PUT', token: yumi.token, body: { allow: ['@b.test'] } });
  const mo = await d.signIn(d.YUMI, 'mo@b.test');
  /** A proof as a phone seals it: to the minter's key, naming this fleet inside. @param {Record<string, unknown>} over */
  const proof = async (over = {}) => ({ sealed: await seal({ to: m.publicKey, aad: ORG_PROOF_AAD, payload: { v: 1, org: 'acme', code: CODE, verifier: VERIFIER, redirectUri: REDIRECT, fleet: d.yumi.id, at: Date.now(), ...over } }) });
  /** @param {Record<string, unknown>} over */
  const add = async (over = {}) => d.call(d.YUMI, '/api/github/orgs', { method: 'POST', token: yumi.token, body: await proof(over) });
  return { m, d, yumi, mo, add, proof };
}

test('an admin adds an organization only by signing in to GitHub now, as one of its owners, where the App is installed', async (t) => {
  const { m, d, yumi, mo, add } = await setUp();
  const gh = github();
  t.after(gh.restore);
  assert.deepEqual((await d.call(d.YUMI, '/api/github/orgs', { token: yumi.token })).body, { ok: true, applies: true, orgs: [] });

  // No sign-in, one GitHub no longer takes, or one sealed too long ago: sign in again.
  for (const over of [{ code: undefined }, { verifier: 'short' }, { code: 'a-code-already-spent' }, { at: Date.now() - 11 * 60_000 }]) {
    const r = await add(over);
    assert.deepEqual([r.status, r.body.error.code, r.body.text], [400, 'stale_signin', 'Sign in with GitHub again to add an organization.'], JSON.stringify(over));
  }
  // The code in the clear, as the coordinator once took it, is no proof.
  const plain = await d.call(d.YUMI, '/api/github/orgs', { method: 'POST', token: yumi.token, body: { org: 'acme', code: CODE, verifier: VERIFIER, redirectUri: REDIRECT } });
  assert.deepEqual([plain.status, plain.body.error.code], [400, 'stale_signin']);
  // Not an owner: a member of globex, where the App is installed.
  const member = await add({ org: 'globex' });
  assert.deepEqual([member.status, member.body.error.code, member.body.text], [403, 'not_owner', 'Your GitHub account is not an owner of globex, so this fleet cannot mint for it.']);
  // Nothing at initech, the App included: the App is said first, since
  // nothing can be minted there until it is installed, whoever owns it.
  const nothing = await add({ org: 'initech' });
  assert.deepEqual([nothing.status, nothing.body.error.code], [409, 'app_not_installed']);
  assert.equal(m.rows.get(`owners:${d.yumi.id}`), undefined, 'a refused organization reached the minter');

  const added = await add({ org: 'Acme' });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.orgs.map((/** @type {any} */ o) => [o.org, o.addedBy]), [['acme', 'yumi@b.test']]);
  // THE MINTER KEEPS IT, for this fleet.
  assert.deepEqual(m.rows.get(`owners:${d.yumi.id}`)?.owners, ['acme']);
  // THE COORDINATOR NEVER HELD THE CODE: what it sent the minter is the
  // sealed blob, and nothing in the clear that GitHub would take.
  assert.ok(m.relayed.length > 0);
  for (const body of m.relayed) assert.doesNotMatch(body, new RegExp(`${CODE}|${VERIFIER}|ghu_fresh`));
  // Asked with the admin's own token, then the token revoked.
  assert.deepEqual(gh.asked.slice(-5), [
    'POST github.com/login/oauth/access_token',
    'GET api.github.com/user',
    'GET api.github.com/user/installations',
    'GET api.github.com/user/memberships/orgs/acme',
    'DELETE api.github.com/applications/Iv23liTEST/token',
  ]);
  // Written into the fleet's events, the refusals too.
  const { f } = await d.object(d.yumi.doName);
  const said = f.core.recentEvents(null).filter((/** @type {any} */ e) => e.event === 'github.orgs').map((/** @type {any} */ e) => e.text);
  assert.ok(said.some((/** @type {string} */ x) => /added acme, as GitHub's yumi-gh/.test(x)));
  assert.ok(said.some((/** @type {string} */ x) => /could not add an organization: Your GitHub account is not an owner of globex/.test(x)));

  // A member reads none of it and changes none of it.
  assert.equal((await d.call(d.YUMI, '/api/github/orgs', { token: mo.token })).status, 403);
  assert.equal((await d.call(d.YUMI, '/api/github/orgs/acme', { method: 'DELETE', token: mo.token })).status, 403);
  // Any admin removes one, with no sign-in.
  const removed = await d.call(d.YUMI, '/api/github/orgs/acme', { method: 'DELETE', token: yumi.token });
  assert.deepEqual([removed.status, removed.body.orgs], [200, []]);
  assert.deepEqual(m.rows.get(`owners:${d.yumi.id}`)?.owners, []);
});

test('a proof made for one fleet adds nothing to another, and an add the coordinator vouches for is refused by the minter', async (t) => {
  const { m, d, add } = await setUp();
  const gh = github();
  t.after(gh.restore);
  // SEALED NAMING ANOTHER FLEET, relayed to this one: refused before GitHub is asked.
  const elsewhere = await add({ fleet: 'f0000000000000000009' });
  assert.deepEqual([elsewhere.status, elsewhere.body.error.code], [403, 'wrong_fleet']);
  // SEALED TO ANOTHER KEY: the minter cannot open it.
  const stranger = await newDepositKey();
  const sealed = await seal({ to: stranger.publicKey, aad: ORG_PROOF_AAD, payload: { v: 1, org: 'acme', code: CODE, verifier: VERIFIER, redirectUri: REDIRECT, fleet: d.yumi.id, at: Date.now() } });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const unopened = await d.call(d.YUMI, '/api/github/orgs', { method: 'POST', token: yumi.token, body: { sealed } });
  assert.deepEqual([unopened.status, unopened.body.error.code], [400, 'unsealed']);
  assert.deepEqual(gh.asked, [], 'GitHub was asked for a proof that should not have been opened');
  // THE OLD ROUTE, the coordinator's word that it checked: refused, and the list as it was.
  const header = { 'x-fleetwright-fleet': /** @type {string} */ (m.fleets.at(-1)) };
  assert.ok(header['x-fleetwright-fleet'], 'the coordinator named no fleet to the minter');
  for (const [path, body] of /** @type {Array<[string, any]>} */ ([['/owners/add', { org: 'acme' }], ['/owners/set', { owners: ['acme'] }]])) {
    const res = await m.binding.fetch(`https://minter.internal${path}`, { method: 'POST', headers: header, body: JSON.stringify(body) });
    assert.deepEqual([res.status, /** @type {any} */ (await res.json()).error?.code], [403, 'unproven'], path);
  }
  assert.notDeepEqual(m.rows.get(`owners:${d.yumi.id}`)?.owners, ['acme']);
});

test('the App not installed is said by name, and the legacy fleet’s list is the setting', async (t) => {
  const { d, add, proof } = await setUp();
  const gh = github({ roles: { acme: 'admin' }, installed: ['globex'] });
  t.after(gh.restore);
  const r = await add();
  assert.deepEqual([r.status, r.body.error.code, r.body.text], [409, 'app_not_installed', "Fleetwright's GitHub App is not installed on acme."]);
  // AND WHERE GITHUB ANSWERS THE MEMBERSHIP 403, as it does for an
  // organization without the App: still the App, not the Members permission.
  gh.restore();
  const without = github({ roles: { acme: 'hidden' }, installed: ['globex'] });
  const w = await add();
  without.restore();
  assert.deepEqual([w.status, w.body.error.code], [409, 'app_not_installed'], w.body.text);
  // INSTALLED BEYOND THE FIRST HUNDRED this person can see: found on the next page.
  const many = github({ roles: { acme: 'admin' }, installed: [...Array.from({ length: 150 }, (_, i) => `org${i}`), 'acme'] });
  const found = await add();
  many.restore();
  assert.equal(found.status, 200, JSON.stringify(found.body));
  // GITHUB NOT ANSWERING THE INSTALLATIONS is not the App missing: said as
  // GitHub unreachable, so the owner is not sent to install it again.
  for (const status of [403, 503]) {
    const down = github({ roles: { acme: 'admin' }, installed: ['Acme'], installs: status });
    const u = await add();
    down.restore();
    assert.deepEqual([u.status, u.body.error.code], [502, 'github_unreachable'], `${status}: ${u.body.text}`);
  }

  // GITHUB NOT SAYING is not "not an owner": while the App has no Members
  // permission on the organization, GitHub answers 403, and the owner is told
  // what to accept rather than that they do not own it.
  gh.restore();
  const hidden = github({ roles: { acme: 'hidden' } });
  t.after(hidden.restore);
  const h = await add();
  assert.deepEqual([h.status, h.body.error.code], [403, 'members_permission']);
  assert.match(h.body.text, /may not have the Members permission there yet/);

  const eli = await d.signIn(LEGACY, 'eli@a.test');
  assert.deepEqual((await d.call(LEGACY, '/api/github/orgs', { token: eli.token })).body, { ok: true, applies: false });
  const legacy = await d.call(LEGACY, '/api/github/orgs', { method: 'POST', token: eli.token, body: await proof() });
  assert.deepEqual([legacy.status, legacy.body.error.code], [409, 'legacy_fleet']);
  assert.equal((await d.call(LEGACY, '/api/github/orgs/acme', { method: 'DELETE', token: eli.token })).body.error.code, 'legacy_fleet');
});
