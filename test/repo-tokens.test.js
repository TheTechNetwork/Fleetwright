// A runner reaching private code: git credentials for one repository, for an
// hour, minted by a permanent box and sealed to the runner that asked.
//
//   node --test test/repo-tokens.test.js
//
// Driven end to end through the real pieces — the runner's sidecar, the Worker
// coordinator that enrols it, the minting box's sidecar — with only GitHub and
// the hub standing in. The contract under test is what docs/runner-central.md claims:
// the token cannot exceed the person or the repository, and the coordinator in
// the middle relays it without being able to read, redirect or re-aim it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeJwt, jwtVerify } from 'jose';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { forgetJwks } from '../src/fleet/coordinator/oidc.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { actionsIssuer } from './helpers/actions-issuer.js';
import { loadMinter } from '../src/fleet/host/minter-config.js';
import { serveRunnerBroker } from '../src/fleet/host/runner-broker.js';
import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { bindingFor } from '../src/fleet/seal.js';

const OWNER = 'eli@example.com';
/** A coordinator holding several fleets, its legacy one `bbb`, as production is configured. */
const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
  FLEETWRIGHT_LEGACY_HOST: 'fleet.thetech.network',
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};
const CLIENT_ID = 'Iv23liTEST';
const json = (/** @type {number} */ status, /** @type {any} */ body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A runner job the owner started, in their own repository, as GitHub would describe it. */
const RUNNER_JOB = {
  repository: 'eli/runners',
  repository_owner: 'eli',
  repository_owner_id: 42,
  job_workflow_ref: 'eli/runners/.github/workflows/runner-linux.yml@refs/heads/main',
  event_name: 'workflow_dispatch',
  actor: 'eli',
  actor_id: 42,
};

/** The same runner workflow, dispatched by the owner, in a repository neither theirs nor the fleet's. */
const STRANGERS_JOB = {
  repository: 'outsider/x',
  repository_owner: 'outsider',
  repository_owner_id: 2002,
  job_workflow_ref: 'outsider/x/.github/workflows/runner-linux.yml@refs/heads/main',
};

/** And in the fleet's own runner repository, which the owner did not create. */
const FLEET_JOB = {
  repository: 'acme/runners',
  repository_owner: 'acme',
  repository_owner_id: 5,
  job_workflow_ref: 'acme/runners/.github/workflows/runner-linux.yml@refs/heads/main',
};

/**
 * The whole path, wired: runner enrolment → runner sidecar → coordinator → the
 * minting Worker or a minting box → back.
 *
 * The runner is admitted as one is, through the Worker coordinator's
 * /api/enroll/actions, by the job it runs as and the claim it presents: a
 * ticket the fleet minted for OWNER (`claim: 'ticket'`, the default) or OWNER's
 * reusable runner token (`claim: 'runner-token'`). `enrolAs` is that job when
 * it is not the one asking for tokens. `worker` binds the real minting Worker
 * (worker/src/minter.js) to the coordinator, with these env values over the
 * defaults; `box: false` connects no permanent box at all, which is the case
 * the Worker exists for. `people` is who GitHub says may do what on acme/app,
 * by login, when that is more than eli. `tenant` makes the coordinator one
 * holding several fleets, with `bbb` the legacy one, and this the fleet it is
 * told it holds, as its Worker tells it; the minting Worker then keeps its
 * rows in an object of its own.
 *
 * @param {{ job?: Record<string, unknown>, enrolAs?: Record<string, unknown>, claim?: 'ticket'|'runner-token',
 *   access?: any, owners?: string[], minter?: boolean,
 *   worker?: Record<string, string>, box?: boolean, role?: string, permissionUserId?: number,
 *   people?: Record<string, { role: string, id: number }>,
 *   tenant?: { id: string, slug: string, origin: string },
 *   tamper?: { up?: (frame: any) => any, down?: (frame: any) => any } }} [opts]
 */
async function fleet(opts = {}) {
  forgetJwks();
  const issuer = await actionsIssuer();
  const app = generateKeyPairSync('rsa', { modulusLength: 2048 });
  /** What GitHub was asked with the App's credential. @type {Array<{ path: string, body: any, jwt: string }>} */
  const appCalls = [];
  const githubApp = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
    const path = String(url).replace('https://api.github.com', '');
    const bearer = String(init.headers?.authorization || '').replace(/^Bearer /, '');
    appCalls.push({ path, body: init.body ? JSON.parse(init.body) : null, jwt: bearer });
    // GitHub matches repository names without regard to case, and so does this.
    const lower = path.toLowerCase();
    if (lower === '/repos/acme/app/installation') return json(200, { id: 9 });
    // What the minting Worker asks with its probe token, and only with it.
    const about = /^\/repos\/acme\/app\/collaborators\/([^/]+)\/permission$/.exec(lower);
    if (about) {
      if (bearer !== 'ghs_probe') return json(401, {});
      const who = (opts.people ?? { eli: { role: opts.role ?? 'write', id: opts.permissionUserId ?? 42 } })[about[1]];
      return who ? json(200, { permission: who.role, user: { id: who.id, login: about[1] } }) : json(404, {});
    }
    if (path === '/app/installations/9/access_tokens') {
      const body = JSON.parse(init.body);
      return json(201, {
        token: body.permissions?.metadata ? 'ghs_probe' : 'ghs_minted_secret',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: body.permissions,
        repositories: [{ full_name: 'Acme/App' }],
      });
    }
    return json(404, {});
  });
  /** What the minting box asked its hub. @type {Array<{ line: string, meta: any }>} */
  const hubAsks = [];
  const hub = /** @type {any} */ ({
    command: async (/** @type {string} */ line, /** @type {any} */ meta) => {
      hubAsks.push({ line, meta });
      const access = opts.access ?? { userId: '42', login: 'eli', repo: 'Acme/App', pull: true, push: true };
      return access === 'not connected'
        ? { ok: false, text: 'GitHub is not connected for you on this box.', needsConnection: 'github' }
        : { ok: true, text: 'ok', githubAccess: access };
    },
  });

  // The minting Worker reaches GitHub through the global fetch, as it does in
  // a Worker; the issuer stub above already answers GitHub's key set there.
  const beneath = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    let host = '';
    try { host = new URL(String(url)).hostname; } catch { /* not a URL */ }
    return host === 'api.github.com' ? githubApp(url, init) : beneath(url, init);
  });
  /** @type {Record<string, any>} */
  const workerEnv = {
    FLEETWRIGHT_GITHUB_APP_KEY: app.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    FLEETWRIGHT_GITHUB_CLIENT_ID: CLIENT_ID,
    FLEETWRIGHT_GITHUB_MINT_OWNERS: 'acme',
    ...(opts.tenant ? { FLEETWRIGHT_LEGACY_TENANT: 'bbb' } : {}),
    ...(opts.worker || {}),
  };
  if (opts.tenant) {
    /** @type {Map<string, any>} */
    const kept = new Map();
    const logins = new ClaudeLogins({ storage: { get: async (/** @type {string} */ k) => kept.get(k), put: async (/** @type {string} */ k, /** @type {any} */ v) => void kept.set(k, v) } }, workerEnv);
    workerEnv.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  }
  /** @type {Map<string, any>} */
  const storage = new Map();
  /** @type {Promise<unknown>} */
  let restored = Promise.resolve();
  const state = /** @type {any} */ ({
    storage: {
      get: async (/** @type {string} */ k) => storage.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => { storage.set(k, JSON.parse(JSON.stringify(v))); },
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => (restored = fn()),
    getWebSockets: () => [],
    setAlarm: () => {},
  });
  const enrolAs = { ...RUNNER_JOB, ...(opts.enrolAs || opts.job || {}) };
  const fleetDo = new Fleet(state, {
    FLEETWRIGHT_ACTIONS_REPOS: String(enrolAs.repository),
    ...(opts.tenant ? TENANT_MODE : {}),
    ...(opts.worker
      ? { MINTER: { fetch: async (/** @type {string} */ url, /** @type {RequestInit} */ init) => minterWorker.fetch(new Request(url, init), workerEnv) } }
      : {}),
  });
  await restored;
  const core = fleetDo.core;
  const box = new Sidecar({
    hub,
    transport: /** @type {any} */ ({ origin: 'https://fleet.test' }),
    hostId: 'box',
    watch: false,
    fetchImpl: githubApp,
    minter: opts.minter === false ? null : { key: app.privateKey, clientId: CLIENT_ID, owners: opts.owners ?? ['acme'] },
  });
  if (opts.box !== false) {
    core.registry.connect('box', (/** @type {any} */ intent) => {
      void box.handle(intent).then((reply) => core.onHostMessage('box', reply));
    });
  }

  const claim =
    opts.claim === 'runner-token'
      ? /** @type {any} */ (await core.runnerTokens.issue(String(enrolAs.repository), { email: OWNER })).token
      : (await core.runnerTickets.mint({ owner: OWNER, platform: 'linux' }))?.token;
  const enrolled = /** @type {any} */ (
    await (
      await fleetDo.fetch(
        new Request('https://fleet.test/api/enroll/actions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(opts.tenant ? { [FLEET_HEADER]: JSON.stringify(opts.tenant) } : {}) },
          body: JSON.stringify({ token: await issuer.sign({ ...enrolAs, aud: 'fleetwright' }), claim, publicJwk: (await generateKeyPair()).publicJwk }),
        }),
      )
    ).json()
  );
  assert.equal(enrolled.ok, true, enrolled.text);
  const hostId = String(enrolled.hostId);

  /** Every frame the runner was sent, as it arrived. @type {any[]} */
  const down = [];
  const runner = new Sidecar({
    hub: /** @type {any} */ ({}),
    transport: /** @type {any} */ ({
      origin: 'https://fleet.test',
      send: (/** @type {any} */ frame) => core.onHostMessage(hostId, opts.tamper?.up ? opts.tamper.up(frame) : frame),
    }),
    hostId,
    watch: false,
    jobToken: async (audience) => issuer.sign({ ...RUNNER_JOB, ...(opts.job || {}), aud: audience }),
  });
  core.hostConnected(hostId, (/** @type {any} */ frame) => {
    const f = opts.tamper?.down ? opts.tamper.down(frame) : frame;
    down.push(f);
    void runner.handle(f);
  });
  return { core, runner, box, appCalls, hubAsks, down, publicKey: createPublicKey(app.privateKey), restore: issuer.restore };
}

