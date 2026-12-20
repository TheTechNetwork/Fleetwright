// Sessions that start sessions, at the box (protocol 26, docs/session-trees.md).
//
//   node --test test/session-trees-host.test.js
//
// What the box holds a tree to, at its own boundary: a real sidecar in front
// of a stand-in hub, with real P-256 signatures checked against a key list
// the way the minter's leaves it. The coordinator keeps spawn grants it
// never checked, so these checks are the guarantee, and each one is asked
// here on a box that takes unsigned work: they hold in every signature mode.
//
// And the way a session asks, end to end with nothing faked but the
// coordinator: the session's own hook socket, the hub's queue and route, the
// sidecar's real hub client, and the frame that leaves the box.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { IntentKeys } from '../src/fleet/host/intent-keys.js';
import { SPAWN_COUNT_FILE, SPAWN_COUNT_MAX_IDS } from '../src/fleet/host/spawn-count.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { delegationSigningInput, intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { SPAWN_GRANT_MAX_MS, utcDay } from '../src/fleet/protocol/spawn.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { HookSocketServer, FleetAsks, FLEET_PATH } from '../src/core/hook-socket.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { dispatch } from '../src/adapters/commands.js';
import { buildCommand, SESSION_FLEET_TOOL, SESSION_FLEET_WIRE, CONTAINER_FLEET_TOOL } from '../src/core/claude.js';
import { startStubHub, sessionRecord } from './helpers/stub-hub.js';

const NINA = 'nina@example.test';
const MALLORY = 'mallory@example.test';
const TREE = 'k3J9-xQ2_mZ8vR4tL7wN1pYb';
const OTHER_TREE = 'zz9-otherTree_0000000000';
const ROOT = 'box-a/root-1';

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'trees-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function phone() {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) };
  return { key, privateJwk, kid: await keyId(key) };
}

/**
 * A box that takes unsigned work, its stand-in hub, and a key list naming
 * Nina's and Mallory's phones, checked for real.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ facts?: Record<string, unknown>, sessions?: any[], dir?: string }} [opts]
 */
async function box(t, { facts = { startsSessions: true, spawnEngines: '' }, sessions = [], dir } = {}) {
  const stateDir = dir ?? tempDir(t);
  const stub = await startStubHub({ facts, sessions });
  t.after(() => stub.close());
  const sent = /** @type {any[]} */ ([]);
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send: (/** @type {any} */ m) => { sent.push(m); }, start: async () => true, stop: async () => true }),
    hostId: 'box-b',
    healthIntervalMs: 0,
    watch: false,
    xoStateDir: stateDir,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  t.after(() => sidecar.stop());
  const keys = new IntentKeys({
    origin: 'https://coord.example.workers.dev', dir: null,
    hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }),
  });
  const nina = await phone();
  const mallory = await phone();
  keys.directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key }]], [MALLORY, [{ kid: mallory.kid, key: mallory.key }]]]);
  keys.listAt = Date.now();
  sidecar.intentKeys = keys;
  return { stub, sidecar, keys, nina, mallory, stateDir, sent };
}

/** @param {Record<string, any>} [over] */
const spawnGrant = (over = {}) => ({
  v: 1, id: 'spawn-grant-0001-aaaa', actor: NINA, verbs: ['start', 'peek', 'stop'], hosts: ['*'], match: {},
  spawn: { tree: TREE, depth: 3, perDay: 2, mode: 'safe', engines: '' }, issuedAt: Date.now() - 60_000, expires: Date.now() + 86_400_000, ...over,
});

/** @param {{ privateJwk: any, kid: string }} who @param {any} grant */
async function delegation(who, grant) {
  return { grant, sig: await sign(who.privateJwk, delegationSigningInput(grant)), kid: who.kid };
}

let seq = 0;
/** @param {Record<string, any>} params @param {Record<string, any>} [over] */
const intent = (params, over = {}) => ({
  v: PROTOCOL_VERSION, kind: 'intent', id: `idem-tree-${String(++seq).padStart(5, '0')}`, verb: 'start',
  actor: NINA, issuedAt: Date.now(), params, ...over,
});
/** A child the coordinator made for a session's ask. @param {Record<string, any>} [over] */
const child = (over = {}) => ({ task: 'tidy the tests', mode: 'safe', tree: TREE, treeDepth: 1, treeParent: ROOT, ...over });

// --- what a tree is held to --------------------------------------------------

