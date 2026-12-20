// Checkpoint commits on a machine, around the pass itself: how a start's
// setting gets from the fleet's intent to the session's record, when a pass
// is taken, what the machine reports of itself, and when it tells the fleet
// that one stopped being pushed.
//
//   node --test test/checkpoint-host.test.js
//
// What a pass DOES is test/checkpoint.test.js's, with real git. This file is
// the wiring, at each of its own boundaries: the sidecar's command line into
// the hub's command, a stop through `dispatch` against a real remote, the
// sidecar's health frame from a hub's state, the watcher's events from a
// session's record.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { gitHttp, git } from './helpers/git-http.js';
import { startStubHub } from './helpers/stub-hub.js';
import { dispatch } from '../src/adapters/commands.js';
import { checkpointRunning, checkpointsFact, forgetCheckpoints } from '../src/core/checkpoint.js';
import { Registry } from '../src/core/registry.js';
import { applyVault } from '../src/core/vault-store.js';
import { Sidecar, toCommandLine, commandMeta } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { SessionWatcher } from '../src/fleet/host/watcher.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { CHECKPOINT_PROTOCOL } from '../src/fleet/protocol/checkpoint.js';

const TOKEN = 'ghu_eli_host_checkpoint_0b1d';
const quiet = /** @type {any} */ ({ debug() {}, info() {}, warn() {}, error() {} });

/** @type {string[]} */
const made = [];
const scratch = (/** @type {string} */ prefix) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(d);
  return d;
};
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// --- from the fleet's intent to the session's record ----------------------------

/**
 * A hub's command context whose `start` writes down what it was asked,
 * and starts nothing.
 */
function hub() {
  /** @type {any[]} */
  const started = [];
  const ctx = /** @type {any} */ ({
    cfg: { loginEnabled: true, hostname: 'deb14', skipPermissions: false, sandbox: false, stateDir: scratch('ckpt-host-') },
    actor: 'fleet:eli@example.com',
    sessions: { start: async (/** @type {any} */ opts) => { started.push(opts); return { ok: true, message: 'Started "job".' }; } },
  });
  return { ctx, started };
}

/** What the sidecar hands the hub for an intent: the line, and the fields beside it. @param {Record<string, unknown>} params */
const fromFleet = (params) => ({ line: toCommandLine({ verb: 'start', params, actor: 'eli@example.com' }), fields: commandMeta('start', params, 'fleet:eli@example.com') });

test('a start’s checkpoint setting reaches the session’s record as it was signed: the branch, the interval, and the public switch off unless it was turned on', async () => {
  const table = /** @type {Array<[Record<string, unknown>, Record<string, unknown>, RegExp]>} */ ([
    [{ checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: 'yes' },
      { checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: true },
      /\nIts git checkout is committed and pushed to cloud-work every 30 minutes, and once more when it is stopped\. A public repository is allowed: anyone can read what is pushed there\./],
    [{ checkpointBranch: 'wip/eli' },
      { checkpointBranch: 'wip/eli', checkpointEvery: 15, checkpointPublic: false },
      /\nIts git checkout is committed and pushed to wip\/eli every 15 minutes, and once more when it is stopped\. A public repository is refused\./],
    [{ checkpointBranch: 'cloud-work', checkpointPublic: 'no' }, { checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: false }, /A public repository is refused\./],
  ]);
  for (const [params, record, says] of table) {
    const { ctx, started } = hub();
    const { line, fields } = fromFleet({ task: 'Fix it.', ...params });
    const r = await dispatch({ ...ctx, ...fields }, line);
    assert.equal(r.ok, true, r.text);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0].onRecord, record, line);
    assert.match(r.text, says);
  }
  // No checkpoint asked for: none on the record, and nothing said of one.
  const plain = hub();
  const none = fromFleet({ task: 'Fix it.' });
  const r = await dispatch({ ...plain.ctx, ...none.fields }, none.line);
  assert.deepEqual(plain.started[0].onRecord, {});
  assert.doesNotMatch(r.text, /checkout is committed/);

  // ON A TASK THAT NAMES ITS REPOSITORY, the checkpoints are pinned to it
  // from the start: the first checkout the session makes does not decide.
  const tasked = hub();
  const on = fromFleet({ task: 'Fix it.', member: 'debbie', taskId: 't12', taskBranch: 'task/t12-fix-it', taskRepo: 'acme/app', checkpointBranch: 'cloud-work' });
  assert.equal((await dispatch({ ...tasked.ctx, ...on.fields }, on.line)).ok, true);
  assert.equal(tasked.started[0].onRecord.checkpointRepo, 'acme/app');
  assert.equal(tasked.started[0].onRecord.taskId, 't12');
});

