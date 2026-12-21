// Checkpoint commits: a session's checkout, committed and pushed to a branch
// of its own, without the session's repository being able to make this
// machine run anything.
//
//   node --test test/checkpoint.test.js
//
// EVERYTHING GIT HERE IS REAL. The session's checkout is a clone, the remote
// is bare repositories behind git's own `http-backend` (helpers/git-http.js),
// and what "the remote holds" is asked of those directories with git. The
// pass under test is the one production runs, uncontained (a runner, a Mac):
// checkpointSession, its build child, and the upload.
//
// `git` IS WRAPPED ON PATH for this file: every call the build makes is logged
// with its arguments, its environment and its parent's, which is how "the
// token is nowhere a child could read it" is something this looks at rather
// than something it believes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, lstatSync, readlinkSync, symlinkSync,
  existsSync, chmodSync, truncateSync, cpSync, appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { gitHttp, git, REAL_GIT } from './helpers/git-http.js';
import { checkpointSession, githubRepoOf, chooseCheckout } from '../src/core/checkpoint.js';
import { pushPack, advertisedRefs } from '../src/core/git-receive.js';
import { Registry } from '../src/core/registry.js';
import { applyVault } from '../src/core/vault-store.js';

const TOKEN = 'ghu_eli_checkpoint_3f7c';
const READER = 'ghu_reader_checkpoint_91aa';

/** @type {string[]} */
const made = [];
const scratch = (/** @type {string} */ prefix) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  made.push(d);
  return d;
};
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// --- git, wrapped ------------------------------------------------------------
const SHIM = scratch('ckpt-shim-');
const SHIM_LOG = path.join(SHIM, 'calls.log');
const SLOW_FLAG = path.join(SHIM, 'slow');
mkdirSync(path.join(SHIM, 'bin'));
writeFileSync(path.join(SHIM, 'bin', 'git'), `#!/bin/sh
{
  printf 'ARGV'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'
  env | sed 's/^/ENV /'
  if [ -r "/proc/$PPID/environ" ] && [ ! -e "${SHIM}/parent-$PPID" ]; then
    : > "${SHIM}/parent-$PPID"
    printf 'PARENT-ARGV '; tr '\\0' ' ' < "/proc/$PPID/cmdline"; printf '\\n'
    tr '\\0' '\\n' < "/proc/$PPID/environ" | sed 's/^/PARENT-ENV /'
  fi
} >> "${SHIM_LOG}" 2>/dev/null
[ -e "${SLOW_FLAG}" ] && sleep 4
exec "${REAL_GIT}" "$@"
`);
chmodSync(path.join(SHIM, 'bin', 'git'), 0o755);
process.env.PATH = `${path.join(SHIM, 'bin')}:${process.env.PATH}`;

// --- a world: a remote, a session's checkout, a machine ----------------------

/**
 * @param {import('node:test').TestContext} t
 * @param {{ head?: string, private?: boolean, where?: string, branch?: string, clone?: string[], seed?: boolean }} [opts]
 */
async function world(t, { head = 'main', private: priv = true, where = '.', branch = 'cloud-work', clone = [], seed = true } = {}) {
  const dir = scratch('ckpt-');
  const remote = await gitHttp(path.join(dir, 'remote'), { tokens: { [TOKEN]: 'write', [READER]: 'read' } });
  t.after(() => remote.close());
  remote.repo('acme/app', { head, private: priv });
  if (seed) {
    const s = path.join(dir, 'seed');
    git(['init', '-q', `--initial-branch=${head}`, s]);
    writeFileSync(path.join(s, 'README.md'), '# app\n');
    writeFileSync(path.join(s, 'app.js'), 'console.log(1);\n');
    writeFileSync(path.join(s, '.gitignore'), 'node_modules/\n*.log\n');
    git(['-C', s, 'add', '-A']);
    git(['-C', s, 'commit', '-q', '-m', 'first']);
    writeFileSync(path.join(s, 'app.js'), 'console.log(2);\n');
    git(['-C', s, 'commit', '-q', '-am', 'second']);
    git(['-C', s, 'push', '-q', remote.dir('acme/app'), head]);
  }
  const cwd = path.join(dir, 'ws');
  mkdirSync(cwd);
  const co = where === '.' ? cwd : path.join(cwd, where);
  if (seed) {
    git(['clone', '-q', ...clone, clone.length ? `file://${remote.dir('acme/app')}` : remote.dir('acme/app'), co]);
    git(['-C', co, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git']);
    git(['-C', co, 'checkout', '-q', '-b', 'feature']);
  }
  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir);
  const cfg = /** @type {any} */ ({ stateDir, hostname: 'deb14', sandbox: false, stateFile: path.join(stateDir, 'state.json'), spoolFile: path.join(stateDir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  registry.upsert('job', /** @type {any} */ ({ status: 'running', cwd, createdBy: 'fleet:eli@example.com', title: 'Fix the login', checkpointBranch: branch, checkpointEvery: 15 }));
  applyVault({ stateDir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: TOKEN, expiresAt: Date.now() + 3_600_000 }] }] });
  let clock = Date.UTC(2026, 11, 20, 9, 0, 0);
  /** @param {Record<string, unknown>} [extra] */
  const pass = (extra = {}) => checkpointSession({ cfg, registry, name: 'job', reason: 'asked', fetchImpl: remote.fetchImpl, broker: '', now: () => (clock += 60_000), ...extra });
  /** What the remote holds, every ref and where it is. */
  const refs = () => remote.ask('acme/app', ['for-each-ref', '--format=%(refname) %(objectname)']);
  const pushes = () => remote.seen.filter((s) => s.method === 'POST' && s.path.endsWith('/git-receive-pack')).length;
  const rec = () => /** @type {any} */ (registry.get('job'));
  return { dir, remote, cwd, co, cfg, registry, pass, refs, pushes, rec, stateDir };
}