test('a box that takes unsigned work starts no tree on the coordinator’s word, nor a child under any grant but its tree’s', async (t) => {
  const { sidecar, stub, nina } = await box(t);
  const h1 = 'A session that may start sessions is started on box-b only when nina@example.test signed for it, or under the grant they signed for its sessions, and this was neither. Nothing was started.';
  // A root naming a tree, unsigned and carrying nothing.
  const bare = await sidecar.handle(intent({ task: 'x', tree: TREE }));
  assert.deepEqual([bare.ok, bare.error?.code, bare.text], [false, 'signature_required', h1]);
  // A child under a grant that is not its tree's, however much it allows.
  const wide = await delegation(nina, { v: 1, id: 'mcp-grant-0001-aaaa', actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: Date.now() - 1000, expires: Date.now() + 3_600_000 });
  const under = await sidecar.handle(intent(child(), { delegation: wide }));
  assert.deepEqual([under.ok, under.text], [false, h1]);
  // A child with no tree at all, only a depth.
  const deep = await sidecar.handle(intent({ task: 'x', treeDepth: 1 }, { delegation: await delegation(nina, spawnGrant()) }));
  assert.deepEqual([deep.ok, deep.text], [false, h1]);
  assert.deepEqual(stub.commands, [], 'nothing reached the hub');
});

test('a depth or parent added to a start Nina signed herself is not hers: a child goes only under its tree’s grant', async (t) => {
  // `treeDepth` and `treeParent` are the fleet's to write, so they are in no
  // signature: a coordinator could add them to a root Nina signed, and the
  // signature would still hold. The box takes a child only under the grant.
  const { sidecar, stub, nina } = await box(t);
  const signedRoot = intent({ task: 'x', tree: TREE }, { kid: nina.kid });
  signedRoot.sig = await sign(nina.privateJwk, intentSigningInput(signedRoot, 'box-b'));
  const forged = { ...signedRoot, id: 'idem-tree-forged-1', params: { ...signedRoot.params, treeDepth: 1, treeParent: ROOT } };
  forged.sig = await sign(nina.privateJwk, intentSigningInput(forged, 'box-b'));
  const r = await sidecar.handle(forged);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'signature_required');
  // The root as she signed it is taken.
  assert.equal((await sidecar.handle(signedRoot)).ok, true);
  assert.equal(stub.commands.length, 1);
  assert.equal(stub.bodies[0].tree, TREE);
  assert.equal(stub.bodies[0].treeDepth, undefined, 'a root has no depth on its record');
});

test('a grant that ran out, was revoked, is for another tree, another member or another mode, or lasts past seven days carries no child', async (t) => {
  const { sidecar, stub, keys, nina } = await box(t);
  const refusedWith = async (/** @type {any} */ grant, /** @type {any} */ params, /** @type {RegExp} */ said) => {
    const r = await sidecar.handle(intent(params, { delegation: await delegation(nina, grant) }));
    assert.equal(r.ok, false, String(said));
    assert.match(r.text, said);
  };
  await refusedWith(spawnGrant({ issuedAt: Date.now() - 2 * 86_400_000, expires: Date.now() - 60_000 }), child(), /does not cover this start here, now: it has run out\. Nothing was done\.$/);
  // Both times from one clock read: the default issuedAt is read later, and a tick between made it exactly seven days.
  const issuedAt = Date.now() - 60_000;
  await refusedWith(spawnGrant({ issuedAt, expires: issuedAt + SPAWN_GRANT_MAX_MS + 1 }), child(), /: a grant to start sessions lasts seven days at most\./);
  await refusedWith(spawnGrant(), child({ tree: OTHER_TREE }), /signed for it, or under the grant they signed for its sessions, and this was neither/);
  await refusedWith(spawnGrant({ spawn: { tree: OTHER_TREE, depth: 3, perDay: 2, mode: 'safe', engines: '' } }), child(), /and this was neither/);
  await refusedWith(spawnGrant(), child({ mode: 'dangerous' }), /: it starts sessions in safe mode only\./);
  await refusedWith(spawnGrant({ spawn: { tree: TREE, depth: 1, perDay: 2, mode: 'safe', engines: '' } }), child({ treeDepth: 2 }), /: it starts sessions at most 1 deep\./);
  await refusedWith(spawnGrant({ members: ['debbie'] }), child({ member: 'jason' }), /does not cover starting a session as jason/);
  keys.revoked = new Map([[NINA, new Set(['spawn-grant-0001-aaaa'])]]);
  await refusedWith(spawnGrant(), child(), /nina@example\.test revoked the delegation this start carries/);
  assert.deepEqual(stub.commands, []);
});

