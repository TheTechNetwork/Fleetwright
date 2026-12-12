// One minting Worker for every fleet on a coordinator (CONTRACT-T §3.5).
//
//   node --test test/minter-fleets.test.js
//
// The App key mints for every installation, and a coordinator that holds
// several fleets shares the Worker that holds it. So whose repositories a
// runner may be minted into is a list per fleet, and which fleet a runner is
// in comes from its job token, which GitHub signs, and not from the
// coordinator, which only names a fleet for the minter to check. These run
// the minting Worker itself (worker/src/minter.js) with its own object, and
// stand in only GitHub: its key set, through test/helpers/actions-issuer.js,
// and the three questions a mint asks of its API.
//
// What the coordinator sends is held end to end in test/repo-tokens.test.js,
// where a runner older than protocol 27 asks through a coordinator holding
// the legacy fleet, and through one holding another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

import minterWorker, { ClaudeLogins, KEY_PATH } from '../worker/src/minter.js';
import { checkMove } from '../src/fleet/protocol/relocate.js';
import { bindingFor, newSealKey } from '../src/fleet/seal.js';
import { forgetJwks } from '../src/fleet/coordinator/oidc.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';
import { actionsIssuer } from './helpers/actions-issuer.js';

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/mint-binding.json', import.meta.url), 'utf8'));

/** The legacy fleet, `bbb`, and a second fleet, `yumi`, as the coordinator names them. */
const BBB = { id: 'k3v9q0x2m8a1z7c4n6p5', slug: 'bbb', origin: 'https://fleet.thetech.network' };
const YUMI = { id: 'r8t2w4y6u1i3o5e7d9f0', slug: 'yumi', origin: 'https://yumi.fltwrt.com' };

/** A runner job its owner started in their own runner repository, as GitHub describes it. */
const RUNNER_JOB = {
  repository: 'eli/runners',
  repository_owner: 'eli',
  repository_owner_id: 42,
  job_workflow_ref: 'eli/runners/.github/workflows/runner-linux.yml@refs/heads/main',
  event_name: 'workflow_dispatch',
  actor: 'eli',
  actor_id: 42,
};

const json = (/** @type {number} */ status, /** @type {any} */ body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * The minting Worker, its object, and GitHub. `acme` is the setting's list,
 * and `bbb` the legacy fleet's name, as the deploy passes both.
 *
 * @param {Record<string, string>} [env]
 */
async function minter(env = {}) {
  forgetJwks();
  const issuer = await actionsIssuer();
  const app = generateKeyPairSync('rsa', { modulusLength: 2048 });
  /** Every path GitHub's API was asked. @type {string[]} */
  const asked = [];
  const beneath = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.github.com') return beneath(url, init);
    const path = u.pathname.toLowerCase();
    asked.push(path);
    if (path === '/repos/acme/app/installation') return json(200, { id: 9 });
    if (path === '/repos/acme/app/collaborators/eli/permission') return json(200, { permission: 'write', user: { id: 42, login: 'eli' } });
    if (path === '/app/installations/9/access_tokens') {
      const body = JSON.parse(init.body);
      return json(201, {
        token: body.permissions?.metadata ? 'ghs_probe' : 'ghs_minted',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: body.permissions,
        repositories: [{ full_name: 'acme/app' }],
      });
    }
    return json(404, {});
  });
  /** @type {Map<string, any>} */
  const rows = new Map();
  /** @type {Record<string, any>} */
  const workerEnv = {
    FLEETWRIGHT_GITHUB_APP_KEY: app.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST',
    FLEETWRIGHT_GITHUB_MINT_OWNERS: 'acme',
    FLEETWRIGHT_LEGACY_TENANT: 'bbb',
    ...env,
  };
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
  };
  const objectFor = () => new ClaudeLogins({ storage }, workerEnv);
  let logins = objectFor();
  workerEnv.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };

  /** @param {string} path @param {any} body @param {object|null} named */
  const ask = async (path, body, named) => {
    const headers = named ? { [FLEET_HEADER]: JSON.stringify(named) } : {};
    return /** @type {any} */ (await (await minterWorker.fetch(new Request(`https://minter.internal${path}`, { method: 'POST', headers, body: JSON.stringify(body) }), workerEnv)).json());
  };
  /**
   * A runner's ask for acme/app: its job token bound to `bound` (a fleet's
   * id, or null for a runner older than 27), relayed by a coordinator that
   * names `named` (or none).
   * @param {string|null} bound @param {object|null} named
   */
  const mint = async (bound, named) => {
    const { publicKey: key } = await newSealKey();
    const job = await issuer.sign({ ...RUNNER_JOB, aud: await bindingFor({ fleet: bound, repo: 'acme/app', key }) });
    return ask('/mint', { repo: 'acme/app', job, key }, named);
  };
  return {
    ask,
    mint,
    asked,
    rows,
    env: workerEnv,
    /** The object evicted and made again over the same rows, as a deploy does. */
    restart: () => { logins = objectFor(); },
    restore: () => {
      globalThis.fetch = beneath;
      issuer.restore();
    },
  };
}

