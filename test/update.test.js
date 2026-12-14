// /update, against real git repositories.
//
//   node --test test/
//
// Every case here is a state a deployment genuinely gets into — behind, up to
// date, dirty, diverged, not a checkout at all — and the interesting question
// for each is what it REFUSES to do. Mocking git would test the mock.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runUpdate, updateStatus, canSelfRestart, looksLikeOwnershipProblem, updateAvailable } from '../src/core/update.js';
import { dispatch } from '../src/adapters/commands.js';
import { runningVersion } from '../src/fleet/host/running-version.js';

/** @param {string} cwd @param {string[]} args */
const git = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

/**
 * An upstream repo and a clone of it, the way a deployment actually sits.
 * @param {import('node:test').TestContext} t
 */
function deployment(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const origin = path.join(root, 'origin');
  mkdirSync(origin);
  git(origin, ['init', '-q', '-b', 'main']);
  git(origin, ['config', 'user.email', 'test@example.com']);
  git(origin, ['config', 'user.name', 'Test']);
  writeFileSync(path.join(origin, 'README.md'), 'one\n');
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'first commit']);

  const clone = path.join(root, 'deploy');
  git(root, ['clone', '-q', origin, clone]);
  git(clone, ['config', 'user.email', 'test@example.com']);
  git(clone, ['config', 'user.name', 'Test']);

  /**
   * A commit that REACHES A HOST — it touches bin/, which is in HOST_PATHS.
   *
   * It used to write README.md, which stopped representing a host update the
   * moment "behind" became path-scoped: a docs commit is exactly the thing a
   * host should now ignore. The fixture said "the upstream moved"; what these
   * tests mean is "the upstream moved in a way this box runs".
   *
   * @param {string} message
   */
  const pushUpstream = (message) => {
    mkdirSync(path.join(origin, 'bin'), { recursive: true });
    writeFileSync(path.join(origin, 'bin', 'fleetwright'), `#!/usr/bin/env node\n// ${message}\n`);
    git(origin, ['add', '-A']);
    git(origin, ['commit', '-qm', message]);
  };

  /** A commit that does NOT: docs only. @param {string} message */
  const pushDocsOnly = (message) => {
    mkdirSync(path.join(origin, 'docs'), { recursive: true });
    writeFileSync(path.join(origin, 'docs', 'notes.md'), `${message}\n`);
    git(origin, ['add', '-A']);
    git(origin, ['commit', '-qm', message]);
  };

  return { root, origin, clone, pushUpstream, pushDocsOnly, cfg: /** @type {any} */ ({ installDir: clone }) };
}

// --- reading the state ------------------------------------------------------

test('a checkout reports its branch and head', async (t) => {
  const { cfg, clone } = deployment(t);
  const s = updateStatus(cfg);

  assert.equal(s.ok, true);
  assert.equal(s.dir, clone);
  assert.equal(s.branch, 'main');
  assert.match(String(s.head), /^[0-9a-f]{7,}$/);
  assert.deepEqual(s.dirty, []);
});

test('somewhere that is not a checkout says so, rather than failing at git', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'notrepo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const s = updateStatus(/** @type {any} */ ({ installDir: dir }));

  assert.equal(s.ok, false);
  assert.match(String(s.message), /not a git checkout/);
});

// --- whose git config runs ---------------------------------------------------
//
// The sidecar read its version by running `git status` in the hub's install
// directory on every health frame, as the account that holds the host key. A
// checkout's config can name a program for git status to run, the service user
// owns the checkout, and the installer had given the sidecar `safe.directory`
// for it: the service user's program, run as the sidecar.

const HAS_GIT = spawnSync('git', ['--version']).status === 0;