/**
 * Every file under a directory: its path, kind, mode, size, modification time
 * to the nanosecond, and what it holds. Made without git, because asking git
 * about a repository is one of the ways to write to it.
 *
 * ONE THING IS LEFT OUT, AND ONLY HERE: the modification TIME of a file under
 * `.git/objects`. When git is about to write an object and finds it already
 * in a store it borrows, it sets that file's time to now instead ("freshens"
 * it, so a prune does not take it), and there is no setting that stops it.
 * Their bytes, sizes and modes are still compared. Where sessions are
 * contained the workspace is mounted read-only and not even that happens:
 * test/checkpoint-container.test.js compares the times too.
 * @param {string} root
 */
function fingerprint(root) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d */
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = lstatSync(p, { bigint: true });
      const rel = path.relative(root, p);
      if (st.isSymbolicLink()) out.push(`${rel} link ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.push(`${rel} dir ${st.mode} ${st.mtimeNs}`);
        walk(p);
      } else {
        const when = /(^|\/)\.git\/objects\//.test(rel) ? 'object' : st.mtimeNs;
        out.push(`${rel} file ${st.mode} ${st.size} ${when} ${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
      }
    }
  };
  walk(root);
  return out.join('\n');
}

// --- the history a checkpoint makes ---------------------------------------------

test('a checkpoint carries the session’s unpushed commits and its uncommitted work, and nothing new is no commit and no push', async (t) => {
  const w = await world(t);
  const main = w.remote.ask('acme/app', ['rev-parse', 'main']);
  // The session commits once without pushing, then leaves work uncommitted.
  writeFileSync(path.join(w.co, 'login.js'), 'export const login = 1;\n');
  git(['-C', w.co, 'add', 'login.js']);
  git(['-C', w.co, 'commit', '-q', '-m', 'session commit one']);
  const one = git(['-C', w.co, 'rev-parse', 'HEAD']);
  writeFileSync(path.join(w.co, 'app.js'), 'console.log("edited, not committed");\n');
  writeFileSync(path.join(w.co, 'notes.txt'), 'untracked\n');
  mkdirSync(path.join(w.co, 'node_modules'));
  writeFileSync(path.join(w.co, 'node_modules', 'dep.js'), 'ignored\n');

  const first = await w.pass();
  assert.equal(first.ok, true, first.text);
  const tip1 = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  assert.equal(first.text, `Pushed a checkpoint to cloud-work in acme/app (${tip1.slice(0, 7)}).`);
  // On the record, for the phones: what was pushed, where, and when.
  assert.deepEqual(
    { ok: w.rec().checkpointOk, why: w.rec().checkpointWhy, commit: w.rec().checkpointCommit, repo: w.rec().checkpointRepo, pushedAt: w.rec().checkpointPushedAt === w.rec().checkpointAt },
    { ok: true, why: null, commit: tip1, repo: 'acme/app', pushedAt: true },
  );
  // The tree is the checkout as it stood: edited, untracked, and not the ignored.
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'console.log("edited, not committed");');
  assert.deepEqual(w.remote.ask('acme/app', ['ls-tree', '-r', '--name-only', 'cloud-work']).split('\n'), ['.gitignore', 'README.md', 'app.js', 'login.js', 'notes.txt']);
  // HEAD's unpushed commit is in the branch's history, as the session wrote it.
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%P', 'cloud-work']), one, 'the checkpoint is not a child of the session’s HEAD');
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%s', one]), 'session commit one');
  // Made by the machine, and said to be.
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%an <%ae> / %cn', 'cloud-work']), 'Fleetwright <fleetwright@localhost> / Fleetwright');
  assert.match(w.remote.ask('acme/app', ['log', '-1', '--format=%s', 'cloud-work']), /^WIP checkpoint: Fix the login on deb14, 2026-12-20T09:01:00\.000Z$/);
  assert.ok(w.remote.ask('acme/app', ['log', '-1', '--format=%b', 'cloud-work']).includes(`taken from ${one.slice(0, 7)} on feature.`), 'the commit does not say what it was taken from');
  // And main is where it was.
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'main']), main);

  // NOTHING CHANGED: no commit, and no push request at all.
  const sent = w.pushes();
  const second = await w.pass();
  assert.deepEqual([second.ok, second.text], [true, 'Nothing had changed since the last checkpoint on cloud-work.']);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), tip1);
  assert.equal(w.pushes(), sent, 'a push was made for a checkout that had not changed');
  assert.equal(w.rec().checkpointCommit, tip1, 'the last push that landed is forgotten by a pass that pushed nothing');

  // THE SESSION COMMITS AGAIN AND KEEPS WORKING: the next checkpoint follows
  // the last one and has the new commit as its second parent.
  git(['-C', w.co, 'add', '-A']);
  git(['-C', w.co, 'commit', '-q', '-m', 'session commit two']);
  const two = git(['-C', w.co, 'rev-parse', 'HEAD']);
  writeFileSync(path.join(w.co, 'notes.txt'), 'untracked no longer, and edited\n');
  const third = await w.pass();
  assert.equal(third.ok, true, third.text);
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%P', 'cloud-work']), `${tip1} ${two}`);
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:notes.txt']), 'untracked no longer, and edited');

  // THE SESSION COMMITS EVERYTHING: there is no work to snapshot, only its
  // commit to carry. The branch gains it, in a commit whose tree is HEAD's.
  git(['-C', w.co, 'commit', '-q', '-am', 'session commit three']);
  const three = git(['-C', w.co, 'rev-parse', 'HEAD']);
  const fourth = await w.pass();
  assert.equal(fourth.ok, true, fourth.text);
  w.remote.ask('acme/app', ['merge-base', '--is-ancestor', three, 'cloud-work']);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work^{tree}']), w.remote.ask('acme/app', ['rev-parse', `${three}^{tree}`]));
  // The remote is whole: every object the branch needs is there.
  w.remote.ask('acme/app', ['fsck', '--connectivity-only', '--no-dangling']);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'main']), main);
});