test('a child runs as exactly the member its grant names, or as nobody’s member when it names none', async (t) => {
  // Security review, finding 1a: a child naming no member under a grant for
  // Debbie's tree ran as Nina, on Nina's own sign-ins, which she never signed for.
  const { sidecar, stub, nina } = await box(t);
  const forDebbie = await delegation(nina, spawnGrant({ members: ['debbie'] }));
  const asNina = await sidecar.handle(intent(child(), { delegation: forDebbie }));
  assert.deepEqual([asNina.ok, asNina.error?.code, asNina.text], [false, 'signature_required',
    'box-b takes only requests a person signed, and what nina@example.test delegated does not cover this start here, now: it starts sessions only as debbie. Nothing was done.']);
  // And a member under a grant for her own tree.
  const own = await sidecar.handle(intent(child({ member: 'debbie' }), { delegation: await delegation(nina, spawnGrant()) }));
  assert.equal(own.ok, false);
  assert.deepEqual(stub.commands, []);
});

test('a child runs on the engines its grant signed, narrowed by the box’s admins, and never on engines the coordinator wrote', async (t) => {
  // Security review, finding 1b: a child ran on whatever engines the
  // coordinator wrote, on the person's own sign-ins, though no grant signed
  // them. The grant now signs its line (`spawn.engines`, required, "" for
  // Claude Code alone), and the box runs a child only inside it and inside
  // its own admins' setting.
  const RUNS = ['claude-code', 'codex'];
  /** @type {Array<[string, { signed?: string|null, box: string, sent?: string }, string|RegExp]>} */
  const cases = [
    // [why, { what the grant signs, the box's setting, what the start carries }, what runs or the refusal]
    ['"" and nothing set here: Claude Code alone', { signed: '', box: '' }, 'claude-code'],
    ['"" and the coordinator naming Claude Code', { signed: '', box: '', sent: 'claude-code' }, 'claude-code'],
    ['"" and the coordinator naming Codex', { signed: '', box: '', sent: 'codex' }, /: it starts sessions only on the engines it was signed with\. Nothing was done\.$/],
    ['"" on a box that allows only Codex', { signed: '', box: 'codex' }, /have none in common, so nothing was started\.$/],
    ['Codex signed, on a box that allows it', { signed: 'codex', box: 'claude-code,codex', sent: 'codex' }, 'codex'],
    ['Codex signed, nothing set here', { signed: 'codex', box: '', sent: 'codex' }, 'codex'],
    ['Codex signed, on a box that allows only Claude Code', { signed: 'codex', box: 'claude-code', sent: 'codex' }, /have none in common/],
    ['a model signed, and another set here', { signed: 'codex=model-a', box: 'codex=model-b', sent: 'codex=model-a' }, /have none in common/],
    // Inside what was signed, and still not what this box's admins allow: theirs wins.
    ['both signed, the coordinator naming Codex, on a box that allows only Claude Code', { signed: 'claude-code,codex', box: 'claude-code', sent: 'codex' }, 'claude-code'],
    ['no line signed at all: not a grant', { signed: null, box: '' }, /signed for it, or under the grant they signed for its sessions, and this was neither/],
  ];
  for (const [why, { signed, box: setting, sent }, outcome] of cases) {
    const b = await box(t, { facts: { startsSessions: true, spawnEngines: setting, engines: RUNS } });
    const grant = spawnGrant();
    if (signed === null) delete grant.spawn.engines;
    else grant.spawn = { ...grant.spawn, engines: signed };
    const r = await b.sidecar.handle(intent(child(sent === undefined ? {} : { engines: sent }), { delegation: await delegation(b.nina, grant) }));
    if (typeof outcome === 'string') {
      assert.equal(r.ok, true, `${why}: ${r.text}`);
      assert.equal(b.stub.bodies[0].memberEngines, outcome, why);
    } else {
      assert.equal(r.ok, false, why);
      assert.match(r.text, outcome, why);
      assert.deepEqual(b.stub.commands, [], why);
    }
  }
});

test('two children at once under a grant of one a day: exactly one is taken', async (t) => {
  const { sidecar, nina } = await box(t);
  const grant = await delegation(nina, spawnGrant({ spawn: { tree: TREE, depth: 3, perDay: 1, mode: 'safe', engines: '' } }));
  const rs = await Promise.all([1, 2, 3].map(() => sidecar.handle(intent(child(), { delegation: grant }))));
  assert.equal(rs.filter((r) => r.ok).length, 1);
});