test('a checkout another account owns is not read with git, and the sidecar reports its own package version', { skip: !HAS_GIT && 'git is not installed' }, async (t) => {
  // Another owner cannot be made without root, so this account stands in for
  // somebody else by passing a uid that is not its own.
  const { cfg, root } = deployment(t);
  const other = (process.getuid?.() ?? 0) + 1;

  const s = updateStatus(cfg, { uid: other });
  assert.equal(s.ok, false, 'git ran, and read the branch, in a tree this account does not own');
  assert.equal(s.notOwned, true);
  assert.match(String(s.message), /sudo chown -R \S+ /, 'the remedy is the ownership, said as a command');
  assert.doesNotMatch(String(s.message), /safe\.directory/, 'never the switch that lets the tree run programs as this account');

  // And the version is still reported — from the tree this process loaded,
  // not from the checkout, and not as a branch git was never asked for.
  const own = path.join(root, 'running');
  mkdirSync(own);
  writeFileSync(path.join(own, 'package.json'), JSON.stringify({ version: '0.4.99' }));
  assert.deepEqual(runningVersion(cfg, { installRoot: own, uid: other }), { head: '0.4.99', branch: null });
});

test('a repository that names a program for git status to run does not get it run', { skip: !HAS_GIT && 'git is not installed' }, async (t) => {
  // core.fsmonitor is a command git runs on every status. In a tree this
  // account owns it is this account's own config — but the read must not run
  // it either, because nothing about reading a version needs it.
  const { cfg, clone, root } = deployment(t);
  const marker = path.join(root, 'ran');
  git(clone, ['config', 'core.fsmonitor', `touch '${marker}'; true`]);

  const s = updateStatus(cfg);
  assert.equal(s.ok, true, s.message);
  assert.equal(existsSync(marker), false, 'git status ran the program the repository named');
});

test('global and system git config cannot change what the status reads', { skip: !HAS_GIT && 'git is not installed' }, async (t) => {
  // safe.directory lives in exactly these two files and is what switches
  // git's own ownership guard off, so neither is read. Its effect cannot be
  // seen without a second account; these two keys stand in, each hiding a
  // stray file from the status if its file is read.
  const { cfg, clone, root } = deployment(t);
  const ignore = path.join(root, 'ignore');
  writeFileSync(ignore, 'from-global\n');
  const globalFile = path.join(root, 'global.gitconfig');
  writeFileSync(globalFile, `[core]\n\texcludesFile = ${ignore}\n`);
  const systemFile = path.join(root, 'system.gitconfig');
  writeFileSync(systemFile, '[status]\n\tshowUntrackedFiles = no\n');
  writeFileSync(path.join(clone, 'from-global'), 'x\n');
  writeFileSync(path.join(clone, 'from-system'), 'x\n');

  const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_SYSTEM };
  t.after(() => {
    for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.g], ['GIT_CONFIG_SYSTEM', saved.s]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.GIT_CONFIG_GLOBAL = globalFile;
  process.env.GIT_CONFIG_SYSTEM = systemFile;

  const s = updateStatus(cfg);
  assert.equal(s.ok, true, s.message);
  assert.deepEqual([...(s.dirty ?? [])].sort(), ['?? from-global', '?? from-system']);
});

// --- pulling ----------------------------------------------------------------

test('a deployment that is behind is fast-forwarded, and says what arrived', async (t) => {
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('the fix everyone is waiting for');

  const r = await runUpdate(cfg);

  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.match(r.message, /the fix everyone is waiting for/);
  assert.match(r.message, /[0-9a-f]{7} → [0-9a-f]{7}/);
});

test('an up-to-date deployment changes nothing and says nothing happened', async (t) => {
  const { cfg } = deployment(t);
  const r = await runUpdate(cfg);

  assert.equal(r.ok, true);
  assert.equal(r.changed, false);
  assert.match(r.message, /Already up to date/);
});

test('several new commits are summarised, not dumped', async (t) => {
  const { cfg, pushUpstream } = deployment(t);
  for (let i = 1; i <= 14; i++) pushUpstream(`commit number ${i}`);

  const r = await runUpdate(cfg);

  assert.equal(r.changed, true);
  assert.match(r.message, /…and 4 more/, 'a chat message is not a place for an unbounded log');
  // {7,}, NOT {7}: `git log --oneline` abbreviates to seven characters
  // unless another object in the repository shares that prefix, and then it
  // takes eight or more. One commit in fourteen did on a CI run, and the test
  // counted nine lines where there were ten.
  assert.equal(r.message.split('\n').filter((l) => /^ {2}[0-9a-f]{7,} /.test(l)).length, 10);
});