test('the record keeps the setting from its first write, and a session started without one has none', () => {
  // The first write of a record is built from a list of names, and a name
  // left off it is dropped without a word: a session would run with
  // checkpoints its person asked for and never take one.
  const dir = scratch('ckpt-registry-');
  const registry = new Registry({ stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool') });
  registry.upsert('with', { status: 'running', cwd: dir, checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: true, checkpointRepo: 'acme/app' });
  registry.upsert('default', { status: 'running', cwd: dir, checkpointBranch: 'cloud-work' });
  registry.upsert('without', { status: 'running', cwd: dir, checkpointEvery: 30, checkpointPublic: true });
  const kept = (/** @type {string} */ name) => Object.fromEntries(Object.entries(new Registry({ stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool') }).get(name) ?? {}).filter(([k]) => k.startsWith('checkpoint')));
  assert.deepEqual(kept('with'), { checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: true, checkpointRepo: 'acme/app' });
  assert.deepEqual(kept('default'), { checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: false });
  assert.deepEqual(kept('without'), {}, 'an interval or a public switch with no branch turned checkpoints on');
});

test('a setting that cannot be one is refused before anything is started, whoever wrote the line', async () => {
  // Typed on the machine itself, where no protocol stands in front.
  for (const [line, says] of /** @type {Array<[string, RegExp]>} */ ([
    ['/new --checkpoint-branch=main', /^main is not a branch a checkpoint goes to\./],
    ['/new --checkpoint-branch=gh-pages', /^gh-pages is not a branch a checkpoint goes to\./],
    ['/new --checkpoint-branch=refs/heads/x', /is not a branch name a checkpoint can use/],
    ['/new --checkpoint-every=15m', /^A checkpoint needs a branch to push to\./],
    ['/new --checkpoint-public=yes', /^A checkpoint needs a branch to push to\./],
    ['/new --checkpoint-branch=cloud-work --checkpoint-every=2m', /^Checkpoints are between 5 and 240 minutes apart\./],
    ['/new --checkpoint-branch=cloud-work --checkpoint-every=soon', /minutes or hours, like "15m" or "1h"/],
    ['/new --checkpoint-branch=cloud-work --checkpoint-public=maybe', /`public` is true or false/],
  ])) {
    const { ctx, started } = hub();
    const r = await dispatch(ctx, line);
    assert.equal(r.ok, false, line);
    assert.match(r.text, says, line);
    assert.deepEqual(started, [], `${line} started a session`);
  }
  // Words a person types are read: an hour is sixty minutes.
  const typed = hub();
  assert.equal((await dispatch(typed.ctx, '/new --checkpoint-branch=cloud-work --checkpoint-every=1h')).ok, true);
  assert.equal(typed.started[0].onRecord.checkpointEvery, 60);

  // AND THE SIDECAR BUILDS NO LINE FROM ONE, so a hub is never handed a
  // start with the setting left off: it throws, and the intent fails.
  for (const params of [{ checkpointBranch: 'main' }, { checkpointBranch: '--force' }, { checkpointBranch: 'a b' }, { checkpointEvery: 15 }, { checkpointBranch: 'cloud-work', checkpointEvery: 2 }, { checkpointPublic: 'yes' }]) {
    assert.throws(() => toCommandLine({ verb: 'start', params: { task: 'x', ...params } }), JSON.stringify(params));
  }
});

test('a machine says whether it can push checkpoints, and a Windows runner or one with no git says why not', () => {
  const direct = /** @type {any} */ ({ sandbox: false, podmanBin: 'podman' });
  assert.deepEqual(checkpointsFact(direct, { platform: 'linux', hasGit: () => true }), { checkpoints: true, checkpointsWhy: null });
  // A configuration that cannot be read is cannot tell, not a crash in the middle of the hub's own report.
  assert.deepEqual(checkpointsFact(/** @type {any} */ ({ sandbox: true, get podmanBin() { throw new Error('unreadable'); } }), { platform: 'linux', hasGit: () => true }), { checkpoints: null, checkpointsWhy: null });
  assert.deepEqual(checkpointsFact(direct, { platform: 'darwin', hasGit: () => false }), { checkpoints: false, checkpointsWhy: 'no-git' });
  // A Windows runner is given no repository tokens, whatever else it has.
  assert.deepEqual(checkpointsFact(direct, { platform: 'win32', hasGit: () => true }), { checkpoints: false, checkpointsWhy: 'windows' });
});

// --- when a pass is taken -----------------------------------------------------------------

/** A machine with one running session, its checkout, and a remote. @param {import('node:test').TestContext} t */
async function machine(t) {
  const dir = scratch('ckpt-host-world-');
  const remote = await gitHttp(path.join(dir, 'remote'), { tokens: { [TOKEN]: 'write' } });
  t.after(() => remote.close());
  remote.repo('acme/app');
  const cwd = path.join(dir, 'ws');
  git(['init', '-q', '--initial-branch=main', cwd]);
  writeFileSync(path.join(cwd, 'app.js'), 'one\n');
  git(['-C', cwd, 'add', '-A']);
  git(['-C', cwd, 'commit', '-q', '-m', 'first']);
  git(['-C', cwd, 'push', '-q', remote.dir('acme/app'), 'main']);
  git(['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/acme/app.git']);
  git(['-C', cwd, 'checkout', '-q', '-b', 'feature']);
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir);
  const cfg = /** @type {any} */ ({ stateDir, hostname: 'deb14', sandbox: false, loginEnabled: true, stateFile: path.join(stateDir, 'state.json'), spoolFile: path.join(stateDir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  registry.upsert('job', { status: 'running', cwd, createdBy: 'fleet:eli@example.com', checkpointBranch: 'cloud-work', checkpointEvery: 15 });
  registry.upsert('plain', { status: 'running', cwd, createdBy: 'fleet:eli@example.com' });
  applyVault({ stateDir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: TOKEN, expiresAt: Date.now() + 3_600_000 }] }] });
  /** @type {string[]} */
  const ended = [];
  const end = (/** @type {string} */ how) => (/** @type {any} */ { name }) => {
    // What the remote held at the moment the session was ended: the push has to have landed first.
    ended.push(`${how} ${name} with ${remote.ask('acme/app', ['for-each-ref', '--format=%(refname:short)', 'refs/heads/cloud-work']) || 'no checkpoint'}`);
    return { ok: true, message: `${how} "${name}".` };
  };
  const ctx = /** @type {any} */ ({
    cfg, actor: 'fleet:eli@example.com', fetch: remote.fetchImpl,
    sessions: { registry, stop: end('Stopped'), forget: end('Forgot'), purge: end('Deleted'), view: (/** @type {string} */ n) => registry.get(n) },
  });
  return { dir, remote, cwd, cfg, registry, ctx, ended };
}

test('stopping a session pushes one more checkpoint first, and says how it went beside the stop', async (t) => {
  const w = await machine(t);
  writeFileSync(path.join(w.cwd, 'app.js'), 'the last thing it did\n');
  const r = await dispatch(w.ctx, '/stop job');
  assert.equal(r.ok, true, r.text);
  const tip = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  assert.equal(r.text, `Stopped "job".\nPushed a checkpoint to cloud-work in acme/app (${tip.slice(0, 7)}).`);
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'the last thing it did');
  assert.deepEqual(w.ended, ['Stopped job with cloud-work'], 'the session was stopped before its checkpoint had landed');
  // A session started without one is stopped as before: nothing said, nothing asked of GitHub.
  const asked = w.remote.seen.length;
  assert.equal((await dispatch(w.ctx, '/stop plain')).text, 'Stopped "plain".');
  assert.equal(w.remote.seen.length, asked);
  // A forget and a purge are the same last chance.
  writeFileSync(path.join(w.cwd, 'app.js'), 'changed again\n');
  assert.match((await dispatch(w.ctx, '/forget job')).text, /^Forgot "job"\.\nPushed a checkpoint to cloud-work in acme\/app/);
  writeFileSync(path.join(w.cwd, 'app.js'), 'and again\n');
  assert.match((await dispatch(w.ctx, '/purge job')).text, /^Deleted "job"\.\nPushed a checkpoint to cloud-work in acme\/app/);
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'and again');
  // And a checkpoint that could not be pushed does not stop the stop.
  w.remote.describe('acme/app', { private: false });
  writeFileSync(path.join(w.cwd, 'app.js'), 'not pushed\n');
  const refused = await dispatch(w.ctx, '/stop job');
  assert.equal(refused.ok, true);
  assert.match(refused.text, /^Stopped "job"\.\nacme\/app is public, and this session was not started with “Allow a public repository”/);
});

test('/checkpoint takes one now, /status says where they go and what the last one came to, and neither invents a setting', async (t) => {
  const w = await machine(t);
  const before = await dispatch(w.ctx, '/status job');
  assert.match(before.text, /\ncheckpoints: to cloud-work every 15 minutes\. None taken yet\.$/);
  assert.doesNotMatch((await dispatch(w.ctx, '/status plain')).text, /checkpoints:/);
  writeFileSync(path.join(w.cwd, 'app.js'), 'asked for now\n');
  const now = await dispatch(w.ctx, '/checkpoint job');
  assert.equal(now.ok, true, now.text);
  const tip = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  assert.equal(now.text, `Pushed a checkpoint to cloud-work in acme/app (${tip.slice(0, 7)}).`);
  assert.ok((await dispatch(w.ctx, '/status job')).text.endsWith(`\ncheckpoints: to cloud-work in acme/app every 15 minutes. Pushed a checkpoint to cloud-work in acme/app (${tip.slice(0, 7)}).`));
  // One is not added to a session that was started without it.
  const none = await dispatch(w.ctx, '/checkpoint plain');
  assert.deepEqual([none.ok, none.text], [false, '"plain" has no checkpoint branch: it was started without one, and one is not added later.']);
  assert.equal((await dispatch(w.ctx, '/checkpoint nobody')).ok, false);
});

const haveTmux = spawnSync('tmux', ['-V']).status === 0;

test('the minute’s look takes a checkpoint of each running session whose interval has passed, and of no other', { skip: !haveTmux && 'needs tmux: a session is one that tmux holds' }, async (t) => {
  const dir = scratch('ckpt-tick-');
  const cfg = /** @type {any} */ ({ stateDir: dir, hostname: 'deb14', sandbox: false, stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  const empty = path.join(dir, 'ws');
  mkdirSync(empty);
  const id = `ckpt${process.pid}`;
  const names = { due: `${id}-due`, early: `${id}-early`, tried: `${id}-tried`, plain: `${id}-plain`, gone: `${id}-gone` };
  // Sessions tmux holds, and one it does not.
  for (const n of [names.due, names.early, names.tried, names.plain]) {
    assert.equal(spawnSync('tmux', ['new-session', '-d', '-s', n, 'sleep 120']).status, 0, `tmux could not start ${n}`);
  }
  t.after(() => { for (const n of Object.values(names)) spawnSync('tmux', ['kill-session', '-t', `=${n}`]); });
  const T0 = Date.UTC(2026, 11, 20, 9, 0, 0);
  const min = 60_000;
  const start = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ rec) => {
    registry.upsert(name, { status: 'running', cwd: empty, createdBy: 'fleet:eli@example.com', ...rec });
    registry.upsert(name, { createdAt: T0 });
  };
  start(names.due, { checkpointBranch: 'cloud-work', checkpointEvery: 15 });
  start(names.early, { checkpointBranch: 'cloud-work', checkpointEvery: 30 });
  start(names.tried, { checkpointBranch: 'cloud-work', checkpointEvery: 15 });
  registry.upsert(names.tried, { checkpointAt: T0 + 10 * min });
  start(names.plain, {});
  start(names.gone, { checkpointBranch: 'cloud-work', checkpointEvery: 5 });
  const never = /** @type {any} */ (async () => { throw new Error('GitHub is asked nothing for a workspace with no checkout'); });
  const taken = () => Object.fromEntries(Object.entries(names).map(([k, n]) => [k, registry.get(n)?.checkpointAt ?? null]));

  // Sixteen minutes in: due after 15, not after 30, not 15 after a try at minute 10.
  assert.equal(await checkpointRunning({ cfg, registry, now: () => T0 + 16 * min, fetchImpl: never }), 1);
  assert.deepEqual(taken(), { due: T0 + 16 * min, early: null, tried: T0 + 10 * min, plain: null, gone: null });
  assert.equal(registry.get(names.due)?.checkpointWhy, 'no-checkout', 'a session that has cloned nothing was said to have failed');
  // Minute 26: the one tried at minute 10 is due again; the one taken at 16 is not.
  assert.equal(await checkpointRunning({ cfg, registry, now: () => T0 + 26 * min, fetchImpl: never }), 1);
  assert.deepEqual(taken(), { due: T0 + 16 * min, early: null, tried: T0 + 26 * min, plain: null, gone: null });
  // WHEN THE MACHINE IS GOING (a runner told to stop): every running one with a branch, whatever its interval.
  assert.equal(await checkpointRunning({ cfg, registry, now: () => T0 + 27 * min, fetchImpl: never, all: true, reason: 'shutdown' }), 3);
  assert.deepEqual(taken(), { due: T0 + 27 * min, early: T0 + 27 * min, tried: T0 + 27 * min, plain: null, gone: null });
});

test('a runner told to stop during the minute’s look still takes the last checkpoint of every session, side by side and inside the window', { skip: !haveTmux && 'needs tmux: a session is one that tmux holds' }, async (t) => {
  const dir = scratch('ckpt-shutdown-');
  const cfg = /** @type {any} */ ({ stateDir: dir, hostname: 'deb14', sandbox: false, stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  applyVault({ stateDir: dir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: TOKEN, expiresAt: Date.now() + 3_600_000 }] }] });
  const id = `ckptstop${process.pid}`;
  const names = { due: `${id}-due`, later: `${id}-later`, hung: `${id}-hung` };
  const T0 = Date.UTC(2026, 11, 20, 9, 0, 0);
  for (const [k, n] of Object.entries(names)) {
    // A checkout whose origin is on GitHub, so a pass gets as far as asking it.
    const ws = path.join(dir, n);
    mkdirSync(ws);
    git(['init', '-q', ws]);
    git(['-C', ws, 'remote', 'add', 'origin', `https://github.com/acme/${k}.git`]);
    assert.equal(spawnSync('tmux', ['new-session', '-d', '-s', n, 'sleep 120']).status, 0, `tmux could not start ${n}`);
    t.after(() => spawnSync('tmux', ['kill-session', '-t', `=${n}`]));
    registry.upsert(n, { status: 'running', cwd: ws, createdBy: 'fleet:eli@example.com', checkpointBranch: 'cloud-work', checkpointEvery: k === 'due' ? 5 : 240 });
    registry.upsert(n, { createdAt: T0 });
  }
  // GITHUB, SLOW: each question about acme/due and acme/later is held until
  // both of those have been asked at once, or for 5 seconds. One pass after
  // another is never two at once. acme/hung is answered only by the pass's
  // own timeout, which is longer than the window.
  let inFlight = 0;
  let most = 0;
  /** @type {() => void} */ let open = () => {};
  const both = new Promise((resolve) => { open = () => resolve(undefined); });
  const asked = { due: 0, later: 0, hung: 0 };
  const slow = /** @type {any} */ (async (/** @type {string} */ url, /** @type {any} */ init) => {
    const k = /** @type {'due'|'later'|'hung'} */ (String(url).split('/').pop());
    asked[k]++;
    if (k === 'hung') return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal.reason)));
    inFlight++;
    most = Math.max(most, inFlight);
    if (inFlight >= 2) open();
    await Promise.race([both, new Promise((r) => setTimeout(r, 5000))]);
    inFlight--;
    return new Response('{}', { status: 503 });
  });
  const at = () => T0 + 6 * 60_000;

  // The minute's look is under way, asking GitHub about the one session due.
  const sweep = checkpointRunning({ cfg, registry, now: at, fetchImpl: slow });
  for (let i = 0; i < 200 && asked.due === 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(asked.due, 1, 'the minute’s look never got as far as GitHub');

  // The runner is told to stop: every session, whatever its interval, and
  // the one that never answers does not hold the rest past the window.
  const started = Date.now();
  const tried = await checkpointRunning({ cfg, registry, reason: 'shutdown', all: true, now: at, fetchImpl: slow, budgetMs: 5000 });
  const took = Date.now() - started;
  await sweep;
  assert.equal(tried, 3, 'the last checkpoint was skipped because the minute’s look was under way');
  assert.equal(most, 2, 'the sessions were taken one after another, so only the first fits in the window');
  assert.deepEqual(asked, { due: 2, later: 1, hung: 1 }, 'a session was not tried by the last pass, or the minute’s pass and the last one overlapped');
  assert.ok(took < 5000 + 1500, `the last pass took ${took}ms of a 5000ms window`);
});