test('a grant raised after it was signed, or signed by somebody else for Nina, is a forgery', async (t) => {
  const { sidecar, stub, nina, mallory } = await box(t);
  const real = await delegation(nina, spawnGrant({ spawn: { tree: TREE, depth: 1, perDay: 2, mode: 'safe', engines: '' } }));
  const raised = { ...real, grant: { ...real.grant, spawn: { ...real.grant.spawn, depth: 3 } } };
  const r = await sidecar.handle(intent(child({ treeDepth: 2 }), { delegation: raised }));
  assert.match(r.text, /was changed after it was signed/);
  const signedByOther = await delegation(mallory, spawnGrant());
  const o = await sidecar.handle(intent(child(), { delegation: { ...signedByOther, kid: nina.kid } }));
  assert.equal(o.ok, false);
  assert.deepEqual(stub.commands, []);
});

test('a box whose sessions run without a container takes no tree and no child, with a grant that holds', async (t) => {
  const h4 = 'box-b runs sessions without a container, so a session that may start sessions, or one started by a session, cannot run here. Nothing was started.';
  for (const facts of [{ startsSessions: false, spawnEngines: '' }, {}]) {
    const { sidecar, stub, nina } = await box(t, { facts });
    const r = await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant()) }));
    assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'needs_container', h4], JSON.stringify(facts));
    assert.deepEqual(stub.commands, []);
  }
});

test('the box’s own count of a grant’s children holds past perDay, across a restart, and is the signer’s own', async (t) => {
  const dir = tempDir(t);
  const first = await box(t, { dir });
  const ninas = await delegation(first.nina, spawnGrant());
  const firstStart = intent(child(), { delegation: ninas });
  assert.equal((await first.sidecar.handle(firstStart)).ok, true, 'child 1');
  // A RETRY of a start already taken is answered as before and not counted again.
  const retried = await first.sidecar.handle({ ...firstStart });
  assert.deepEqual([retried.ok, retried.replayed], [true, true]);
  assert.equal((await first.sidecar.handle(intent(child(), { delegation: ninas }))).ok, true, 'child 2');
  const h3 = 'box-b has started 2 sessions under this grant today, as many as it allows, so nothing was started.';
  const third = await first.sidecar.handle(intent(child(), { delegation: ninas }));
  assert.deepEqual([third.ok, third.error?.code, third.text], [false, 'daily_cap', h3]);
  // Kept where nobody else reads it.
  assert.equal(statSync(path.join(dir, SPAWN_COUNT_FILE)).mode & 0o777, 0o600);

  // RESTARTED, the count is the day's, not a new one, and the grant filed
  // again under its id is the same grant.
  const restarted = await box(t, { dir });
  const ninasAgain = await delegation(restarted.nina, spawnGrant());
  const after = await restarted.sidecar.handle(intent(child(), { delegation: ninasAgain }));
  assert.deepEqual([after.ok, after.text], [false, h3]);
  // ANOTHER PERSON'S GRANT UNDER THE SAME ID is theirs, and spends nothing of Nina's.
  const malloryTree = await delegation(restarted.mallory, spawnGrant({ actor: MALLORY }));
  assert.equal((await restarted.sidecar.handle(intent(child(), { actor: MALLORY, delegation: malloryTree }))).ok, true);
  assert.equal(restarted.stub.commands.length, 1);
});

test('a day that already counts as many grants as the box keeps takes no new one, says so truthfully, and still counts the ones it holds', async (t) => {
  // The table is bounded so a coordinator cannot grow the file without end;
  // past it, a new grant's child is refused in words that say why, which is
  // not that grant's count spent.
  const dir = tempDir(t);
  /** @type {Record<string, number>} */
  const counts = {};
  for (let i = 0; i < SPAWN_COUNT_MAX_IDS - 1; i++) counts[`someone${i}@example.test\ngrant-${i}`] = 1;
  counts[`${NINA}\nspawn-grant-0001-aaaa`] = 1;
  writeFileSync(path.join(dir, SPAWN_COUNT_FILE), JSON.stringify({ day: utcDay(Date.now()), counts }), { mode: 0o600 });
  const { sidecar, stub, nina } = await box(t, { dir });
  const fresh = await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant({ id: 'spawn-grant-0002-bbbb' })) }));
  assert.deepEqual([fresh.ok, fresh.error?.code, fresh.text], [false, 'count_full', 'box-b is keeping count of as many grants today as it can, so it starts no more under a new one until midnight UTC. Nothing was started.']);
  assert.deepEqual(stub.commands, []);
  // A grant the day already counts goes on to its own limit.
  assert.equal((await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant()) }))).ok, true);
});