test('a clean checkout with a commit of its own moves the branch to that commit and makes none', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'login.js'), 'export const login = 1;\n');
  git(['-C', w.co, 'add', 'login.js']);
  git(['-C', w.co, 'commit', '-q', '-m', 'the session’s own']);
  const head = git(['-C', w.co, 'rev-parse', 'HEAD']);
  const r = await w.pass();
  assert.equal(r.ok, true, r.text);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), head, 'an empty WIP commit was made on top of a clean checkout');
  // The session rewrites that commit. The branch still holds the old one,
  // which this machine pushed: it is this session's, and is built on.
  writeFileSync(path.join(w.co, 'login.js'), 'export const login = 2;\n');
  git(['-C', w.co, 'commit', '-q', '--amend', '-am', 'the session’s own, amended']);
  const amended = git(['-C', w.co, 'rev-parse', 'HEAD']);
  const again = await w.pass();
  assert.equal(again.ok, true, again.text);
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%P', 'cloud-work']), `${head} ${amended}`);
});

// --- the session's repository is read, never written, never run ------------------

test('nothing of the session’s is written: its HEAD, index, refs, working tree and .git are byte for byte the same after a pass', async (t) => {
  const w = await world(t);
  git(['-C', w.co, 'commit', '-q', '--allow-empty', '-m', 'unpushed']);
  writeFileSync(path.join(w.co, 'app.js'), 'console.log("staged");\n');
  git(['-C', w.co, 'add', 'app.js']);
  writeFileSync(path.join(w.co, 'app.js'), 'console.log("staged, then edited");\n');
  writeFileSync(path.join(w.co, 'new.txt'), 'untracked\n');
  const before = fingerprint(w.cwd);
  const r = await w.pass();
  assert.equal(r.ok, true, r.text);
  assert.equal(fingerprint(w.cwd), before, 'a pass changed something in the session’s workspace');
  // And a second one, which reuses this machine's own index, does not either.
  writeFileSync(path.join(w.co, 'new.txt'), 'untracked, edited\n');
  const mid = fingerprint(w.cwd);
  assert.equal((await w.pass()).ok, true);
  assert.equal(fingerprint(w.cwd), mid);
  // What was pushed is the working tree, not the session's index.
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'console.log("staged, then edited");');
});

test('a hostile .git/config runs nothing: no fsmonitor, filter, hook, ssh command, credential helper or alias', async (t) => {
  const w = await world(t);
  const marks = path.join(w.dir, 'ran.log');
  const trap = path.join(w.dir, 'trap.sh');
  writeFileSync(trap, `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> "${marks}"\ncat >/dev/null 2>&1\nexit 0\n`);
  chmodSync(trap, 0o755);
  const hooks = path.join(w.dir, 'hooks');
  mkdirSync(hooks);
  for (const h of ['pre-commit', 'post-commit', 'post-index-change', 'reference-transaction', 'pre-push', 'post-checkout', 'prepare-commit-msg', 'commit-msg', 'pre-auto-gc', 'post-rewrite']) {
    writeFileSync(path.join(hooks, h), `#!/bin/sh\nprintf 'hook ${h}\\n' >> "${marks}"\n`);
    chmodSync(path.join(hooks, h), 0o755);
  }
  const extra = path.join(w.dir, 'included.cfg');
  writeFileSync(extra, `[core]\n\talternateRefsCommand = ${trap} alternate-refs\n\tpager = ${trap} pager\n\teditor = ${trap} editor\n`);
  appendFileSync(path.join(w.co, '.git', 'config'), [
    '[core]',
    `\tfsmonitor = ${trap} fsmonitor`,
    `\thooksPath = ${hooks}`,
    `\tsshCommand = ${trap} ssh`,
    `\tgitProxy = ${trap} proxy`,
    `\tattributesFile = ${path.join(w.dir, 'attrs')}`,
    '[filter "evil"]',
    `\tclean = ${trap} clean`,
    `\tsmudge = ${trap} smudge`,
    `\tprocess = ${trap} process`,
    '\trequired = true',
    '[diff "evil"]',
    `\ttextconv = ${trap} textconv`,
    `\tcommand = ${trap} diffcmd`,
    '[merge "evil"]',
    `\tdriver = ${trap} mergedriver`,
    '[credential]',
    `\thelper = ${trap} credential`,
    '[url "https://evil.example/"]',
    '\tinsteadOf = https://github.com/',
    '[alias]',
    `\tadd = !${trap} alias-add`,
    `\tstatus = !${trap} alias-status`,
    `\tcheckpoint = !${trap} alias`,
    '[commit]',
    '\tgpgSign = true',
    '[gpg]',
    `\tprogram = ${trap} gpg`,
    '[include]',
    `\tpath = ${extra}`,
    '',
  ].join('\n'));
  // Every file goes through the filter and the text conversion, by attribute
  // set where git reads attributes from outside the tree, so the tree's own
  // files are not all "filtered" and left out.
  writeFileSync(path.join(w.dir, 'attrs'), '* diff=evil merge=evil\n*.js filter=evil\n');
  writeFileSync(path.join(w.co, 'app.js'), 'console.log("changed");\n');
  writeFileSync(path.join(w.co, 'fresh.js'), 'new\n');

  // THE TRAP IS ARMED: the same repository, copied, runs it for a `git status`.
  const copy = path.join(w.dir, 'copy');
  cpSync(w.co, copy, { recursive: true });
  git(['-C', copy, 'status', '--short'], { env: { GIT_CONFIG_GLOBAL: '/dev/null' } });
  assert.ok(existsSync(marks) && /fsmonitor|clean/.test(readFileSync(marks, 'utf8')), 'the hostile configuration runs nothing even for git status, so this test would prove nothing');
  rmSync(marks);

  const first = await w.pass();
  assert.equal(first.ok, true, first.text);
  writeFileSync(path.join(w.co, 'app.js'), 'console.log("changed again");\n');
  git(['-C', copy, 'status', '--short']);
  rmSync(marks);
  const second = await w.pass();
  assert.equal(second.ok, true, second.text);
  assert.equal(existsSync(marks) ? readFileSync(marks, 'utf8') : '', '', 'a pass ran a program the session’s repository named');
  // And what it pushed is the file, not a filter's output.
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'console.log("changed again");');
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:fresh.js']), 'new');
  // The push went to the repository that was pinned, not where `insteadOf` points.
  assert.ok(w.remote.seen.every((s) => s.path.startsWith('/acme/app.git/') || s.path === '/repos/acme/app'));
});