test('what this machine kept to build a session’s checkpoints from goes when the session is deleted', async (t) => {
  const w = await machine(t);
  writeFileSync(path.join(w.cwd, 'app.js'), 'changed\n');
  assert.equal((await dispatch(w.ctx, '/checkpoint job')).ok, true);
  const kept = path.join(w.cfg.stateDir, 'checkpoints', 'job.git');
  assert.ok(existsSync(path.join(kept, 'objects')), 'nothing was kept, so there is nothing to see removed');
  forgetCheckpoints(w.cfg, 'job');
  assert.equal(existsSync(kept), false);
});

// --- what the machine reports, and tells -------------------------------------------------------

/** A sidecar over a hub that says `facts`. @param {import('node:test').TestContext} t @param {Record<string, unknown>} facts @param {number} [speaks] */
async function sidecarOn(t, facts, speaks = PROTOCOL_VERSION) {
  const dir = scratch('ckpt-sidecar-');
  const stub = await startStubHub({ facts });
  t.after(() => stub.close());
  /** @type {any[]} */
  const sent = [];
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send: (/** @type {any} */ m) => sent.push(m), start: async () => true, stop: async () => true }),
    hostId: 'ops-box', healthIntervalMs: 0, watch: false, xoStateDir: dir, logger: quiet,
  });
  sidecar.coordinatorSpeaks = speaks;
  return { sidecar, sent };
}