test('a count file that cannot be read refuses every child rather than starting the day again', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, SPAWN_COUNT_FILE), '{ not json');
  const { sidecar, stub, nina } = await box(t, { dir });
  const r = await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant()) }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'cannot_tell');
  assert.deepEqual(stub.commands, []);
});

test('a child carries its place in the tree to the record, and the box’s own setting decides what it runs', async (t) => {
  const { sidecar, stub, nina } = await box(t, { facts: { startsSessions: true, spawnEngines: 'claude-code=house-model' } });
  // The grant signs Claude Code alone; the box's admins name its model.
  const r = await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant()) }));
  assert.equal(r.ok, true, r.text);
  const sent = stub.bodies[0];
  assert.deepEqual([sent.tree, sent.treeDepth, sent.treeParent], [TREE, 1, ROOT]);
  assert.equal(sent.memberEngines, 'claude-code=house-model');
});

test('a box that cannot read what its admins set starts no child, and its health says cannot tell', async (t) => {
  const { sidecar, stub, nina } = await box(t, { facts: { startsSessions: true, spawnEngines: null } });
  const r = await sidecar.handle(intent(child(), { delegation: await delegation(nina, spawnGrant()) }));
  assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'cannot_tell', 'box-b cannot read what its admins set for sessions started by sessions, so it starts none until it can. Nothing was started.']);
  assert.deepEqual(stub.commands, []);
  assert.equal((await sidecar.health()).spawnEngines, null);
});

test('reading or stopping under a tree’s grant reaches only a session of that tree, by the box’s own record', async (t) => {
  const sessions = [
    sessionRecord('kid-1', { status: 'running', createdBy: `fleet:${NINA}`, tree: TREE, treeDepth: 1, treeParent: ROOT }),
    sessionRecord('elsewhere', { status: 'running', createdBy: `fleet:${NINA}`, tree: OTHER_TREE, treeDepth: 1, treeParent: 'box-a/other' }),
    sessionRecord('plain', { status: 'running', createdBy: `fleet:${NINA}` }),
    // The person's own session heading the tree (security review, finding 3).
    sessionRecord('root-1', { status: 'running', createdBy: `fleet:${NINA}`, tree: TREE }),
  ];
  const { sidecar, stub, nina } = await box(t, { sessions });
  const grant = await delegation(nina, spawnGrant());
  for (const name of ['elsewhere', 'plain', 'root-1']) {
    const r = await sidecar.handle(intent({ name }, { verb: 'stop', delegation: grant }));
    assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'not_in_tree', `${name} on box-b is not among the sessions this grant covers, so it was not stopped.`]);
  }
  const peek = await sidecar.handle(intent({ name: 'elsewhere' }, { verb: 'peek', delegation: grant }));
  assert.match(peek.text, /so it was not read\.$/);
  assert.deepEqual(stub.commands, []);
  assert.equal((await sidecar.handle(intent({ name: 'kid-1' }, { verb: 'stop', delegation: grant }))).ok, true);
  assert.deepEqual(stub.commands, ['/stop kid-1']);
});

test('health always says whether sessions here may start sessions and what the admins set, and where each session is in its tree', async (t) => {
  const { sidecar } = await box(t, {
    sessions: [sessionRecord('kid-1', { tree: TREE, treeDepth: 1, treeParent: ROOT }), sessionRecord('plain')],
  });
  const h = await sidecar.health();
  assert.equal(h.startsSessions, true);
  assert.equal(h.spawnEngines, '', 'not set here is said, never left out');
  const byName = Object.fromEntries(h.sessions.map((/** @type {any} */ s) => [s.name, [s.tree, s.treeDepth, s.treeParent]]));
  assert.deepEqual(byName, { 'kid-1': [TREE, 1, ROOT], plain: [null, null, null] });
  // A hub from before says neither: no session here may start sessions.
  const old = await box(t, { facts: {} });
  const o = await old.sidecar.health();
  assert.equal(o.startsSessions, false);
  assert.equal(o.spawnEngines, null);
});

// --- what children run on here, set by this box's admins ---------------------

