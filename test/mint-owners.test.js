// The GitHub organizations a fleet of its own mints runner tokens into, set by
// its own admins after a fresh GitHub sign-in proves they own each one (Eli's
// decision 4; src/fleet/coordinator/mint-owners.js).
//
// Through the Worker's front door (test/helpers/tenant-deployment.js), with
// the real minting Worker behind the fleets' MINTER binding, so what an admin
// adds is what the minter keeps, and GitHub stood in: its token endpoint and
// the three questions asked of its API with the admin's own token.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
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
 * @param {{ login?: string, roles?: Record<string, string>, installed?: string[], codes?: string[] }} o
 */
function github({ login = 'yumi-gh', roles = { acme: 'admin', globex: 'member' }, installed = ['Acme', 'globex'], codes = [CODE] } = {}) {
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
    if (u.pathname === '/user/installations') return json(200, { installations: installed.map((o) => ({ account: { login: o, type: 'Organization' } })) });
    if (u.pathname.startsWith('/applications/')) return new Response(null, { status: 204 });
    return json(404, {});
  });
  return { asked, restore: () => { globalThis.fetch = beneath; } };
}

/** The minting Worker over a map, as a coordinator's binding reaches it. */
function minter() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  /** @type {Record<string, any>} */
  const env = { FLEETWRIGHT_LEGACY_TENANT: 'bbb' };
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  return { rows, binding: { fetch: (/** @type {string} */ u, /** @type {any} */ i) => minterWorker.fetch(new Request(u, i), env) } };
}

async function setUp() {
  const m = minter();
  const d = await deploymentOf(issuer, { MINTER: m.binding, FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'app-secret' });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  await d.call(d.YUMI, '/api/settings/allow', { method: 'PUT', token: yumi.token, body: { allow: ['@b.test'] } });
  const mo = await d.signIn(d.YUMI, 'mo@b.test');
  /** @param {Record<string, unknown>} over */
  const add = (over = {}) => d.call(d.YUMI, '/api/github/orgs', { method: 'POST', token: yumi.token, body: { org: 'acme', code: CODE, verifier: VERIFIER, redirectUri: REDIRECT, ...over } });
  return { m, d, yumi, mo, add };
}

test('an admin adds an organization only by signing in to GitHub now, as one of its owners, where the App is installed', async (t) => {
  const { m, d, yumi, mo, add } = await setUp();
  const gh = github();
  t.after(gh.restore);
  assert.deepEqual((await d.call(d.YUMI, '/api/github/orgs', { token: yumi.token })).body, { ok: true, applies: true, orgs: [] });

  // No sign-in, or one GitHub no longer takes: sign in again.
  for (const over of [{ code: undefined }, { verifier: 'short' }, { code: 'a-code-already-spent' }]) {
    const r = await add(over);
    assert.deepEqual([r.status, r.body.error.code, r.body.text], [400, 'stale_signin', 'Sign in with GitHub again to add an organization.'], JSON.stringify(over));
  }
  // Not an owner: a member of globex, and nothing at initech.
  for (const org of ['globex', 'initech']) {
    const r = await add({ org });
    assert.deepEqual([r.status, r.body.error.code, r.body.text], [403, 'not_owner', `Your GitHub account is not an owner of ${org}, so this fleet cannot mint for it.`]);
  }
  assert.equal(m.rows.get(`owners:${d.yumi.id}`), undefined, 'a refused organization reached the minter');

  const added = await add({ org: 'Acme' });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.orgs.map((/** @type {any} */ o) => [o.org, o.addedBy]), [['acme', 'yumi@b.test']]);
  // THE MINTER KEEPS IT, for this fleet.
  assert.deepEqual(m.rows.get(`owners:${d.yumi.id}`)?.owners, ['acme']);
  // Asked with the admin's own token, then the token revoked.
  assert.deepEqual(gh.asked.slice(-5), [
    'POST github.com/login/oauth/access_token',
    'GET api.github.com/user',
    'GET api.github.com/user/memberships/orgs/acme',
    'GET api.github.com/user/installations',
    'DELETE api.github.com/applications/Iv23liTEST/token',
  ]);
  // Written into the fleet's events, the refusals too.
  const { f } = await d.object(d.yumi.doName);
  const said = f.core.recentEvents(null).filter((/** @type {any} */ e) => e.event === 'github.orgs').map((/** @type {any} */ e) => e.text);
  assert.ok(said.some((/** @type {string} */ x) => /added acme, as GitHub's yumi-gh/.test(x)));
  assert.ok(said.some((/** @type {string} */ x) => /could not add globex/.test(x)));

  // A member reads none of it and changes none of it.
  assert.equal((await d.call(d.YUMI, '/api/github/orgs', { token: mo.token })).status, 403);
  assert.equal((await d.call(d.YUMI, '/api/github/orgs/acme', { method: 'DELETE', token: mo.token })).status, 403);
  // Any admin removes one, with no sign-in.
  const removed = await d.call(d.YUMI, '/api/github/orgs/acme', { method: 'DELETE', token: yumi.token });
  assert.deepEqual([removed.status, removed.body.orgs], [200, []]);
  assert.deepEqual(m.rows.get(`owners:${d.yumi.id}`)?.owners, []);
});

test('the App not installed is said by name, and the legacy fleet’s list is the setting', async (t) => {
  const { d, add } = await setUp();
  const gh = github({ roles: { acme: 'admin' }, installed: ['globex'] });
  t.after(gh.restore);
  const r = await add();
  assert.deepEqual([r.status, r.body.error.code, r.body.text], [409, 'app_not_installed', "Fleetwright's GitHub App is not installed on acme."]);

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
  const legacy = await d.call(LEGACY, '/api/github/orgs', { method: 'POST', token: eli.token, body: { org: 'acme', code: CODE, verifier: VERIFIER, redirectUri: REDIRECT } });
  assert.deepEqual([legacy.status, legacy.body.error.code], [409, 'legacy_fleet']);
  assert.equal((await d.call(LEGACY, '/api/github/orgs/acme', { method: 'DELETE', token: eli.token })).body.error.code, 'legacy_fleet');
});