test('the health frame carries the hub’s word on checkpoints, and nothing where the hub said nothing', async (t) => {
  assert.equal((await (await sidecarOn(t, { checkpoints: true })).sidecar.health()).checkpoints, true);
  const no = await (await sidecarOn(t, { checkpoints: false, checkpointsWhy: 'windows' })).sidecar.health();
  assert.deepEqual([no.checkpoints, no.checkpointsWhy], [false, 'windows']);
  // A reason that is not one of the two is not repeated.
  const vague = await (await sidecarOn(t, { checkpoints: false, checkpointsWhy: 'ask the operator' })).sidecar.health();
  assert.deepEqual([vague.checkpoints, 'checkpointsWhy' in vague], [false, false]);
  // A hub from before checkpoints says nothing, and the frame then says nothing: cannot tell, never no.
  const old = await (await sidecarOn(t, {})).sidecar.health();
  assert.deepEqual(['checkpoints' in old, 'checkpointsWhy' in old], [false, false]);
});

test('a checkpoint that stopped being pushed is told to the fleet once when it begins, never once a pass, and not to a fleet from before 35', async (t) => {
  /** @type {any[]} */
  const fired = [];
  let sessions = /** @type {any[]} */ ([]);
  const watcher = new SessionWatcher({ hub: /** @type {any} */ ({ state: async () => ({ sessions }), peek: async () => ({ ok: true, text: '' }) }), emit: (/** @type {any} */ e) => fired.push(e), logger: quiet });
  let at = 1000;
  /** The session's record after one more pass. @param {Record<string, unknown>} over */
  const pass = async (over) => {
    sessions = [{ name: 's1', status: 'running', checkpointBranch: 'cloud-work', checkpointAt: (at += 300_000), ...over }];
    await watcher.tick();
    await watcher.tick();
  };
  const told = () => fired.filter((e) => e.event === 'session.checkpoint-failed').map((e) => e.why);
  await pass({ checkpointOk: null, checkpointWhy: 'no-checkout' });
  await pass({ checkpointOk: true, checkpointWhy: null });
  assert.deepEqual(told(), [], 'waiting for a checkout, or a push that landed, is not a failure');

  // NOTHING WILL CHANGE WITHOUT A PERSON: said on the first pass that finds it, and not on the next four.
  for (let i = 0; i < 5; i++) await pass({ checkpointOk: false, checkpointWhy: 'public', checkpointText: 'acme/app is public…' });
  assert.deepEqual(told(), ['public']);
  assert.deepEqual(fired.at(-1), { event: 'session.checkpoint-failed', name: 's1', why: 'public', text: 'is not pushing its checkpoints' }, 'the machine’s own sentence rode along with the code');
  // A different reason is news; the same one again is not.
  await pass({ checkpointOk: false, checkpointWhy: 'other-history' });
  await pass({ checkpointOk: false, checkpointWhy: 'other-history' });
  assert.deepEqual(told(), ['public', 'other-history']);
  // It lands, and later fails for the first reason again: that is a new beginning.
  await pass({ checkpointOk: true, checkpointWhy: null });
  await pass({ checkpointOk: false, checkpointWhy: 'public' });
  assert.deepEqual(told(), ['public', 'other-history', 'public']);

  // WHAT CAN PASS BY ITSELF is said on the second pass in a row, not the first.
  await pass({ checkpointOk: true, checkpointWhy: null });
  await pass({ checkpointOk: false, checkpointWhy: 'unreachable' });
  assert.equal(told().length, 3, 'one pass that could not reach GitHub buzzed a phone');
  await pass({ checkpointOk: false, checkpointWhy: 'unreachable' });
  await pass({ checkpointOk: false, checkpointWhy: 'unreachable' });
  assert.deepEqual(told().slice(3), ['unreachable']);
  // A reason nobody knows is not told at all.
  await pass({ checkpointOk: true, checkpointWhy: null });
  await pass({ checkpointOk: false, checkpointWhy: 'the box says so' });
  assert.equal(told().length, 4);

  // AND THE SIDECAR TELLS IT ONLY TO A FLEET THAT HAS WORDS FOR IT.
  const event = { event: 'session.checkpoint-failed', name: 's1', why: 'public', text: 'is not pushing its checkpoints' };
  const before = await sidecarOn(t, {}, CHECKPOINT_PROTOCOL - 1);
  before.sidecar.emitEvent(event);
  assert.deepEqual(before.sent, []);
  const now = await sidecarOn(t, {});
  now.sidecar.emitEvent(event);
  assert.deepEqual(now.sent.map((m) => [m.kind, m.event, m.name, m.why]), [['event', 'session.checkpoint-failed', 's1', 'public']]);
});

test('a session already failing when the machine’s sidecar starts is not announced as news', async () => {
  /** @type {any[]} */
  const fired = [];
  const sessions = [{ name: 's1', status: 'running', checkpointBranch: 'cloud-work', checkpointAt: 5, checkpointOk: false, checkpointWhy: 'public' }];
  const watcher = new SessionWatcher({ hub: /** @type {any} */ ({ state: async () => ({ sessions }), peek: async () => ({ ok: true, text: '' }) }), emit: (/** @type {any} */ e) => fired.push(e), logger: quiet });
  await watcher.tick({ quiet: true });
  await watcher.tick();
  assert.deepEqual(fired.filter((e) => e.event === 'session.checkpoint-failed'), []);
});