test('/boxengines --spawn-engines= sets, reads back after a restart, and clears what children run on here', async (t) => {
  const stateDir = tempDir(t);
  const cfg = /** @type {any} */ ({ stateDir, sandbox: true, sandboxHookSocket: true, sandboxImage: 'ghcr.io/example/fleetwright-session:engines', sandboxImagePinned: false, engines: [], apiProviders: [] });
  const run = (/** @type {string} */ line) => dispatch(/** @type {any} */ ({ cfg, sessions: {}, login: {}, actor: 'web' }), line);
  const set = await run('/boxengines --spawn-engines=claude-code=house-model,codex');
  assert.equal(set.ok, true, set.text);
  assert.equal(/** @type {any} */ (set).spawnEngines, 'claude-code=house-model,codex');
  assert.equal(statSync(path.join(stateDir, 'spawn-engines')).mode & 0o777, 0o644);
  // Read again by a fresh command, as after the hub restarts.
  assert.equal(/** @type {any} */ (await run('/boxengines')).spawnEngines, 'claude-code=house-model,codex');
  const bad = await run('/boxengines --spawn-engines=nonsense');
  assert.equal(bad.ok, false);
  assert.match(bad.text, /Nothing was changed\.$/);
  assert.equal(/** @type {any} */ (bad).spawnEngines, 'claude-code=house-model,codex', 'a bad line changed nothing');
  const cleared = await run('/boxengines --spawn-engines=');
  assert.equal(/** @type {any} */ (cleared).spawnEngines, '');
  // Unreadable is null, never "not set".
  rmSync(path.join(stateDir, 'spawn-engines'));
  writeFileSync(path.join(stateDir, 'spawn-engines'), 'not engines at all\n');
  assert.equal(/** @type {any} */ (await run('/boxengines')).spawnEngines, null);
});

// --- the tool, and the way it asks -------------------------------------------

test('a session in a tree is launched with its tool mounted read-only and named, and a session in none without', () => {
  const cfg = /** @type {any} */ ({ sandbox: true, sandboxHookSocket: true, sandboxHookSocketDir: '/var/lib/fleetwright/hook-sockets', podmanBin: 'podman', sandboxExtraArgs: [], sandboxUserns: 'nomap', sandboxEgress: 'open', sandboxImage: 'img', remoteControl: true, skipPermissions: false });
  const mount = `'-v' '${SESSION_FLEET_TOOL}:${CONTAINER_FLEET_TOOL}:ro'`;
  const inTree = buildCommand(cfg, { name: 'kid-1', tree: TREE, prompt: 'tidy the tests' });
  assert.ok(inTree.includes(mount), inTree);
  // And the plumbing it imports, beside it in the same directory and as
  // read-only: without it the tool does not start (sandbox/mcp-wire.mjs).
  assert.ok(inTree.includes(`'-v' '${SESSION_FLEET_WIRE}:/run/fleetwright/mcp-wire.mjs:ro'`), inTree);
  assert.equal(path.dirname(CONTAINER_FLEET_TOOL), '/run/fleetwright');
  assert.match(inTree, /'--mcp-config=\{"mcpServers":\{"fleet":\{"type":"stdio","command":"node","args":\["\/run\/fleetwright\/session-fleet-mcp\.mjs"\]\}\}\}'/);
  // ITS TASK IS STILL ITS FIRST MESSAGE: one argument, last, not taken as a second config.
  assert.ok(inTree.endsWith(`'tidy the tests'`));
  for (const [why, opts] of /** @type {Array<[string, any]>} */ ([
    ['no tree', { name: 'plain' }],
    ['no hook socket', { name: 'kid-1', tree: TREE, hookSocket: false }],
    ['an engine behind the runner', { name: 'kid-1', tree: TREE, engine: { engine: 'codex' } }],
  ])) {
    const line = buildCommand(cfg, opts);
    assert.ok(!line.includes('session-fleet-mcp') && !line.includes('--mcp-config'), why);
  }
});