test('a runner older than 27 asks for exactly the audience it always did, and a fleet\'s id makes another', async () => {
  const { key } = FIXTURE;
  for (const { repo, binding } of FIXTURE.bindings) {
    assert.equal(await bindingFor({ repo, key }), binding, `${repo}: the bytes a runner without a fleet binds changed`);
    assert.equal(await bindingFor({ fleet: null, repo, key }), binding);
    const inBbb = await bindingFor({ fleet: BBB.id, repo, key });
    assert.match(inBbb, /^fleetwright-mint:[A-Za-z0-9_-]{43}$/);
    assert.notEqual(inBbb, binding, `${repo}: the fleet did not join the binding`);
    assert.notEqual(inBbb, await bindingFor({ fleet: YUMI.id, repo, key }), `${repo}: two fleets bind alike`);
  }
  // A slug is not an id, and binding to one would bind to no fleet a minter knows.
  await assert.rejects(bindingFor({ fleet: 'bbb', repo: 'acme/app', key }), TypeError);
});

test('a job is minted for by its own fleet\'s list, and never by the list of a fleet the coordinator names instead (isolation 7)', async (t) => {
  const m = await minter();
  t.after(m.restore);
  /** @type {[string, string|null, object|null, string|null][]} */
  const cases = [
    // [what, the fleet the job binds, the fleet the coordinator names, the refusal or null for minted]
    ['a runner of bbb at 27', BBB.id, BBB, null],
    ['a runner older than 27, in the legacy fleet', null, BBB, null],
    ['a runner older than 27, on a coordinator with one fleet', null, null, null],
    ['a runner of yumi, whose fleet has no list of its own', YUMI.id, YUMI, 'not_a_minter'],
    ['a runner of yumi, relayed by a coordinator naming bbb for bbb\'s list', YUMI.id, BBB, 'bad_job'],
    ['a runner older than 27, in yumi', null, YUMI, 'bad_job'],
    ['a runner of bbb, relayed by a coordinator naming no fleet', BBB.id, null, 'bad_job'],
  ];
  for (const [what, bound, named, refused] of cases) {
    const before = m.asked.filter((p) => p.endsWith('/access_tokens')).length;
    const r = await m.mint(bound, named);
    const minted = m.asked.filter((p) => p.endsWith('/access_tokens')).length - before;
    if (refused === null) {
      assert.equal(r.ok, true, `${what}: ${r.text}`);
      assert.equal(r.repo, 'acme/app', what);
    } else {
      assert.equal(r.ok, false, `${what}: minted`);
      assert.equal(r.error?.code, refused, `${what}: ${r.text}`);
      assert.equal(minted, 0, `${what}: GitHub was asked for a token`);
    }
  }
  // A RUNNER OLDER THAN 27 OUTSIDE THE LEGACY FLEET is told why, since
  // nothing is wrong with its token but its age.
  assert.match(String((await m.mint(null, YUMI)).text), /bound to no fleet.*legacy fleet/);
  // No list is "nobody": yumi's runner is sent to one of yumi's own boxes.
  assert.equal((await m.mint(YUMI.id, YUMI)).needsMinter, true);
});

test('the legacy fleet\'s list is the setting, kept as its row, and its id is kept the first time it is named', async (t) => {
  const m = await minter();
  t.after(m.restore);
  assert.equal((await m.mint(BBB.id, BBB)).ok, true);
  assert.deepEqual(m.rows.get(`owners:${BBB.id}`)?.owners, ['acme']);

  // ANOTHER FLEET UNDER THE SAME NAME is another fleet: bbb's list stays
  // with the id it was first named with, across the object being made again.
  m.restart();
  const posing = { ...YUMI, slug: 'bbb' };
  assert.equal((await m.mint(YUMI.id, posing)).error?.code, 'not_a_minter');
  assert.equal((await m.mint(null, posing)).error?.code, 'bad_job');
  assert.equal((await m.mint(BBB.id, BBB)).ok, true);

  // THE SETTING STILL CHANGES IT, as a deploy with a new value always did.
  m.env.FLEETWRIGHT_GITHUB_MINT_OWNERS = 'globex';
  const after = await m.mint(BBB.id, BBB);
  assert.equal(after.error?.code, 'owner_not_allowed', after.text);
  assert.deepEqual(m.rows.get(`owners:${BBB.id}`)?.owners, ['globex']);
  assert.equal((await m.mint(null, BBB)).error?.code, 'owner_not_allowed');
});