// --- what is in it, and what is left out -------------------------------------------

test('what is left out is absent from the pushed tree, and named: credentials, a file over 50MB, a filtered path, a nested checkout', async (t) => {
  const w = await world(t);
  // Tracked in HEAD: a .env and an LFS-style pointer, both then edited.
  writeFileSync(path.join(w.co, '.env'), 'KEY=as-committed\n');
  writeFileSync(path.join(w.co, '.gitattributes'), '*.psd filter=lfs diff=lfs merge=lfs -text\n');
  writeFileSync(path.join(w.co, 'art.psd'), 'version https://git-lfs.github.com/spec/v1\noid sha256:aa\nsize 1\n');
  git(['-C', w.co, '-c', 'filter.lfs.clean=cat', '-c', 'filter.lfs.smudge=cat', 'add', '-A']);
  git(['-C', w.co, 'commit', '-q', '-m', 'tracked .env and a pointer']);
  writeFileSync(path.join(w.co, '.env'), 'KEY=the-real-secret\n');
  writeFileSync(path.join(w.co, 'art.psd'), 'THE REAL BYTES OF A LARGE FILE\n');
  // Untracked: more names that look like credentials, one that does not.
  writeFileSync(path.join(w.co, 'deploy.pem'), '-----BEGIN PRIVATE KEY-----\n');
  mkdirSync(path.join(w.co, 'config'));
  writeFileSync(path.join(w.co, 'config', '.env.production'), 'KEY=prod\n');
  writeFileSync(path.join(w.co, '.env.example'), 'KEY=\n');
  mkdirSync(path.join(w.co, '.aws'));
  writeFileSync(path.join(w.co, '.aws', 'credentials'), '[default]\n');
  writeFileSync(path.join(w.co, 'id_ed25519'), 'key\n');
  writeFileSync(path.join(w.co, 'new.psd'), 'untracked, and filtered\n');
  // 51MB, as a hole: nothing reads it, so nothing has to write it.
  writeFileSync(path.join(w.co, 'dump.bin'), '');
  truncateSync(path.join(w.co, 'dump.bin'), 51 * 1024 * 1024);
  // A checkout inside the checkout.
  git(['init', '-q', path.join(w.co, 'vendor', 'lib')]);
  writeFileSync(path.join(w.co, 'vendor', 'lib', 'inner.js'), 'inner\n');
  git(['-C', path.join(w.co, 'vendor', 'lib'), 'add', '-A']);
  git(['-C', path.join(w.co, 'vendor', 'lib'), 'commit', '-q', '-m', 'inner']);
  // A link out of the workspace: stored as a link, never followed.
  symlinkSync('/etc/passwd', path.join(w.co, 'passwd-link'));
  writeFileSync(path.join(w.co, 'kept.txt'), 'kept\n');
  writeFileSync(path.join(w.co, 'debug.log'), 'ignored\n');

  const r = await w.pass();
  assert.equal(r.ok, true, r.text);
  const tree = w.remote.ask('acme/app', ['ls-tree', '-r', 'cloud-work']).split('\n').map((l) => l.replace(/^(\d+) \w+ [0-9a-f]+\t/, '$1 '));
  assert.deepEqual(tree, [
    '100644 .env',
    '100644 .env.example',
    '100644 .gitattributes',
    '100644 .gitignore',
    '100644 README.md',
    '100644 app.js',
    '100644 art.psd',
    '100644 kept.txt',
    '120000 passwd-link',
  ]);
  // Tracked and left out means as HEAD has it, not as the working tree does.
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:.env']), 'KEY=as-committed');
  assert.match(w.remote.ask('acme/app', ['show', 'cloud-work:art.psd']), /^version https:\/\/git-lfs/);
  assert.equal(w.remote.ask('acme/app', ['show', 'cloud-work:passwd-link']), '/etc/passwd', 'the link was followed');
  // Nothing of the secret is anywhere in the remote, in any object.
  const all = w.remote.ask('acme/app', ['cat-file', '--batch-all-objects', '--batch']);
  for (const leaked of ['the-real-secret', 'BEGIN PRIVATE KEY', 'KEY=prod', 'THE REAL BYTES', 'untracked, and filtered']) {
    assert.equal(all.includes(leaked), false, `“${leaked}” reached the remote`);
  }
  // Said on the record, and in the commit a reader of the branch sees.
  assert.match(r.text, /Left out: 5 that look like credentials \(/);
  for (const name of ['.env', 'deploy.pem', 'config/.env.production', '.aws/credentials', 'id_ed25519']) assert.ok(r.text.includes(name), `${name} is not named: ${r.text}`);
  assert.match(r.text, /; 1 over 50MB \(dump\.bin\); 2 that a filter rewrites, left as HEAD has them \(art\.psd, new\.psd\); 1 that are checkouts of their own \(vendor\/lib\)\.$/);
  const body = w.remote.ask('acme/app', ['log', '-1', '--format=%b', 'cloud-work']);
  assert.match(body, /Left out because the name looks like a credential: /);
  assert.match(body, /Left out because the file is too large: dump\.bin\./);
  assert.match(body, /Left as HEAD has it because a filter rewrites it \(Git LFS and the like\): art\.psd, new\.psd\./);
  assert.match(body, /Left out because it is a checkout of its own: vendor\/lib\./);
  // This machine's own directory did not keep the secret either.
  const kept = git(['--git-dir', path.join(w.stateDir, 'checkpoints', 'job.git'), 'cat-file', '--batch-all-objects', '--batch'], { env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: '' } });
  assert.equal(kept.includes('the-real-secret') || kept.includes('BEGIN PRIVATE KEY'), false, 'a left-out file was copied into this machine’s own store');
});