// --- what it refuses to do --------------------------------------------------

test('a dirty tree is refused, with the files listed', async (t) => {
  // Someone is editing the box directly: mid-debug or mid-hotfix. Discarding
  // that from a chat message is not a recoverable mistake.
  const { cfg, clone, pushUpstream } = deployment(t);
  pushUpstream('upstream moved on');
  writeFileSync(path.join(clone, 'README.md'), 'edited by hand on the box\n');

  const r = await runUpdate(cfg);

  assert.equal(r.ok, false);
  assert.equal(r.changed, false);
  assert.match(r.message, /uncommitted changes/);
  assert.match(r.message, /README\.md/);
  assert.match(r.message, /Commit or discard on the box first/);

  // And nothing was pulled.
  assert.equal(git(clone, ['log', '--oneline']).stdout.split('\n').filter(Boolean).length, 1);
});

test('a diverged deployment fails loudly rather than merging', async (t) => {
  // --ff-only. A merge commit nobody reviewed, created from a chat message, is
  // how a deployment's history stops matching anything anyone can reason about.
  const { cfg, clone, pushUpstream } = deployment(t);
  pushUpstream('upstream work');
  writeFileSync(path.join(clone, 'local.txt'), 'a hotfix applied on the box\n');
  git(clone, ['add', '-A']);
  git(clone, ['commit', '-qm', 'local hotfix']);

  const r = await runUpdate(cfg);

  assert.equal(r.ok, false);
  assert.match(r.message, /local commits that are not upstream/);
  assert.ok(!git(clone, ['log', '--oneline']).stdout.includes('Merge'), 'must not have merged');
});

test('an unreachable remote is reported, not swallowed', async (t) => {
  const { cfg, clone } = deployment(t);
  git(clone, ['remote', 'set-url', 'origin', '/definitely/not/a/repo']);

  const r = await runUpdate(cfg);

  assert.equal(r.ok, false);
  assert.match(r.message, /git pull failed/);
});

test("git's \"insufficient permission\" counts as the ownership problem", async () => {
  // The exact porcelain from a box where somebody ran `sudo git pull` once.
  // Git does NOT say "permission denied" here — matching only that phrase
  // left this branch dead for the failure it was written for, and the
  // operator got raw git output instead of the fix.
  assert.equal(
    looksLikeOwnershipProblem(
      'error: insufficient permission for adding an object to repository database .git/objects\n' +
        'fatal: failed to write object\nfatal: unpack-objects failed',
    ),
    true,
  );

  // The other shapes this takes, all seen on real boxes.
  for (const output of [
    "fatal: detected dubious ownership in repository at '/opt/fleetwright-src'",
    'error: could not lock config file .git/config: Permission denied',
    'fatal: could not create work tree dir: Read-only file system',
  ]) {
    assert.equal(looksLikeOwnershipProblem(output), true, output);
  }

  // And what must NOT be swallowed by it: a real merge problem needs its own
  // advice, not "fix the permissions".
  for (const output of [
    'fatal: Not possible to fast-forward, aborting.',
    'fatal: unable to access https://github.com/x/y: Could not resolve host',
  ]) {
    assert.equal(looksLikeOwnershipProblem(output), false, output);
  }
});

// --- what root is told to run ---------------------------------------------

test('a checkout that pulled is told how to refresh what the installer generates, and never to run the checkout’s installer as root', async (t) => {
  // It said `sudo <checkout>/install/install.sh --repair`: a script the
  // service user can rewrite, run as root, from the comment that says root
  // must not run one.
  const { cfg, clone, pushUpstream } = deployment(t);
  pushUpstream('an installer change');
  const r = await dispatch(/** @type {any} */ ({ cfg }), '/update');
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /This box is a checkout, so what the installer generates/);
  assert.ok(!r.text.includes(`sudo ${clone}`), r.text);
  assert.match(r.text, /run the installer with --repair from a copy only root can write/);
});

/**
 * `name` on PATH for this test, answering `fails` with git's or npm's own
 * ownership porcelain and handing everything else to the real one.
 * Ownership itself cannot be broken without a second account — root writes
 * anywhere — so the tool says what it says on a box where it is.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} name
 * @param {string} fails  the first argument that fails
 * @param {string} porcelain
 */