test('a runner gets a token for the one repository it asked for, and the coordinator carries only ciphertext', async (t) => {
  const f = await fleet();
  t.after(f.restore);

  const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(got.ok, true, got.ok ? '' : got.message);
  assert.equal(got.ok && got.env.GH_TOKEN, 'ghs_minted_secret');

  // THE PERSON'S HALF was asked of the hub as that person, and the line names
  // the repository and nothing else.
  assert.deepEqual(f.hubAsks.map((a) => a.line), ['/githubaccess acme/app']);
  assert.equal(f.hubAsks[0].meta.actor, `fleet:${OWNER}`);

  // THE APP'S HALF: one repository by name, write because the person can push,
  // under a JWT the App's own key signed with the client id as issuer.
  const mint = f.appCalls.find((c) => c.path.endsWith('/access_tokens'));
  assert.deepEqual(mint?.body, { repositories: ['App'], permissions: { contents: 'write', pull_requests: 'write' } });
  const { payload } = await jwtVerify(String(mint?.jwt), f.publicKey, { issuer: CLIENT_ID });
  assert.ok(Number(payload.exp) - Number(payload.iat) <= 600, 'GitHub refuses an App JWT longer than ten minutes');

  // What crossed the coordinator is sealed: the token is nowhere in it.
  assert.equal(f.down.length, 1);
  assert.ok(!JSON.stringify(f.down).includes('ghs_minted_secret'));
  const event = f.core.events.find((e) => e.event === 'runner.token');
  assert.match(String(event?.text), /eli@example\.com.s runner gha-eli-runners-99-1 was given a token for Acme\/App by box/);

  // Held for the hour: a second fetch in the same repository mints nothing.
  const again = await f.runner.repoCredential({ provider: 'github', repo: 'Acme/App' });
  assert.equal(again.ok && again.env.GH_TOKEN, 'ghs_minted_secret');
  assert.equal(f.appCalls.filter((c) => c.path.endsWith('/access_tokens')).length, 1);
});