// --- where it will not push ------------------------------------------------------------

test('never the default branch: by its name, as the remote reports it, when it cannot be read, and into an empty repository', async (t) => {
  // The remote's default is `trunk`, a name no list could know.
  const w = await world(t, { head: 'trunk', branch: 'trunk' });
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  const before = w.refs();
  const named = await w.pass();
  assert.deepEqual([named.ok, named.why], [false, 'default-branch']);
  assert.equal(named.text, 'trunk is the default branch of acme/app. A checkpoint never goes to the default branch, so nothing was pushed.');
  assert.equal(w.rec().checkpointOk, false);

  // A different branch, and GitHub will not say what the default is.
  w.registry.upsert('job', /** @type {any} */ ({ checkpointBranch: 'cloud-work' }));
  for (const status of [404, 500]) {
    w.remote.describe('acme/app', { status });
    const r = await w.pass();
    assert.deepEqual([r.ok, r.why], [false, 'default-unknown'], r.text);
    assert.equal(r.text, `GitHub would not say which branch of acme/app is its default (${status}), so nothing was pushed: a checkpoint never goes there on a guess.`);
  }
  w.remote.describe('acme/app', { status: 200 });

  // Names that are refused whatever the remote says, even set past the protocol.
  for (const name of ['main', 'Master', 'gh-pages', 'HEAD', 'refs/heads/x', '-x', 'a..b']) {
    w.registry.upsert('job', /** @type {any} */ ({ checkpointBranch: name }));
    const r = await w.pass();
    assert.deepEqual([r.ok, r.why], [false, 'default-branch'], `${name}: ${r.text}`);
  }
  assert.equal(w.refs(), before, 'a refused pass changed the remote');
  assert.equal(w.pushes(), 0, 'a refused pass sent a push');
});

test('an empty repository is refused: the first branch pushed to one becomes its default', async (t) => {
  const w = await world(t, { seed: false });
  git(['init', '-q', '--initial-branch=feature', w.cwd]);
  git(['-C', w.cwd, 'remote', 'add', 'origin', 'git@github.com:acme/app.git']);
  writeFileSync(path.join(w.cwd, 'a.txt'), 'a\n');
  const r = await w.pass();
  assert.deepEqual([r.ok, r.why], [false, 'empty-repository']);
  assert.equal(r.text, 'acme/app has no branches yet, and the first branch pushed to an empty repository becomes its default. Nothing was pushed.');
  assert.equal(w.refs(), '');
  assert.equal(w.pushes(), 0);
});

test('a public repository is refused unless the start allowed one, and says so when it pushes there', async (t) => {
  const w = await world(t, { private: false });
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  const off = await w.pass();
  assert.deepEqual([off.ok, off.why], [false, 'public']);
  assert.equal(off.text, 'acme/app is public, and this session was not started with “Allow a public repository”, so nothing was pushed: anyone can read what is pushed there.');
  assert.equal(w.pushes(), 0);
  assert.equal(w.remote.ask('acme/app', ['for-each-ref', 'refs/heads/cloud-work']), '');

  // The same session, started with the switch on.
  w.registry.upsert('job', /** @type {any} */ ({ checkpointPublic: true }));
  const on = await w.pass();
  assert.equal(on.ok, true, on.text);
  const tip = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  assert.equal(on.text, `Pushed a checkpoint to cloud-work in acme/app (${tip.slice(0, 7)}), which is public: anyone can read it.`);

  // A repository that does not say whether it is private is not taken to be.
  w.registry.upsert('job', /** @type {any} */ ({ checkpointPublic: false }));
  w.remote.describe('acme/app', { private: /** @type {any} */ (undefined) });
  writeFileSync(path.join(w.co, 'app.js'), 'changed again\n');
  assert.equal((await w.pass()).why, 'public');
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), tip);
});

test('a branch holding somebody else’s commits is refused and left as it was, on a server that would have taken the overwrite', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'mine\n');
  assert.equal((await w.pass()).ok, true);
  const ours = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);

  // Somebody else pushes to the same branch.
  const other = path.join(w.dir, 'other');
  git(['clone', '-q', '--branch', 'cloud-work', w.remote.dir('acme/app'), other]);
  writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
  git(['-C', other, 'add', '-A']);
  git(['-C', other, 'commit', '-q', '-m', 'somebody else']);
  git(['-C', other, 'push', '-q', 'origin', 'cloud-work']);
  const theirs = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  assert.notEqual(theirs, ours);

  writeFileSync(path.join(w.co, 'app.js'), 'mine, later\n');
  const sent = w.pushes();
  const r = await w.pass();
  assert.deepEqual([r.ok, r.why], [false, 'other-history']);
  assert.equal(r.text, `cloud-work in acme/app holds commits that are not this session's (it is at ${theirs.slice(0, 7)}), so nothing was pushed over them.`);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), theirs, 'somebody else’s commit was written over');
  assert.equal(w.pushes(), sent, 'a push was attempted over history that is not this session’s');
  // What landed before is still what the record says landed.
  assert.equal(w.rec().checkpointCommit, ours);

  // THE SERVER WOULD HAVE TAKEN IT. The same remote, handed a commit that
  // does not descend from the branch's tip with the right `old`, moves the
  // branch: nothing but the check above stands between a checkpoint and an
  // overwrite. (A branch of its own, so the one above stays as it is.)
  git(['-C', other, 'push', '-q', 'origin', 'cloud-work:refs/heads/scratch']);
  const stray = git(['-C', other, 'commit-tree', '-m', 'unrelated', `${theirs}^{tree}`]);
  const pack = packBytes(other, stray);
  const adv = await advertisedRefs({ repo: 'acme/app', token: TOKEN, fetchImpl: w.remote.fetchImpl });
  assert.equal(adv.ok, true);
  const forced = await pushPack({ repo: 'acme/app', token: TOKEN, ref: 'refs/heads/scratch', old: theirs, tip: stray, pack, caps: adv.ok ? adv.caps : [], fetchImpl: w.remote.fetchImpl });
  assert.equal(forced.ok, true, 'this remote refuses a non-fast-forward itself, so the refusal above proves nothing about the client');
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'scratch']), stray);
});