test('the calls with no job token read the list of the fleet the coordinator names, and a name it could not have written is refused', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const ask = { role: 'archive', repo: 'acme/app-archive' };
  // In the legacy fleet's list, so GitHub is asked; it says the App is not
  // installed there, and that is said in full.
  const inBbb = await m.ask('/linked-repo', ask, BBB);
  assert.equal(inBbb.linkedRepo?.installed, false, inBbb.text);
  assert.ok(m.asked.includes('/repos/acme/app-archive/installation'));
  // Not in yumi's, so not this Worker's to say, and GitHub is not asked.
  const asked = m.asked.length;
  const inYumi = await m.ask('/linked-repo', ask, YUMI);
  assert.equal(inYumi.error?.code, 'owner_not_allowed', inYumi.text);
  assert.equal(inYumi.needsMinter, true);
  assert.equal(m.asked.length, asked, 'GitHub was asked about a repository outside yumi\'s list');

  // A HEADER THAT IS NOT ONE is not read as "no fleet", which would be the
  // legacy fleet's list.
  const res = await minterWorker.fetch(
    new Request('https://minter.internal/linked-repo', { method: 'POST', headers: { [FLEET_HEADER]: '{"id":"bbb"}' }, body: JSON.stringify(ask) }),
    m.env,
  );
  assert.equal(res.status, 400);
  assert.equal(/** @type {any} */ (await res.json()).error?.code, 'bad_fleet');
});

// A MOVE IS SIGNED ONLY TO THE NAMED FLEET'S OWN ADDRESS (CONTRACT-T §5.1).
// A box takes a move on this key's word, against the key it pinned from
// KEY_PATH, so this is the one place a coordinator naming fleet `yumi` could
// otherwise have a box sent to an address of its choosing.
test('a move is signed only for the named fleet, only to its own address, and with the key boxes pin', async (t) => {
  const m = await minter({ FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com' });
  t.after(m.restore);
  const notBefore = Date.parse('2027-01-04T00:00:00Z');
  const ask = { from: 'https://fleet.thetech.network', to: 'https://bbb.fltwrt.com', notBefore, notAfter: notBefore + 30 * 86_400_000 };

  const made = await m.ask('/relocate', ask, BBB);
  assert.equal(made.ok, true, made.text);
  assert.deepEqual(made.move, { v: 1, fleet: BBB.id, ...ask });
  // The key a box pinned is the public half on the one public path.
  const pinned = /** @type {any} */ (await (await minterWorker.fetch(new Request(`https://fleet.thetech.network${KEY_PATH}`), m.env)).json()).signing;
  assert.ok(pinned?.x, 'the well-known answer carries no signing key');
  const atBox = { move: made.move, signature: made.signature, pinnedKey: pinned, fleetId: BBB.id, current: ask.from, now: notBefore + 1 };
  assert.deepEqual(await checkMove(atBox), { ok: true, move: made.move });

  // Another fleet's address, named by the coordinator as bbb.
  const other = await m.ask('/relocate', { ...ask, to: 'https://yumi.fltwrt.com' }, BBB);
  assert.deepEqual(other, { ok: false, error: { code: 'bad_to' }, text: 'A fleet moves only to its own address.' });
  // A fleet named, and no header: nothing to sign for.
  assert.equal((await m.ask('/relocate', ask, null)).error?.code, 'bad_fleet');
  assert.equal((await m.ask('/relocate', { ...ask, from: 'http://fleet.thetech.network' }, BBB)).error?.code, 'bad_from');
  assert.equal((await m.ask('/relocate', { ...ask, notAfter: ask.notAfter + 1 }, BBB)).error?.code, 'bad_window');

  // THE ONE FLEET WHOSE ID AND SLUG THIS WORKER KEEPS, the legacy one: a
  // coordinator naming its slug with another id, or its id with another
  // slug, is not naming it, and nothing is signed.
  m.rows.set('legacy:fleet', { id: BBB.id, slug: 'bbb', at: 0 });
  const mismatch = { ok: false, error: { code: 'bad_fleet' }, text: "This fleet's id and address are not the same fleet's." };
  assert.deepEqual(await m.ask('/relocate', ask, { ...BBB, id: YUMI.id }), mismatch);
  assert.deepEqual(await m.ask('/relocate', { ...ask, to: 'https://yumi.fltwrt.com' }, { ...BBB, slug: 'yumi' }), mismatch);
  assert.equal((await m.ask('/relocate', ask, BBB)).ok, true, 'the legacy fleet named as itself is still signed for');

  // A move in no shape a box takes is refused before anything is signed.
  const object = m.env.LOGINS.get();
  const bad = await object.fetch('https://logins.internal/relocate', { method: 'POST', body: JSON.stringify({ move: { ...made.move, v: 2 }, slug: 'bbb' }) });
  assert.deepEqual([bad.status, /** @type {any} */ (await bad.json()).error?.code], [400, 'bad_move']);
});

test('a minter told no tenant domain signs no move', async (t) => {
  const m = await minter();
  t.after(m.restore);
  const notBefore = Date.parse('2027-01-04T00:00:00Z');
  const r = await m.ask('/relocate', { from: 'https://fleet.thetech.network', to: 'https://bbb.fltwrt.com', notBefore, notAfter: notBefore + 1 }, BBB);
  assert.equal(r.error?.code, 'bad_to');
});