test('the token never exceeds the person, the repository, or the runner that asked', async (t) => {
  /** @type {Array<[string, Parameters<typeof fleet>[0], string, RegExp]>} */
  const cases = [
    [
      'a runner somebody else started',
      { job: { actor: 'mallory', actor_id: 7, repository: 'mallory/runners', repository_owner: 'mallory', repository_owner_id: 7,
        job_workflow_ref: 'mallory/runners/.github/workflows/runner-linux.yml@refs/heads/main' } },
      'acme/app',
      /started by mallory.*connection here is eli/,
    ],
    ['a workflow that is not a runner', { job: { job_workflow_ref: 'eli/runners/.github/workflows/ci.yml@refs/heads/main' } }, 'acme/app', /not one of the runner workflows/],
    ['a job not started by a dispatch', { job: { event_name: 'push' } }, 'acme/app', /not by a dispatch/],
    ['an account this box does not mint into', {}, 'guest/app', /only for acme, and guest is not one/],
    ['a runner workflow in somebody else’s repository', { job: STRANGERS_JOB }, 'acme/app', /outsider\/x, which is neither eli.s own nor one this fleet mints for/],
    ['a repository the person cannot read', { access: { userId: '42', login: 'eli', repo: 'Acme/App', pull: false, push: false } }, 'acme/app', /cannot read Acme\/App/],
    ['a person with no GitHub connection on any box', { access: 'not connected' }, 'acme/app', /box \(GitHub not connected for you\)/],
    ['a fleet with no box holding the key', { minter: false }, 'acme/app', /box \(holds no GitHub App key\)/],
  ];
  for (const [name, opts, repo, expected] of cases) {
    const f = await fleet(opts);
    const got = await f.runner.repoCredential({ provider: 'github', repo });
    f.restore();
    assert.equal(got.ok, false, name);
    assert.match(got.ok ? '' : got.message, expected, name);
    assert.equal(f.appCalls.filter((c) => c.path.endsWith('/access_tokens')).length, 0, `${name}: nothing was minted`);
    assert.ok(f.core.events.some((e) => e.event === 'runner.token-refused'), `${name}: the refusal is on the record`);
  }
});