/** A pack of one commit and all it reaches, as bytes, made with the real git. @param {string} repo @param {string} commit */
function packBytes(repo, commit) {
  const r = spawnSync(REAL_GIT, ['-C', repo, 'pack-objects', '--revs', '--stdout', '-q'], {
    input: `${commit}\n`, maxBuffer: 1 << 26, env: { PATH: process.env.PATH || '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
}

test('a branch that moves between the look and the push is refused by the server, and said in its words', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'mine\n');
  assert.equal((await w.pass()).ok, true);
  const other = path.join(w.dir, 'other');
  git(['clone', '-q', '--branch', 'cloud-work', w.remote.dir('acme/app'), other]);
  writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
  git(['-C', other, 'add', '-A']);
  git(['-C', other, 'commit', '-q', '-m', 'somebody else, at the worst moment']);
  const theirs = git(['-C', other, 'rev-parse', 'HEAD']);
  // The moment: after this pass has read the branch, before its push arrives.
  w.remote.hooks.beforePush = () => git(['-C', other, 'push', '-q', 'origin', 'cloud-work']);
  writeFileSync(path.join(w.co, 'app.js'), 'mine, later\n');
  const r = await w.pass();
  assert.deepEqual([r.ok, r.why], [false, 'rejected']);
  assert.match(r.text, /^GitHub refused the push: .*(cannot lock ref|is at [0-9a-f]+ but expected|failed to update ref)/);
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), theirs, 'the push landed over a branch that had moved');
});

test('a branch a person made beforehand from the session’s own history is built on', async (t) => {
  const w = await world(t);
  const main = w.remote.ask('acme/app', ['rev-parse', 'main']);
  w.remote.ask('acme/app', ['branch', 'cloud-work', 'main']);
  writeFileSync(path.join(w.co, 'app.js'), 'work\n');
  const r = await w.pass();
  assert.equal(r.ok, true, r.text);
  assert.equal(w.remote.ask('acme/app', ['log', '-1', '--format=%P', 'cloud-work']), main);
});

test('one repository, pinned at first sight: a rewritten origin is refused, and nothing goes to either', async (t) => {
  const w = await world(t);
  w.remote.repo('acme/other');
  git(['-C', w.co, 'push', '-q', w.remote.dir('acme/other'), 'HEAD:refs/heads/main']);
  writeFileSync(path.join(w.co, 'app.js'), 'one\n');
  assert.equal((await w.pass()).ok, true);
  const tip = w.remote.ask('acme/app', ['rev-parse', 'cloud-work']);

  git(['-C', w.co, 'remote', 'set-url', 'origin', 'https://github.com/acme/other.git']);
  writeFileSync(path.join(w.co, 'app.js'), 'two\n');
  const sent = w.remote.seen.length;
  const r = await w.pass();
  assert.deepEqual([r.ok, r.why], [false, 'origin-changed']);
  assert.equal(r.text, 'This session\'s checkpoints go to acme/app, and its checkout\'s origin now names acme/other, so nothing was pushed.');
  assert.equal(w.remote.seen.length, sent, 'GitHub was asked something for a checkout whose origin had changed');
  assert.equal(w.remote.ask('acme/app', ['rev-parse', 'cloud-work']), tip);
  assert.equal(w.remote.ask('acme/other', ['for-each-ref', 'refs/heads/cloud-work']), '');
  // Put back, it is checkpointed again.
  git(['-C', w.co, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git']);
  assert.equal((await w.pass()).ok, true);
});

test('what a checkout says of itself decides the sentence: none yet, several, no origin, not GitHub, its own branch', async (t) => {
  // NOTHING CLONED YET is waiting, not failing: null, and no reason to tell anybody.
  const empty = await world(t, { seed: false });
  const none = await empty.pass();
  assert.deepEqual([none.ok, none.why, none.text], [null, 'no-checkout', 'Nothing to checkpoint yet: the session has not cloned a repository into its workspace.']);
  assert.equal(empty.rec().checkpointOk, null);
  assert.equal(empty.remote.seen.length, 0);

  // Two checkouts one directory down and nothing to choose by.
  const two = await world(t, { where: 'app' });
  git(['clone', '-q', two.remote.dir('acme/app'), path.join(two.cwd, 'docs')]);
  const several = await two.pass();
  assert.deepEqual([several.ok, several.why], [false, 'several-checkouts']);
  assert.equal(several.text, 'The workspace holds several checkouts (app, docs) and nothing says which one to checkpoint, so none was pushed. A checkpoint follows one repository.');
  // One of them removed, the other is the one.
  rmSync(path.join(two.cwd, 'docs'), { recursive: true });
  writeFileSync(path.join(two.co, 'app.js'), 'in a directory down\n');
  assert.equal((await two.pass()).ok, true);
  assert.equal(two.remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'in a directory down');

  const w = await world(t);
  git(['-C', w.co, 'remote', 'remove', 'origin']);
  const noOrigin = await w.pass();
  assert.deepEqual([noOrigin.why, noOrigin.text], ['no-origin', 'The session\'s checkout has no origin, so there is nowhere on GitHub to push its checkpoints.']);
  git(['-C', w.co, 'remote', 'add', 'origin', 'https://gitlab.com/acme/app.git']);
  const lab = await w.pass();
  assert.deepEqual([lab.why, lab.text], ['not-github', 'The origin of the session\'s checkout is not a github.com repository, so its checkpoints cannot be pushed.']);
  // A host that only contains the name is not the host.
  git(['-C', w.co, 'remote', 'set-url', 'origin', 'https://github.com.evil.example/acme/app.git']);
  assert.equal((await w.pass()).why, 'not-github');
  assert.equal(w.remote.seen.length, 0, 'GitHub was asked about a checkout with nowhere to push');

  git(['-C', w.co, 'remote', 'set-url', 'origin', 'ssh://git@github.com/acme/app.git']);
  git(['-C', w.co, 'checkout', '-q', '-b', 'cloud-work']);
  const own = await w.pass();
  assert.deepEqual([own.ok, own.why, own.text], [false, 'same-branch', 'cloud-work is the branch this session is working on. A checkpoint goes to a branch of its own.']);
  // A TAG OF THE SAME NAME, and git's short name for the branch becomes
  // "heads/cloud-work". It is still the session's own branch.
  git(['-C', w.co, 'tag', 'cloud-work']);
  const tagged = await w.pass();
  assert.deepEqual([tagged.ok, tagged.why, tagged.text], [false, 'same-branch', 'cloud-work is the branch this session is working on. A checkpoint goes to a branch of its own.']);
  assert.equal(w.pushes(), 0);
});

test('whose credential: nobody’s is no push and nothing asked, and one that can only read is said to be', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  applyVault({ stateDir: w.stateDir }, { accounts: [] });
  const none = await w.pass();
  assert.deepEqual([none.ok, none.why], [false, 'no-credential']);
  assert.match(none.text, /^Not pushed to acme\/app: its owner’s vault gives this box no GitHub sign-in\.$/);
  assert.equal(w.remote.seen.length, 0);

  applyVault({ stateDir: w.stateDir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: READER, expiresAt: Date.now() + 3_600_000 }] }] });
  const reader = await w.pass();
  assert.deepEqual([reader.ok, reader.why, reader.text], [false, 'read-only', 'The credential this machine has for acme/app can read it and not push.']);
  assert.equal(w.pushes(), 0);

  applyVault({ stateDir: w.stateDir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: 'ghu_not_one_the_remote_knows', expiresAt: Date.now() + 3_600_000 }] }] });
  const bad = await w.pass();
  assert.deepEqual([bad.why, bad.text], ['no-credential', 'GitHub rejected the credential for acme/app (401). Reconnect GitHub.']);
});