/** POST on a session's socket, as the tool does. @param {string} socketPath @param {unknown} body */
function askOn(socketPath, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = httpRequest({ socketPath, method: 'POST', path: FLEET_PATH, headers: { 'content-type': 'application/json', host: 'hub', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * The real chain on one box: a session's hook socket, the hub's queue and its
 * route, the sidecar's hub client, and the coordinator a recording stand-in.
 *
 * @param {import('node:test').TestContext} t @param {{ connected?: boolean }} [opts]
 */
async function chain(t, { connected = true } = {}) {
  const stateDir = tempDir(t);
  const records = /** @type {Record<string, any>} */ ({
    'kid-1': { name: 'kid-1', tree: TREE, treeDepth: 2 },
  });
  const fleetAsks = new FleetAsks({ record: (n) => records[n] ?? null });
  const hooks = new HookSocketServer({ dir: path.join(stateDir, 'hs'), onSessionStart: () => ({ ok: true }), fleetAsks });
  t.after(() => hooks.closeAll());
  const cfg = /** @type {any} */ ({ stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: 'box-b', workdir: path.join(stateDir, 'work'), maxSessions: 5, loginEnabled: true,
    sandbox: true, sandboxHookSocket: true, sandboxUserns: 'nomap', sandboxCredentialsFile: '', sandboxImage: 'ghcr.io/example/fleetwright-session:latest', sandboxImagePinned: false, releaseChannel: '', rulesFile: path.join(stateDir, 'CLAUDE.md') });
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [], fleetAsks });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const token = ensureApiToken(cfg);
  const sidecarToken = 'sidecar-token-of-its-own-0123456789';
  const adapter = new HttpAdapter(cfg, { sessions, login, token, sidecarToken });
  await adapter.start();
  t.after(() => new Promise((r) => { adapter.server?.closeAllConnections(); adapter.server?.close(() => r(null)); }));
  const port = /** @type {any} */ (adapter.server).address().port;
  /** @type {any[]} */
  const frames = [];
  /** @type {(msg: unknown) => Promise<unknown>} */
  let deliver = async () => undefined;
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: `http://127.0.0.1:${port}`, token: sidecarToken, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage: (/** @type {any} */ h) => { deliver = h; }, send: (/** @type {any} */ m) => { if (!connected) return false; frames.push(m); return true; }, start: async () => true, stop: async () => true }),
    hostId: 'box-b', healthIntervalMs: 0, watch: false, xoStateDir: stateDir, askPollMs: 200,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await sidecar.start();
  t.after(() => sidecar.stop());
  // Health is what tells it this hub's sessions may start sessions.
  assert.equal((await sidecar.health()).startsSessions, true);
  return { hooks, frames, fleetAsks, port, token, sidecarToken, deliver: (/** @type {unknown} */ m) => deliver(m), socket: async (/** @type {string} */ n) => hooks.open(n) };
}

/** @param {() => boolean} ready */
async function until(ready) {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ready(), 'timed out');
}

test('a session’s ask leaves the box in its own name, tree and depth, whatever it says, and the fleet’s answer comes back to it', async (t) => {
  const c = await chain(t);
  const sock = await c.socket('kid-1');
  // A session that claims another tree, a shallower depth and another name.
  const asked = askOn(sock, { op: 'start', params: { task: 'write the docs' }, tree: OTHER_TREE, depth: 0, session: 'root-1', name: 'root-1' });
  await until(() => c.frames.length === 1);
  const frame = c.frames[0];
  assert.deepEqual(
    { kind: frame.kind, hostId: frame.hostId, session: frame.session, tree: frame.tree, depth: frame.depth, op: frame.op, params: frame.params },
    { kind: 'sessionask', hostId: 'box-b', session: 'kid-1', tree: TREE, depth: 2, op: 'start', params: { task: 'write the docs' } },
  );
  await c.deliver({ v: PROTOCOL_VERSION, kind: 'sessionanswer', id: frame.id, ok: true, text: 'Started kid-2 on box-c.', started: { name: 'kid-2', hostId: 'box-c' }, extra: 'dropped' });
  assert.deepEqual(await asked, { ok: true, text: 'Started kid-2 on box-c.', started: { name: 'kid-2', hostId: 'box-c' } });

});

test('a session has at most four asks out, and a box that is not connected says nothing was sent', async (t) => {
  const c = await chain(t);
  const sock = await c.socket('kid-1');
  const out = [1, 2, 3, 4].map(() => askOn(sock, { op: 'list', params: {} }));
  await until(() => c.frames.length === 4);
  const fifth = /** @type {any} */ (await askOn(sock, { op: 'list', params: {} }));
  assert.deepEqual([fifth.ok, fifth.text], [false, 'This session already has 4 requests out to the fleet. Wait for one to answer.']);
  for (const f of c.frames) await c.deliver({ v: PROTOCOL_VERSION, kind: 'sessionanswer', id: f.id, ok: true, text: 'none yet', sessions: [] });
  await Promise.all(out);

  const off = await chain(t, { connected: false });
  const r = /** @type {any} */ (await askOn(await off.socket('kid-1'), { op: 'list', params: {} }));
  assert.deepEqual([r.ok, r.text], [false, 'This machine is not connected to the fleet right now, so nothing was sent.']);
});