test('read access mints a read-only token', async (t) => {
  const f = await fleet({ access: { userId: '42', login: 'eli', repo: 'Acme/App', pull: true, push: false } });
  t.after(f.restore);
  const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(got.ok, true);
  assert.deepEqual(f.appCalls.find((c) => c.path.endsWith('/access_tokens'))?.body.permissions, { contents: 'read' });
});

test('a coordinator that re-aims the request or reads the answer gets nothing it can use', async (t) => {
  // Each is something a compromised coordinator could try on the frame it
  // relays. GitHub signed the binding of repository and key, so changing either
  // on the way up is refused by the box; changing the answer on the way down
  // does not open.
  const theirs = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const theirKey = Buffer.from(await crypto.subtle.exportKey('raw', theirs.publicKey)).toString('base64url');
  /** @type {Array<[string, Parameters<typeof fleet>[0], RegExp]>} */
  const cases = [
    ['another repository', { tamper: { up: (fr) => ({ ...fr, repo: 'acme/secrets' }) } }, /did not verify/],
    ['its own key to seal to', { tamper: { up: (fr) => ({ ...fr, key: theirKey }) } }, /did not verify/],
    [
      'a changed answer',
      { tamper: { down: (fr) => (fr.sealed ? { ...fr, sealed: { ...fr.sealed, ct: `${fr.sealed.ct[0] === 'A' ? 'B' : 'A'}${fr.sealed.ct.slice(1)}` } } : fr) } },
      /did not open/,
    ],
  ];
  for (const [name, opts, expected] of cases) {
    const f = await fleet(opts);
    const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
    f.restore();
    assert.equal(got.ok, false, name);
    assert.match(got.ok ? '' : got.message, expected, name);
  }
});

test('nobody can call mint, and a permanent box cannot ask for one', async (t) => {
  const f = await fleet();
  t.after(f.restore);
  const called = await f.core.dispatch({
    verb: 'mint',
    params: { repo: 'acme/app', job: 'a.b.c', key: 'A'.repeat(87) },
    actor: OWNER,
    requester: { email: OWNER, admin: false },
  });
  assert.equal(called.error?.code, 'coordinator_only');

  /** @type {any[]} */
  const toBox = [];
  f.core.registry.connect('box', (/** @type {any} */ frame) => toBox.push(frame));
  await f.core.onHostMessage('box', { kind: 'mint', id: 'mint-00000001', repo: 'acme/app', job: 'a.b.c', key: 'A'.repeat(87) });
  assert.equal(toBox[0]?.kind, 'minted');
  assert.equal(toBox[0]?.error?.code, 'not_a_runner');
});