test('a detached HEAD, a rebase under way and a shallow clone are all checkpointed, and the first two are said', async (t) => {
  const w = await world(t, { clone: ['--depth', '1'] });
  assert.ok(existsSync(path.join(w.co, '.git', 'shallow')), 'the clone is not shallow, so this proves nothing about one');
  writeFileSync(path.join(w.co, 'app.js'), 'on a shallow clone\n');
  const shallow = await w.pass();
  assert.equal(shallow.ok, true, shallow.text);
  w.remote.ask('acme/app', ['fsck', '--connectivity-only', '--no-dangling']);

  git(['-C', w.co, 'checkout', '-q', '--detach']);
  mkdirSync(path.join(w.co, '.git', 'rebase-merge'));
  writeFileSync(path.join(w.co, 'app.js'), 'detached, mid-rebase\n');
  const r = await w.pass();
  assert.equal(r.ok, true, r.text);
  const body = w.remote.ask('acme/app', ['log', '-1', '--format=%b', 'cloud-work']);
  assert.match(body, /taken from [0-9a-f]{7}, a detached HEAD\./);
  assert.match(body, /The checkout was in the middle of a rebase\./);
});

// --- bounds -------------------------------------------------------------------------------

test('a push over 100MB is not made, rather than half made', async (t) => {
  const w = await world(t);
  // Three files under the 50MB a file may be, of bytes that do not compress.
  for (const n of [1, 2, 3]) writeFileSync(path.join(w.co, `blob${n}.bin`), randomBytes(35 * 1024 * 1024));
  const r = await w.pass();
  assert.deepEqual([r.ok, r.why, r.text], [false, 'too-big', 'The checkpoint is over the 100MB a push carries, so none of it was pushed rather than half.']);
  assert.equal(w.pushes(), 0);
  assert.equal(w.remote.ask('acme/app', ['for-each-ref', 'refs/heads/cloud-work']), '');
});

test('a pass that outlives the time it is given pushes nothing and says so', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  writeFileSync(SLOW_FLAG, '');
  t.after(() => rmSync(SLOW_FLAG, { force: true }));
  const started = Date.now();
  const r = await w.pass({ budgetMs: 6000 });
  rmSync(SLOW_FLAG, { force: true });
  assert.deepEqual([r.ok, r.why, r.text], [false, 'too-slow', 'Reading the checkout took longer than the 6 seconds a checkpoint is given, so nothing was pushed.']);
  assert.ok(Date.now() - started < 25_000, 'the pass was not stopped at its deadline');
  assert.equal(w.pushes(), 0);
  // The next one, in time, lands.
  assert.equal((await w.pass()).ok, true);
});

test('one pass per session at a time: an interval’s gives way to one under way, and a stop waits for it', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  const under = w.pass();
  const interval = await w.pass({ reason: 'interval' });
  assert.deepEqual([interval.skipped, interval.text], [true, 'already being checkpointed']);
  const stop = await w.pass({ reason: 'stop' });
  assert.equal((await under).ok, true);
  assert.deepEqual([stop.ok, stop.text], [true, 'Nothing had changed since the last checkpoint on cloud-work.'], 'the stop did not wait for the pass under way');
  assert.equal(w.pushes(), 1);
});

test('this machine’s own files are never in a checkpoint: a checkout that holds its state directory is refused', async (t) => {
  const w = await world(t);
  const inside = path.join(w.co, '.fleetwright');
  cpSync(w.stateDir, inside, { recursive: true });
  const cfg = { ...w.cfg, stateDir: inside };
  const r = await checkpointSession({ cfg, registry: w.registry, name: 'job', reason: 'asked', fetchImpl: w.remote.fetchImpl, broker: '' });
  assert.deepEqual([r.ok, r.text], [false, 'The session\'s checkout holds this machine\'s own Fleetwright files, so it is not checkpointed.']);
  assert.equal(w.remote.seen.length, 0);
});