function ownershipFailure(t, name, fails, porcelain) {
  const real = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  const bin = mkdtempSync(path.join(os.tmpdir(), 'fake-tool-'));
  writeFileSync(
    path.join(bin, name),
    `#!/bin/sh\nif [ "$1" = ${fails} ]; then printf '%s\\n' '${porcelain}' >&2; exit 1; fi\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  t.after(() => {
    process.env.PATH = saved;
    rmSync(bin, { recursive: true, force: true });
  });
}

test('a pull the service cannot write gives the ownership back, and never points root at the checkout’s installer', async (t) => {
  // It said `sudo <checkout>/install/install.sh` first: the service user's
  // own script, as root, in a sentence that account can make appear.
  const { cfg, clone, pushUpstream } = deployment(t);
  pushUpstream('anything');
  ownershipFailure(t, 'git', 'pull', 'error: insufficient permission for adding an object to repository database .git/objects');

  const r = await runUpdate(cfg);
  assert.equal(r.ok, false);
  assert.match(r.message, new RegExp(`Give the whole checkout back\\s+to the account the service runs as:\\s+sudo chown -R \\S+ ${clone}$`));
  assert.doesNotMatch(r.message, /install\.sh/);
});

test('packages the service cannot write give the ownership back, and never point root at the checkout’s installer', async (t) => {
  const { cfg, origin, clone, pushUpstream } = deployment(t);
  writeFileSync(path.join(origin, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(origin, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', private: true }));
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'add a manifest']);
  pushUpstream('later');
  ownershipFailure(t, 'npm', 'ci', 'npm ERR! Error: EACCES: permission denied, rmdir node_modules');

  const r = await runUpdate(cfg);
  assert.equal(r.ok, false);
  const modules = path.join(clone, 'node_modules');
  assert.match(r.message, new RegExp(`Cannot write ${modules} — it belongs to another user\\.\\n\\s+sudo chown -R \\S+ ${modules}$`));
  assert.doesNotMatch(r.message, /install\.sh/);
});

// --- restarting -------------------------------------------------------------

test('an update that changed nothing does not restart on its own', async (t) => {
  const { cfg } = deployment(t);
  let exited = false;

  const r = await runUpdate(cfg, { exit: () => (exited = true) });

  assert.equal(r.restarting, false);
  assert.equal(exited, false, 'restarting to apply nothing is pure downtime');
});

test('an explicit restart still restarts when the pull found nothing', async (t) => {
  // This reverses an earlier decision, on purpose. "Restarting to apply
  // nothing is pure downtime" is true in the abstract and wrong for the path
  // the button actually drives: /update pulls and offers "Restart to apply",
  // the button runs /update --restart, and THAT pull finds nothing because the
  // first one already fetched it. Refusing then meant the button answered
  // "Already up to date" and never restarted — new code on disk, old process
  // serving it, and the UI reporting success.
  //
  // `changed` answers "did this invocation pull anything", which is not the
  // question a restart request is asking.
  const { cfg } = deployment(t);
  let exited = false;
  const previous = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = 'test-systemd-run';
  t.after(() => {
    if (previous === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = previous;
  });

  const r = await runUpdate(cfg, { restart: true, exit: () => (exited = true) });

  assert.equal(r.ok, true);
  assert.equal(r.restarting, true, 'somebody asked for a restart');
  assert.match(r.message, /already fetched/, 'and it says why there was nothing to pull');
});

test('--restart exits so systemd brings the new code back', async (t) => {
  // Exiting rather than `systemctl restart`: Restart=always brings us back and
  // it needs no privilege the service user does not already have.
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('something worth applying');
  const previous = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = 'test-systemd-run';
  t.after(() => {
    if (previous === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = previous;
  });

  /** @type {number|null} */
  let code = null;
  const r = await runUpdate(cfg, { restart: true, exit: (c) => (code = c) });

  assert.equal(r.ok, true);
  assert.equal(r.restarting, true);
  assert.match(r.message, /Sessions are left running/);
  assert.equal(code, null, 'the reply must go out before the process does');

  return new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(code, 0);
      resolve(undefined);
    }, 2000);
  });
});

test('--restart under launchd exits too: the plist says who brings it back, as INVOCATION_ID does for systemd', async (t) => {
  // launchd sets nothing a process can read, so a Mac's hub answered "cannot
  // restart itself" under a KeepAlive that would have brought it straight
  // back, and the phones drew no Restart to apply. The plists now set
  // FLEETWRIGHT_SUPERVISOR=launchd, and that is a supervisor like any other.
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('something worth applying');
  const saved = { id: process.env.INVOCATION_ID, sup: process.env.FLEETWRIGHT_SUPERVISOR };
  delete process.env.INVOCATION_ID;
  process.env.FLEETWRIGHT_SUPERVISOR = 'launchd';
  t.after(() => {
    if (saved.id === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = saved.id;
    if (saved.sup === undefined) delete process.env.FLEETWRIGHT_SUPERVISOR;
    else process.env.FLEETWRIGHT_SUPERVISOR = saved.sup;
  });

  /** @type {number|null} */
  let code = null;
  const r = await runUpdate(cfg, { restart: true, exit: (c) => (code = c) });
  assert.equal(canSelfRestart(), true);
  assert.equal(r.restarting, true);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(code, 0, 'it exits, for launchd to bring it back on the new code');

  // And a value that is not launchd's word is no supervisor.
  process.env.FLEETWRIGHT_SUPERVISOR = 'yes';
  assert.equal(canSelfRestart(), false);
});

test('without systemd it says so instead of exiting into nothing', async (t) => {
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('a change');
  const previous = process.env.INVOCATION_ID;
  delete process.env.INVOCATION_ID;
  t.after(() => {
    if (previous !== undefined) process.env.INVOCATION_ID = previous;
  });

  let exited = false;
  const r = await runUpdate(cfg, { restart: true, exit: () => (exited = true) });

  assert.equal(canSelfRestart(), false);
  assert.equal(r.restarting, false);
  assert.equal(exited, false, 'exiting without a supervisor is just stopping');
  assert.match(r.message, /cannot restart itself/);
});

test('an update without --restart says nothing runs the new code yet, and what does', async (t) => {
  // "Restart to apply it" named no service and no command, and somebody at a
  // shell had nothing to type. Under a supervisor the reply names the verb
  // that restarts (bin/fleetwright spells it `fleetwright update --restart`);
  // without one, that it cannot.
  const previous = process.env.INVOCATION_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = previous;
  });
  for (const [supervised, says] of /** @type {const} */ ([
    [true, /nothing runs it yet: this box runs the code it started with until \/update --restart, which restarts the services onto it\. Sessions are left running\./],
    [false, /nothing runs it yet: .* until the service restarts\. It is not under systemd or launchd, so restart it however you started it\./],
  ])) {
    if (supervised) process.env.INVOCATION_ID = 'test';
    else delete process.env.INVOCATION_ID;
    const { cfg, pushUpstream } = deployment(t);
    pushUpstream('a change');

    const r = await runUpdate(cfg);

    assert.equal(r.changed, true);
    assert.equal(r.restarting, false);
    assert.match(r.message, says);
  }
});

// --- dependencies -----------------------------------------------------------
//
// A pull can change what the code needs. Until this step existed it did not
// change what is installed, and the shape of that failure is the worst one
// available: /update reports success, the service restarts, and the coordinator
// dies naming a package nobody has heard of — after the operator was told it
// worked.

test('a deployment with no package.json is left alone', async (t) => {
  // Which is what every other test in this file is, and what a deployment of
  // something that is not an npm project would be. Running npm there is how a
  // perfectly good update reports a failure.
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('two');

  const r = await runUpdate(cfg);
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(/npm|packages/i.test(r.message), false, 'and says nothing about packages');
});

test('a pull that changes dependencies installs them', async (t) => {
  const { cfg, origin, clone, pushUpstream } = deployment(t);
  // A real package.json with a real lockfile, and no dependencies — so this
  // exercises the whole path, npm included, without a network.
  // Committed ONCE, in the origin, and pulled down.
  //
  // It used to be written and committed independently in BOTH repos, which is
  // only the same history when the two commits land in the same second — a
  // commit hash covers its own timestamp. A slow machine gave the clone a
  // divergent commit, and /update then refused to fast-forward, correctly. So
  // the test passed on anything quick and failed on CI, which is the worst way
  // for a test to be wrong: it accuses the code of a bug the test invented.
  //
  // Mirrors the real deployment: node_modules is gitignored. Without that it
  // shows up as untracked, /update calls the tree dirty and refuses to pull —
  // which is exactly what would happen on a box if it were ever un-ignored.
  writeFileSync(path.join(origin, '.gitignore'), 'node_modules/\n');
  writeFileSync(path.join(origin, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', private: true }));
  writeFileSync(
    path.join(origin, 'package-lock.json'),
    JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: '1.0.0' } } }),
  );
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'add a manifest']);
  // fetch + hard reset, not a second commit and a pull: identical history by
  // construction, with no commit of its own to have a timestamp.
  git(clone, ['fetch', '-q', 'origin']);
  git(clone, ['reset', '-q', '--hard', 'origin/main']);
  pushUpstream('later');

  // `npm ci` empties node_modules before installing, so a file left in there is
  // proof that npm actually ran rather than that the step reported success.
  mkdirSync(path.join(clone, 'node_modules'), { recursive: true });
  writeFileSync(path.join(clone, 'node_modules', 'stale.txt'), 'from the old dependencies');

  const r = await runUpdate(cfg);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Packages are up to date/);
  assert.equal(existsSync(path.join(clone, 'node_modules', 'stale.txt')), false, 'npm ci actually ran');
});

test('nothing pulled and packages present is not worth running npm for', async (t) => {
  const { cfg, clone } = deployment(t);
  writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', private: true }));
  mkdirSync(path.join(clone, 'node_modules'), { recursive: true });
  git(clone, ['add', '-A']);
  git(clone, ['commit', '-qm', 'manifest']);
  git(clone, ['reset', '-q', '--hard', 'HEAD~1']);
  git(clone, ['clean', '-qfd', '--', '.']);

  const started = Date.now();
  const r = await runUpdate(cfg);
  assert.equal(r.ok, true, r.message);
  // Not a timing assertion so much as a shape one: turning a five-second
  // command into a thirty-second one on every /update is its own bug.
  assert.ok(Date.now() - started < 10_000);
});


// --- what actually reaches a host -------------------------------------------

test('a docs-only commit does not make a host say it is behind', async (t) => {
  // The repository is a monorepo; a host runs a fraction of it. Unscoped, a
  // README edit made every box report "1 commit behind" — and somebody who
  // believes that number restarts three services to deliver a paragraph.
  const { cfg, pushDocsOnly } = deployment(t);
  pushDocsOnly('write some documentation');
  const r = updateAvailable(cfg, { force: true });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.behind, 0, 'docs are not something this box runs');
});

test('a commit touching host code does', async (t) => {
  const { cfg, pushUpstream } = deployment(t);
  pushUpstream('change the hub');
  const r = updateAvailable(cfg, { force: true });
  assert.equal(r.behind, 1);
});

test('mixed history counts only the host commits', async (t) => {
  const { cfg, pushDocsOnly, pushUpstream } = deployment(t);
  pushDocsOnly('docs one');
  pushUpstream('host one');
  pushDocsOnly('docs two');
  const r = updateAvailable(cfg, { force: true });
  assert.equal(r.behind, 1, 'three commits upstream, one of them for this box');
});

test('pulling docs-only changes updates the checkout but does not restart', async (t) => {
  // The checkout must still move — a box whose tree drifts from its upstream
  // is a box whose next real update has to reconcile two things at once. What
  // changes is that nothing is restarted for it.
  const { cfg, clone, pushDocsOnly } = deployment(t);
  pushDocsOnly('more documentation');
  const r = await runUpdate(cfg);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.changed, false, 'nothing that runs on this box changed');
  assert.match(r.message, /Nothing in that runs on this box/);
  assert.ok(
    existsSync(path.join(clone, 'docs', 'notes.md')),
    'the checkout still fast-forwarded — only the restart was skipped',
  );
});