test('a box half-configured as a minter says which half, and an empty owner list mints for nobody', () => {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const read = () => pem;
  assert.deepEqual(loadMinter({}, read), { minter: null, problem: null });
  assert.match(String(loadMinter({ keyFile: '/k', clientId: 'Iv' }, read).problem), /MINT_OWNERS is empty/);
  assert.match(String(loadMinter({ keyFile: '/k', owners: ['acme'] }, read).problem), /CLIENT_ID is not set/);
  const ok = loadMinter({ credentialsDirectory: '/run/creds', clientId: 'Iv', owners: ['acme', 'Other'] }, read);
  assert.deepEqual(ok.minter?.owners, ['acme', 'Other']);
});

test('with the minting Worker, a runner is minted for with no permanent box at all', async (t) => {
  // A runner the fleet dispatched with a ticket, whose job its owner started:
  // the one the Worker, which mints for whoever started the job, is asked for.
  const f = await fleet({ worker: {}, box: false });
  t.after(f.restore);

  const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(got.ok, true, got.ok ? '' : got.message);
  assert.equal(got.ok && got.env.GH_TOKEN, 'ghs_minted_secret');

  // THE ACCOUNT'S HALF, asked of GitHub: a probe token that can read metadata
  // and nothing else, spent on what the account that started the job may do.
  const mints = f.appCalls.filter((c) => c.path.endsWith('/access_tokens')).map((c) => c.body);
  assert.deepEqual(mints, [
    { repositories: ['app'], permissions: { metadata: 'read' } },
    { repositories: ['app'], permissions: { contents: 'write', pull_requests: 'write' } },
  ]);
  assert.ok(f.appCalls.some((c) => c.path.toLowerCase() === '/repos/acme/app/collaborators/eli/permission'));
  // Signed with the key GitHub handed out, as GitHub hands it out: PKCS#1.
  const install = f.appCalls.find((c) => c.path.endsWith('/installation'));
  await jwtVerify(String(install?.jwt), f.publicKey, { issuer: CLIENT_ID });

  assert.ok(!JSON.stringify(f.down).includes('ghs_minted_secret'), 'the coordinator relayed only ciphertext');
  assert.match(String(f.core.events.find((e) => e.event === 'runner.token')?.text), /by the minting Worker/);
});

test('the minting Worker mints no wider than GitHub says the account can reach', async (t) => {
  /** @type {Array<[string, Parameters<typeof fleet>[0], RegExp|null, Record<string, string>|null]>} */
  const cases = [
    ['an account that can read', { worker: {}, box: false, role: 'read' }, null, { contents: 'read' }],
    ['an account with no access', { worker: {}, box: false, role: 'none' }, /eli cannot read acme\/app/, null],
    ['GitHub answering for somebody else', { worker: {}, box: false, permissionUserId: 7 }, /different account/, null],
    ['an account it does not mint into', { worker: { FLEETWRIGHT_GITHUB_MINT_OWNERS: 'other' }, box: false }, /only for other, and acme is not one/, null],
    ['a job not started by a dispatch', { worker: {}, box: false, job: { event_name: 'push' } }, /not by a dispatch/, null],
    // The person dispatched it, so GitHub names them, but the code that asked
    // and would hold the token is whoever wrote that repository's workflow.
    ['a runner workflow in somebody else’s repository', { worker: {}, box: false, job: STRANGERS_JOB }, /outsider\/x, which is neither eli.s own nor one this fleet mints for/, null],
    ['a runner in a repository of an account it mints into', { worker: {}, box: false, job: FLEET_JOB }, null, { contents: 'write', pull_requests: 'write' }],
  ];
  for (const [name, opts, refused, perms] of cases) {
    const f = await fleet(opts);
    const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
    f.restore();
    const final = f.appCalls.filter((c) => c.path.endsWith('/access_tokens') && !c.body.permissions.metadata);
    if (refused) {
      assert.equal(got.ok, false, name);
      assert.match(got.ok ? '' : got.message, refused, name);
      assert.equal(final.length, 0, `${name}: nothing usable was minted`);
    } else {
      assert.equal(got.ok, true, name);
      assert.deepEqual(final.map((c) => c.body.permissions), [perms], name);
    }
  }
});