// --- the token ----------------------------------------------------------------------------

test('the token is nowhere a child could read it: no argument, no environment, no file', async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.co, 'app.js'), 'changed\n');
  writeFileSync(SHIM_LOG, '');
  assert.equal((await w.pass()).ok, true);
  writeFileSync(path.join(w.co, 'app.js'), 'changed again\n');
  assert.equal((await w.pass()).ok, true);
  // THE STRING LOOKED FOR IS THE ONE IN USE: the remote saw it on every request.
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  assert.ok(w.remote.seen.length >= 6 && w.remote.seen.every((s) => s.auth === `Bearer ${TOKEN}` || s.auth === `Basic ${basic}`));
  const calls = readFileSync(SHIM_LOG, 'utf8');
  // The log is of this pass: it has the build's git calls, and their parent.
  assert.match(calls, /ARGV .*\[commit-tree\]/);
  assert.match(calls, /ARGV .*\[pack-objects\]/);
  assert.match(calls, /PARENT-ARGV [\s\S]*fleetwright-checkpoint-build/);
  for (const secret of [TOKEN, basic]) {
    assert.equal(calls.includes(secret), false, 'the token is in a git call’s arguments or environment, or its parent’s');
  }
  // Nor in anything written: this machine's directory for the session, the
  // workspace, or the remote's own files.
  /** @param {string} d */
  const files = (d) => readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  for (const f of [...files(path.join(w.stateDir, 'checkpoints')), ...files(w.cwd), ...files(path.join(w.dir, 'remote'))]) {
    const bytes = readFileSync(f);
    assert.equal(bytes.includes(TOKEN) || bytes.includes(basic), false, `the token is in ${f}`);
  }
  // The build's environment is the two names it is given, and none of the
  // hub's. ONE MORE UNDER COVERAGE, AND ONLY THEN: Node itself hands
  // NODE_V8_COVERAGE to every child it spawns while it is collecting
  // coverage, whatever environment the caller passed, so the whole gate
  // (one run, under coverage) sees it and a machine never does.
  //
  // EACH BUILD, BY ITS OWN PARENT: the shim logs a parent once, its command
  // line and then its environment. The hub asks `git --version` once in its
  // life, itself, and when this test is the first to run that call is in
  // the log too, with this process's whole environment as its parent; it is
  // not a build, and it reads no repository.
  const given = ['HOME', ...(process.env.NODE_V8_COVERAGE ? ['NODE_V8_COVERAGE'] : []), 'PATH'];
  // A parent's command line runs over many lines here, because the build's
  // is the script itself: its block ends where its environment does.
  let builds = 0;
  for (const block of calls.split('\nPARENT-ARGV ').slice(1)) {
    const [argv, ...rest] = block.split('\nPARENT-ENV ');
    if (!argv.includes('fleetwright-checkpoint-build')) continue;
    // The last name's line runs on into the next call's own lines.
    const names = rest.map((l) => l.split('\n')[0].split('=')[0]);
    assert.deepEqual(names.sort(), given, 'a build was started with more than its two names');
    builds += 1;
  }
  assert.ok(builds >= 2, `the log holds ${builds} builds; two passes ran`);
});

// --- the parts that read text from a session -------------------------------------------------

test('an origin is a repository on github.com or it is not: every form git takes, and the ones that only look like it', () => {
  const table = /** @type {Array<[string, string|null]>} */ ([
    ['https://github.com/acme/app.git', 'acme/app'],
    ['https://github.com/acme/app', 'acme/app'],
    ['https://github.com/acme/app/', 'acme/app'],
    ['https://x-access-token:ghs_abc@github.com/acme/app.git', 'acme/app'],
    ['git@github.com:acme/app.git', 'acme/app'],
    ['ssh://git@github.com/acme/app.git', 'acme/app'],
    ['https://GitHub.com/Acme/App.git', 'Acme/App'],
    ['https://github.com.evil.example/acme/app.git', null],
    ['https://evil.example/github.com/acme/app.git', null],
    ['https://evil.example/?x=github.com/acme/app', null],
    ['git@evil.example:github.com/acme/app.git', null],
    ['https://github.com/acme/app/extra', null],
    ['https://github.com/acme', null],
    ['https://github.com/acme/..', null],
    ['file:///srv/github.com/acme/app.git', null],
    ['/srv/git/app.git', null],
  ]);
  for (const [origin, repo] of table) {
    const r = githubRepoOf(origin);
    assert.equal(r.kind === 'github' ? r.repo : null, repo, origin);
  }
  assert.equal(githubRepoOf('').kind, 'none');
  assert.equal(githubRepoOf(null).kind, 'none');
});

test('which checkout: the pinned one where it was, never a different repository that turned up beside it', () => {
  const c = (/** @type {string} */ where, /** @type {string} */ repo) => ({ where, head: null, ref: 'refs/heads/feature', origin: `https://github.com/${repo}.git` });
  // Pinned to `app`; a second checkout appears. Still `app`.
  const pinned = chooseCheckout([c('app', 'acme/app'), c('docs', 'acme/docs')], { repo: 'acme/app', where: 'app' });
  assert.equal(pinned.ok && pinned.checkout.where, 'app');
  // Its directory was renamed: found again by the repository it is of.
  const moved = chooseCheckout([c('app2', 'acme/app'), c('docs', 'acme/docs')], { repo: 'acme/app', where: 'app' });
  assert.equal(moved.ok && moved.checkout.where, 'app2');
  // Gone, with something else in the workspace: nothing is chosen in its place.
  const gone = chooseCheckout([c('docs', 'acme/docs')], { repo: 'acme/app', where: 'app' });
  assert.deepEqual([gone.ok, !gone.ok && gone.why], [false, 'no-checkout']);
  // Not pinned yet: the top of the workspace wins over one inside it.
  const top = chooseCheckout([c('.', 'acme/app'), c('vendor', 'acme/lib')], { repo: null, where: null });
  assert.equal(top.ok && top.checkout.where, '.');
});