test('one session asks the fleet at most six times a minute, so it cannot spend the whole box’s allowance', async (t) => {
  // Security review, finding 2: the coordinator takes 30 a minute from a box,
  // and one session could take all of them.
  const fleetAsks = new FleetAsks({ record: () => ({ tree: TREE, treeDepth: 1 }) });
  const pump = (async () => {
    for (let answered = 0; answered < 6;) for (const a of await fleetAsks.collect(50)) { fleetAsks.answer(a.id, { ok: true, text: 'none' }); answered++; }
  })();
  for (let i = 0; i < 6; i++) assert.equal((await fleetAsks.ask('kid-1', { op: 'list', params: {} })).ok, true, `ask ${i + 1}`);
  await pump;
  const seventh = await fleetAsks.ask('kid-1', { op: 'list', params: {} });
  assert.deepEqual([seventh.ok, seventh.error?.code, seventh.text], [false, 'busy', 'This session has asked the fleet 6 times this minute, as often as it may. Ask again in a minute.']);
  assert.deepEqual(await fleetAsks.collect(0), []);
});

test('a session’s asks are collected with the sidecar’s own token alone, and never by a browser', async (t) => {
  // Security review, finding 4: a page on another port of this box carried
  // the operator's cookie and drained a session's ask.
  const c = await chain(t);
  c.fleetAsks.ask('kid-1', { op: 'start', params: { task: 'deploy' } });
  const get = (/** @type {Record<string, string>} */ headers) => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: c.port, method: 'GET', path: '/api/session-asks?wait=0', headers }, (r) => {
      let b = '';
      r.on('data', (x) => { b += x; });
      r.on('end', () => resolve({ status: r.statusCode, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
  for (const headers of [
    { cookie: `fleetwright_token=${encodeURIComponent(c.token)}`, 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:3000' },
    { authorization: `Bearer ${c.token}` },
    { authorization: `Bearer ${c.sidecarToken}`, 'sec-fetch-site': 'same-site' },
    { authorization: `Bearer ${c.sidecarToken}`, origin: 'http://127.0.0.1:3000' },
  ]) {
    const r = /** @type {any} */ (await get(headers));
    assert.equal(r.status, 403, JSON.stringify(Object.keys(headers)));
    assert.doesNotMatch(r.body, /deploy/);
  }
});

test('a session is put in a tree through the sidecar alone, never by the operator’s token', async (t) => {
  // Security review, finding 5: the operator's token, which a browser on this
  // box can carry, made a session that may ask the fleet for more.
  const c = await chain(t);
  const r = await fetch(`http://127.0.0.1:${c.port}/api/command`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
    body: JSON.stringify({ command: '/new kid-9', tree: TREE }),
  });
  assert.equal(r.status, 403);
  assert.match((await r.json()).text, /set by the fleet, through this box’s sidecar/);
});

test('the tool a session runs asks on its socket and answers with the box’s words', async (t) => {
  // Shipped code that only runs inside a container: run it here, against a
  // stand-in for the session's socket.
  const dir = tempDir(t);
  const fleetAsks = new FleetAsks({ record: () => ({ tree: TREE, treeDepth: 0 }) });
  const hooks = new HookSocketServer({ dir, onSessionStart: () => ({ ok: true }), fleetAsks });
  t.after(() => hooks.closeAll());
  const sock = await hooks.open('root-1');
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'sandbox', 'session-fleet-mcp.mjs');
  assert.ok(existsSync(script));
  const tool = spawn(process.execPath, [script], { env: { ...process.env, AGENT_SESSION_HOOK_SOCKET: sock }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => tool.kill());
  /** @type {Map<number, (m: any) => void>} */
  const waiting = new Map();
  let buf = '';
  tool.stdout.on('data', (c) => {
    buf += c;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (/** @type {string} */ method, /** @type {any} */ params) => new Promise((resolve) => {
    const id = ++n;
    waiting.set(id, resolve);
    tool.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const init = /** @type {any} */ (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
  assert.ok(init.result.capabilities.tools);
  const listed = /** @type {any} */ (await rpc('tools/list', {}));
  assert.deepEqual(listed.result.tools.map((/** @type {any} */ x) => x.name), ['fleet_session_start', 'fleet_session_list', 'fleet_session_read', 'fleet_session_stop', 'fleet_session_wait']);
  const called = rpc('tools/call', { name: 'fleet_session_start', arguments: { title: 'docs', task: 'write the docs' } });
  const [ask] = await fleetAsks.collect(5_000);
  assert.deepEqual({ op: ask.op, params: ask.params, session: ask.session, tree: ask.tree }, { op: 'start', params: { task: 'write the docs', title: 'docs' }, session: 'root-1', tree: TREE });
  fleetAsks.answer(ask.id, { ok: true, text: 'Started kid-2 on box-c.' });
  const r = /** @type {any} */ (await called);
  assert.deepEqual(r.result, { content: [{ type: 'text', text: 'Started kid-2 on box-c.' }], isError: false });
});