test('a runner is minted its owner’s reach and never that of whoever started its job', async () => {
  // ELI'S REUSABLE RUNNER TOKEN AS THE FLEET RUNNER REPOSITORY'S SECRET, and
  // mallory, who can push to acme/app where eli cannot, pressing Run workflow
  // there: the runner is eli's, and the minting Worker mints for the job's
  // actor, so it was minted mallory's push for eli's sessions (audit run 6).
  const mallorys = { ...FLEET_JOB, actor: 'mallory', actor_id: 7 };
  const people = { mallory: { role: 'write', id: 7 } };
  /** @type {Array<[string, Parameters<typeof fleet>[0], RegExp|null]>} */
  const cases = [
    [
      'eli’s runner token, mallory starting the job',
      { worker: {}, box: false, claim: 'runner-token', job: mallorys, people },
      /minting Worker was not asked, because this runner was admitted with a reusable runner token/,
    ],
    // A box can check who started it, with the owner's own connection.
    [
      'the same, with a box holding eli’s connection',
      { worker: {}, claim: 'runner-token', job: mallorys, people },
      /started by mallory.*connection here is eli/,
    ],
    // A session on mallory's runner can ask her job for a token, and carry it
    // to the socket of a runner the fleet dispatched for eli.
    [
      'a ticket runner eli started, asking with mallory’s job token',
      { worker: {}, box: false, enrolAs: { ...FLEET_JOB }, job: mallorys, people },
      /names a different GitHub account from the one that started this runner/,
    ],
    // Eli pressing Run workflow with his own token: a box checks it is him.
    ['eli’s runner token, eli starting the job', { worker: {}, claim: 'runner-token', job: FLEET_JOB }, null],
  ];
  for (const [name, opts, expected] of cases) {
    const f = await fleet(opts);
    const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
    f.restore();
    assert.ok(!f.appCalls.some((c) => c.path.includes('/collaborators/')), `${name}: the minting Worker was not asked about anybody`);
    if (!expected) {
      assert.equal(got.ok, true, `${name}: ${got.ok ? '' : got.message}`);
      assert.match(String(f.core.events.find((e) => e.event === 'runner.token')?.text), /by box$/, name);
      continue;
    }
    assert.equal(got.ok, false, name);
    assert.match(got.ok ? '' : got.message, expected, name);
    assert.equal(f.appCalls.filter((c) => c.path.endsWith('/access_tokens')).length, 0, `${name}: nothing was minted`);
  }
});

test('a coordinator holding several fleets names its own to the minting Worker, and a runner older than 27 is minted for in the legacy fleet alone', async (t) => {
  // TODAY'S RUNNERS bind no fleet (protocol 26), and every one of them is in
  // the legacy fleet, which keeps being minted for by the list it had.
  const bbb = await fleet({ worker: {}, box: false, tenant: { id: 'k3v9q0x2m8a1z7c4n6p5', slug: 'bbb', origin: 'https://fleet.thetech.network' } });
  t.after(bbb.restore);
  const minted = await bbb.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(minted.ok, true, minted.ok ? '' : minted.message);
  assert.equal(minted.ok && minted.env.GH_TOKEN, 'ghs_minted_secret');

  // THE SAME RUNNER IN ANOTHER FLEET is refused by the minter, for nothing
  // in its token says which fleet it is, and the legacy fleet's list is not
  // read for it.
  const yumi = await fleet({ worker: {}, box: false, tenant: { id: 'r8t2w4y6u1i3o5e7d9f0', slug: 'yumi', origin: 'https://yumi.fltwrt.com' } });
  t.after(yumi.restore);
  const refused = await yumi.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(refused.ok, false);
  assert.match(String(!refused.ok && refused.message), /bound to no fleet/);
  assert.ok(!yumi.appCalls.some((c) => c.path.endsWith('/access_tokens')), 'GitHub was asked for a token for yumi\'s runner');
});

test('a runner at 27 is told its fleet by a coordinator holding several, binds it, and a minting box of another fleet will not mint for it', async (t) => {
  // A COORDINATOR THAT NAMES ANOTHER FLEET to a runner cannot have it read
  // that fleet's list: the runner binds the fleet it was told first, and a
  // minting box checks the job against the fleet it is pinned to.
  const tenant = { id: 'k3v9q0x2m8a1z7c4n6p5', slug: 'bbb', origin: 'https://fleet.thetech.network' };
  /** The audience each mint's job token was made for. @type {unknown[]} */
  const asked = [];
  const tamper = { up: (/** @type {any} */ frame) => { if (frame.kind === 'mint') asked.push({ aud: decodeJwt(frame.job).aud, key: frame.key }); return frame; } };
  /** @param {string} pinned  the fleet the minting box is in */
  const tokenFor = async (pinned) => {
    const f = await fleet({ tenant, tamper });
    t.after(f.restore);
    // The box's first report says it speaks 27, and the coordinator tells it its fleet (core.js, #tellFleet).
    await f.core.onHostMessage(f.runner.hostId, { v: PROTOCOL_VERSION, kind: 'health', hostId: f.runner.hostId, health: await f.runner.health() });
    assert.equal((await f.runner.health()).fleet?.id, tenant.id, 'the runner did not keep the fleet it was told');
    await f.box.handle({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet: pinned } });
    return { f, got: await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' }) };
  };

  const same = await tokenFor(tenant.id);
  assert.equal(same.got.ok, true, same.got.ok ? '' : same.got.message);
  const [mint] = /** @type {any[]} */ (asked);
  assert.equal(mint.aud, await bindingFor({ fleet: tenant.id, repo: 'acme/app', key: mint.key }), 'the runner did not bind its fleet');

  const other = await tokenFor('r8t2w4y6u1i3o5e7d9f0');
  assert.equal(other.got.ok, false);
  assert.match(String(!other.got.ok && other.got.message), /job token did not verify/);
  assert.ok(!other.f.appCalls.some((c) => c.path.endsWith('/access_tokens')), 'GitHub was asked for a token across fleets');
});

test('a minting Worker with no key hands the ask to a box that has one', async (t) => {
  const f = await fleet({ worker: { FLEETWRIGHT_GITHUB_APP_KEY: '' } });
  t.after(f.restore);
  const got = await f.runner.repoCredential({ provider: 'github', repo: 'acme/app' });
  assert.equal(got.ok, true, got.ok ? '' : got.message);
  assert.deepEqual(f.hubAsks.map((a) => a.line), ['/githubaccess acme/app'], 'the box answered, with the person\'s own connection');
  assert.match(String(f.core.events.find((e) => e.event === 'runner.token')?.text), /by box$/);
});

test('the minting Worker answers one route and nothing else', async () => {
  for (const req of [new Request('https://minter.internal/mint'), new Request('https://minter.internal/', { method: 'POST', body: '{}' })]) {
    const res = await minterWorker.fetch(req, {});
    assert.equal(res.status, 404);
  }
});

test('git on a runner asks the runner broker for the repository it is fetching', async (t) => {
  // The real seam: git's credential protocol, the helper every session uses,
  // and the runner's socket — with the sidecar's answer standing in.
  const dir = mkdtempSync(join(tmpdir(), 'runner-broker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, 'broker.sock');
  /** @type {any[]} */
  const asked = [];
  const server = await serveRunnerBroker({
    path: socket,
    answer: async (ask) => {
      asked.push(ask);
      return { ok: true, provider: 'github', env: { GH_TOKEN: 'ghs_for_app' } };
    },
  });
  t.after(() => server.close());

  const helper = spawn(process.execPath, [new URL('../sandbox/credential.mjs', import.meta.url).pathname, 'get'], {
    env: { ...process.env, FLEETWRIGHT_RUNNER_BROKER: socket },
  });
  let out = '';
  helper.stdout.on('data', (c) => (out += c));
  helper.stdin.end('protocol=https\nhost=github.com\npath=acme/app.git\n\n');
  await new Promise((resolve) => helper.on('close', resolve));

  assert.deepEqual(asked, [{ provider: 'github', repo: 'acme/app' }]);
  assert.equal(out, 'username=x-access-token\npassword=ghs_for_app\n');
});
