// The half of a checkpoint that reads a session's checkout, and nothing else.
//
// THIS FILE IS RUN AS TEXT, NOT IMPORTED. checkpoint.js reads it and hands it
// to `node -e` in a throwaway container over the session's workspace volume
// (read-only, no network, the session's own user namespace), or, where
// sessions are not contained (a runner, a Mac), as a child of the hub with an
// environment of its own. So it imports only `node:` modules and takes
// everything it is told as one JSON document on its standard input.
//
// IT HOLDS NO CREDENTIAL AND HAS NO NETWORK. What it makes is a commit and a
// pack, printed; the hub uploads them (git-receive.js). A session's repository
// is a program for anything that runs git in it: `core.fsmonitor`, a `filter`
// driver, `core.hooksPath`, `core.sshCommand`, a credential helper and an
// alias are all command lines in `.git/config`, and `git status` runs the
// first three (measured, docs/checkpoints.md). So:
//
// THE SESSION'S GIT DIRECTORY IS NEVER THE ONE GIT WORKS IN. Every command
// that reads files, stages, writes a tree, commits or packs runs with GIT_DIR
// set to a directory this machine owns, which borrows the session's objects
// through `objects/info/alternates` and reads the session's files as its work
// tree. The session's config, hooks, filters, index and HEAD are therefore
// never read as configuration and never written. Three questions ARE asked of
// the session's own directory, each a plumbing command that reads and runs
// nothing: what HEAD is, which branch it is on, and what `origin` is (that
// one straight out of the file, as data). Their answers are text from a
// session and are treated as that by the caller.
//
// WHAT STILL COMES FROM THE SESSION, AS DATA: `.gitignore` and
// `.git/info/exclude` (patterns), `.gitattributes` (`text` and `eol` are
// honoured so a blob is the one its own `git add` would make; a `filter` is
// never run, see below), the files, links (stored as links, never followed)
// and the objects in its store.
//
// LEFT OUT, AND SAID. Never read from the working tree; a path HEAD has stays
// as HEAD has it, and one it does not have is absent:
//   - names that look like credentials (credentialLike below);
//   - a file over the size the caller gives (GitHub refuses 100MB, and one
//     such file would fail every push after it);
//   - a path a `filter` attribute rewrites (Git LFS and the like: this
//     directory has no filter drivers, so the real bytes would be committed
//     where HEAD has a pointer);
//   - a checkout inside the checkout (git would record a commit id and none
//     of its files).
//
// OUTPUT: one line of JSON, then, for `result: "commit"`, the pack and
// nothing after it.

import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';

/** How this text knows it was run, not read: the word after the script. */
const RUN_WORD = 'fleetwright-checkpoint-build';

const SHA = /^[0-9a-f]{40}$/;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const ZERO = '0'.repeat(40);

/** The most this holds of any one git answer: a listing of a very large tree. */
const MAX_OUT = 512 * 1024 * 1024;

/** A checkout one directory down is named by a plain directory name. */
const DIR_NAME = /^[A-Za-z0-9_@+][A-Za-z0-9_@+. -]{0,199}$/;

/**
 * When this pass has to be over, as the caller gave it. Every git here is
 * given only the time that is left, and a pass that runs out says so rather
 * than printing half a pack.
 */
let deadline = Infinity;
const TOO_SLOW = 'too-slow';

/** How many names of each kind of left-out path a commit message carries. */
const NAMED = 5;

/**
 * Whether a path's NAME says it holds a credential. A list of names, not a
 * scanner: it catches the file a session leaves beside its work, not a token
 * pasted into source. GitHub's own push protection is the second line.
 *
 * @param {string} p a path inside the checkout, with `/` between its parts
 */
function credentialLike(p) {
  const lower = p.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (base === '.env' || base === '.netrc' || base === '.npmrc' || base === '.pypirc') return true;
  if (base === 'credentials.json' || base === '.secrets.env') return true;
  if (base.startsWith('.env.')) return !['.env.example', '.env.sample', '.env.template'].includes(base);
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(base)) return true;
  return lower === '.aws/credentials' || lower.endsWith('/.aws/credentials');
}

/**
 * The environment every git here runs in: the whole of it, not added to
 * anybody's. No system or user configuration, nothing to prompt with, no
 * optional locks, and `safe.directory` at command scope because a mount seen
 * through a user namespace is always "dubious" (the config that setting
 * protects against is the one this never reads).
 *
 * @returns {Record<string, string>}
 */
function baseEnv() {
  return {
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/nonexistent',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  };
}

/** Belt and braces over a config file this machine wrote itself. */
const OURS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.alternateRefsCommand=true',
  '-c', 'gc.auto=0',
  '-c', 'commit.gpgSign=false',
  '-c', 'advice.addEmbeddedRepo=false',
  '-c', 'submodule.recurse=false',
];

/**
 * @param {Record<string, string>} env @param {string[]} args
 * @param {{ cwd?: string, input?: string|Buffer }} [opts]
 * @returns {{ status: number, out: Buffer, err: string }}
 */
function run(env, args, { cwd, input } = {}) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error(TOO_SLOW);
  const r = spawnSync('git', args, {
    env, cwd, input, maxBuffer: MAX_OUT, stdio: ['pipe', 'pipe', 'pipe'],
    ...(Number.isFinite(left) ? { timeout: left, killSignal: /** @type {const} */ ('SIGKILL') } : {}),
  });
  if (r.error && /** @type {NodeJS.ErrnoException} */ (r.error).code === 'ETIMEDOUT') throw new Error(TOO_SLOW);
  if (r.error) return { status: 127, out: Buffer.alloc(0), err: r.error.message };
  return { status: r.status === null ? 1 : r.status, out: r.stdout, err: r.stderr.toString('utf8').slice(0, 2000) };
}

/** @param {string} s */
const hex = (s) => (SHA.test(s) ? s : null);

/** @param {Buffer} buf @returns {string[]} */
const nulList = (buf) => buf.toString('utf8').split('\0').filter((s) => s.length > 0);

/** A name from a session, safe in a sentence: one line, bounded. @param {string} s @param {number} [max] */
const shown = (s, max = 100) => {
  // eslint-disable-next-line no-control-regex
  const flat = String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/** @param {string} p */
function isDir(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} p */
function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a checkout says of itself, asked of its own git directory with
 * commands that read and run nothing.
 *
 * @param {string} co the checkout
 */
function sessionFacts(co) {
  const env = baseEnv();
  const dir = path.join(co, '.git');
  const head = hex(run(env, ['--git-dir', dir, 'rev-parse', '-q', '--verify', 'HEAD^{commit}']).out.toString('utf8').trim());
  // THE FULL REF, never `--short`: with a tag of the same name git shortens
  // refs/heads/cloud-work to "heads/cloud-work", and a name compared as text
  // would then not be the session's own branch when it is.
  const sym = run(env, ['--git-dir', dir, 'symbolic-ref', '-q', 'HEAD']);
  const full = sym.status === 0 ? sym.out.toString('utf8').trim() : '';
  const ref = full.startsWith('refs/heads/') && full.length <= 300 ? full : null;
  // AS DATA, out of the one file: no include is followed and no `insteadOf`
  // is applied, so what comes back is what the session wrote there.
  const got = run(env, ['config', '--file', path.join(dir, 'config'), '--get', 'remote.origin.url']);
  const origin = got.status === 0 ? got.out.toString('utf8').trim().slice(0, 500) || null : null;
  let state = null;
  if (exists(path.join(dir, 'rebase-merge')) || exists(path.join(dir, 'rebase-apply'))) state = 'rebase';
  else if (exists(path.join(dir, 'MERGE_HEAD'))) state = 'merge';
  else if (exists(path.join(dir, 'CHERRY_PICK_HEAD'))) state = 'cherry-pick';
  return { head, ref, origin, state };
}

/**
 * The checkouts in a workspace: its top, and each directory one down, which is
 * where a session that cloned something put it. A `.git` that is a file or a
 * link is not counted: its objects are somewhere this does not follow.
 *
 * @param {{ root: string }} input
 */
function facts({ root }) {
  if (run(baseEnv(), ['--version']).status !== 0) return { result: 'no-git' };
  /** @type {Array<{ where: string, head: string|null, ref: string|null, origin: string|null }>} */
  const checkouts = [];
  if (isDir(path.join(root, '.git')) && isDir(path.join(root, '.git', 'objects'))) {
    const f = sessionFacts(root);
    checkouts.push({ where: '.', head: f.head, ref: f.ref, origin: f.origin });
  }
  let names = [];
  try {
    names = readdirSync(root).sort();
  } catch {
    return { result: 'no-workspace' };
  }
  for (const name of names.slice(0, 2000)) {
    if (checkouts.length >= 50) break;
    if (!DIR_NAME.test(name) || name === '.git') continue;
    const d = path.join(root, name);
    if (!isDir(d) || !isDir(path.join(d, '.git')) || !isDir(path.join(d, '.git', 'objects'))) continue;
    const f = sessionFacts(d);
    checkouts.push({ where: name, head: f.head, ref: f.ref, origin: f.origin });
  }
  return { result: 'facts', checkouts };
}

/**
 * @typedef {{ root: string, where: string, gitDir: string, branch: string, tip: string|null, haves: string[],
 *   subject: string, maxFile: number, maxStore: number, at: number }} BuildInput
 */

/**
 * Build one checkpoint. Returns the header; for a commit the pack is written
 * to standard output after it by the caller of this.
 *
 * @param {BuildInput} input
 * @returns {Record<string, unknown> & { result: string }}
 */
function build(input) {
  const { root, where, gitDir, branch, haves, subject, maxFile, maxStore, at } = input;
  const tip = input.tip && SHA.test(input.tip) ? input.tip : null;
  if (where !== '.' && !DIR_NAME.test(where)) return { result: 'refused', why: 'no-checkout' };
  const co = where === '.' ? root : path.join(root, where);
  const theirs = path.join(co, '.git');
  if (!isDir(theirs) || !isDir(path.join(theirs, 'objects'))) return { result: 'refused', why: 'no-checkout' };

  const its = sessionFacts(co);
  const { head } = its;
  const answer = { head, ref: its.ref, origin: its.origin, state: its.state };
  // THE SESSION'S OWN BRANCH IS NOT A CHECKPOINT BRANCH: the remote would gain
  // commits the session does not have, and its own next push would be refused.
  if (its.ref === `refs/heads/${branch}`) return { result: 'refused', why: 'same-branch', ...answer };

  // --- the directory this machine owns --------------------------------------
  const plain = baseEnv();
  if (!isDir(path.join(gitDir, 'objects'))) {
    mkdirSync(gitDir, { recursive: true });
    const made = run(plain, ['init', '-q', '--bare', gitDir]);
    if (made.status !== 0) return { result: 'error', text: `git init: ${made.err}` };
  }
  mkdirSync(path.join(gitDir, 'objects', 'info'), { recursive: true });
  mkdirSync(path.join(gitDir, 'info'), { recursive: true });
  writeFileSync(path.join(gitDir, 'objects', 'info', 'alternates'), `${path.join(theirs, 'objects')}\n`);
  // A SHALLOW CLONE'S BOUNDARY, as the list of ids it is. Without it git walks
  // past the last commit the checkout has and fails on the parent it lacks.
  let shallow = '';
  try {
    shallow = readFileSync(path.join(theirs, 'shallow'), 'utf8').split('\n').filter((l) => SHA.test(l)).join('\n');
  } catch { /* not shallow */ }
  if (shallow) writeFileSync(path.join(gitDir, 'shallow'), `${shallow}\n`);
  else rmSync(path.join(gitDir, 'shallow'), { force: true });
  // ITS OWN EXCLUDE FILE, as the patterns they are, so what the session's git
  // ignores this ignores.
  let exclude = '';
  try {
    exclude = readFileSync(path.join(theirs, 'info', 'exclude'), 'utf8').slice(0, 1024 * 1024);
  } catch { /* none */ }
  writeFileSync(path.join(gitDir, 'info', 'exclude'), exclude);

  const iso = new Date(at).toISOString();
  const env = {
    ...plain,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: co,
    GIT_AUTHOR_NAME: 'Fleetwright',
    GIT_AUTHOR_EMAIL: 'fleetwright@localhost',
    GIT_AUTHOR_DATE: iso,
    GIT_COMMITTER_NAME: 'Fleetwright',
    GIT_COMMITTER_EMAIL: 'fleetwright@localhost',
    GIT_COMMITTER_DATE: iso,
  };
  /** @param {string[]} args @param {string|Buffer} [stdin] */
  const git = (args, stdin) => run(env, [...OURS, ...args], { cwd: co, ...(stdin === undefined ? {} : { input: stdin }) });
  /** @param {string[]} args @param {string|Buffer} [stdin] */
  const must = (args, stdin) => {
    const r = git(args, stdin);
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.err.trim().split('\n').pop() || `exit ${r.status}`}`);
    return r.out;
  };
  /** @param {string} a @param {string} b */
  const within = (a, b) => git(['merge-base', '--is-ancestor', a, b]).status === 0;
  /** @param {string} rev */
  const resolve = (rev) => hex(git(['rev-parse', '-q', '--verify', rev]).out.toString('utf8').trim());

  // --- how much this machine already keeps -----------------------------------
  const counted = git(['count-objects', '-v']).out.toString('utf8');
  /** One of `git count-objects -v`'s numbers, by the word in front of it. @param {string} key */
  const num = (key) => {
    const line = counted.split('\n').find((l) => l.startsWith(`${key}: `));
    const n = line ? Number(line.slice(key.length + 2).trim()) : 0;
    return Number.isFinite(n) ? n : 0;
  };
  if (num('count') > 2000) git(['repack', '-d', '-l', '-q']);
  if ((num('size') + num('size-pack')) * 1024 > maxStore) return { result: 'refused', why: 'too-big', store: true, ...answer };

  // --- never over history that is not this session's ------------------------
  // The branch's tip, as GitHub gave it, has to be a commit this session's
  // history holds: an ancestor of its HEAD, or of the last checkpoint this
  // directory made (which is marked BEFORE it is pushed, so a push that landed
  // and was never recorded is still recognised as this session's).
  const made = resolve('refs/fleetwright/made^{commit}');
  if (tip) {
    const have = git(['cat-file', '-e', `${tip}^{commit}`]).status === 0;
    const ours = have && ((made !== null && within(tip, made)) || (head !== null && within(tip, head)));
    if (!ours) return { result: 'refused', why: 'other-history', tip, ...answer };
  }

  // --- the tree ---------------------------------------------------------------
  /** @type {Map<string, { mode: string, sha: string }>} */
  const atHead = new Map();
  if (head) {
    for (const e of nulList(must(['ls-tree', '-r', '-z', head]))) {
      const tab = e.indexOf('\t');
      const [mode, , sha] = e.slice(0, tab).split(' ');
      atHead.set(e.slice(tab + 1), { mode, sha });
    }
  }
  /** @type {Map<string, string>} */
  const staged = new Map();
  for (const e of nulList(must(['ls-files', '-s', '-z']))) {
    const tab = e.indexOf('\t');
    staged.set(e.slice(tab + 1), e.slice(0, tab).split(' ')[0]);
  }
  // WHAT HEAD TRACKS IS TRACKED HERE, ignored or not, as its own index has it.
  /** @type {string[]} */
  const seed = [];
  for (const [p, e] of atHead) if (!staged.has(p)) seed.push(`${e.mode} ${e.sha}\t${p}`);
  if (seed.length) must(['update-index', '-z', '--index-info'], `${seed.join('\0')}\0`);

  const others = nulList(must(['ls-files', '-z', '-o', '--exclude-standard']));
  /** @type {Set<string>} */ const credentials = new Set();
  /** @type {Set<string>} */ const large = new Set();
  /** @type {Set<string>} */ const filtered = new Set();
  /** @type {Set<string>} */ const nested = new Set();
  /** @type {string[]} */
  const ask = [];
  for (const [p, e] of atHead) if (e.mode === '160000') nested.add(p);
  for (const [p, mode] of staged) if (mode === '160000') nested.add(p);
  const candidates = new Set([...atHead.keys(), ...staged.keys()]);
  for (const o of others) {
    if (o.endsWith('/')) nested.add(o.slice(0, -1));
    else candidates.add(o);
  }
  for (const p of candidates) {
    if (nested.has(p)) continue;
    if (credentialLike(p)) {
      credentials.add(p);
      continue;
    }
    let st;
    try {
      st = lstatSync(path.join(co, p));
    } catch {
      continue;
    }
    if (st.isFile() && st.size > maxFile) large.add(p);
    else if (st.isFile()) ask.push(p);
  }
  if (ask.length) {
    const said = nulList(must(['check-attr', '-z', '--stdin', 'filter'], `${ask.join('\0')}\0`));
    for (let i = 0; i + 2 < said.length; i += 3) {
      if (said[i + 2] !== 'unspecified' && said[i + 2] !== 'unset') filtered.add(said[i]);
    }
  }
  const out = [...credentials, ...large, ...filtered, ...nested];
  const spec = ['.', ...out.map((p) => `:(exclude,literal)${p}`)];
  const specFile = path.join(gitDir, 'fleetwright-pathspec');
  writeFileSync(specFile, `${spec.join('\0')}\0`);
  // SOME FILES NOT READABLE IS NOT NO CHECKPOINT: the rest goes, and it is said.
  const added = git(['add', '-A', '--ignore-errors', `--pathspec-from-file=${specFile}`, '--pathspec-file-nul']);
  const unreadable = added.status === 0 ? 0 : (added.err.match(/^error: /gm) || []).length || 1;
  if (added.status !== 0 && /index\.lock|unable to write|fatal:/i.test(added.err)) {
    throw new Error(`git add: ${added.err.trim().split('\n').pop()}`);
  }
  // EACH LEFT-OUT PATH AS HEAD HAS IT, or absent.
  /** @type {string[]} */
  const fix = [];
  for (const p of [...credentials, ...large, ...filtered]) {
    const h = atHead.get(p);
    fix.push(h ? `${h.mode} ${h.sha}\t${p}` : `0 ${ZERO}\t${p}`);
  }
  for (const d of nested) {
    const under = (/** @type {string} */ q) => q === d || q.startsWith(`${d}/`);
    for (const q of staged.keys()) if (under(q) && !atHead.has(q)) fix.push(`0 ${ZERO}\t${q}`);
    for (const [q, h] of atHead) if (under(q)) fix.push(`${h.mode} ${h.sha}\t${q}`);
  }
  if (fix.length) must(['update-index', '-z', '--index-info'], `${fix.join('\0')}\0`);
  const tree = hex(must(['write-tree']).toString('utf8').trim());
  if (!tree) throw new Error('git write-tree gave no tree');

  // --- what to push -------------------------------------------------------------
  const treeOf = (/** @type {string} */ c) => resolve(`${c}^{tree}`);
  const tipHasHead = !head || (tip !== null && within(head, tip));
  if (tip && treeOf(tip) === tree && tipHasHead) return { result: 'unchanged', tip, ...answer };
  if (!tip && !head && tree === EMPTY_TREE) return { result: 'unchanged', tip: null, ...answer };

  const left = {
    credentials: { count: credentials.size, names: [...credentials].slice(0, NAMED).map((p) => shown(p)) },
    large: { count: large.size, names: [...large].slice(0, NAMED).map((p) => shown(p)) },
    filtered: { count: filtered.size, names: [...filtered].slice(0, NAMED).map((p) => shown(p)) },
    nested: { count: nested.size, names: [...nested].slice(0, NAMED).map((p) => shown(p)) },
    unreadable,
  };
  let commit;
  let wip = true;
  if (head && treeOf(head) === tree && (!tip || within(tip, head))) {
    // NOTHING BUT THE SESSION'S OWN COMMITS IS NEW: the branch moves to its
    // HEAD, and no commit is made to say that nothing else changed.
    commit = head;
    wip = false;
  } else {
    /** @type {string[]} */
    let parents = [];
    if (tip && head && within(tip, head)) parents = [head];
    else if (tip) parents = [tip, ...(head && !within(head, tip) ? [head] : [])];
    else if (head) parents = [head];
    const from = !head
      ? 'a checkout with no commits yet'
      : its.ref
        ? `${head.slice(0, 7)} on ${shown(its.ref.slice('refs/heads/'.length), 80)}`
        : `${head.slice(0, 7)}, a detached HEAD`;
    /** @param {string} what @param {{ count: number, names: string[] }} set */
    const line = (what, set) => (set.count
      ? [`${what}: ${set.names.join(', ')}${set.count > set.names.length ? ` and ${set.count - set.names.length} more` : ''}.`]
      : []);
    const message = [
      shown(subject, 200),
      '',
      `Everything in the session's checkout that git does not ignore, as it stood at ${iso}, taken from ${from}.`,
      ...(its.state ? [`The checkout was in the middle of a ${its.state}.`] : []),
      ...line('Left out because the name looks like a credential', left.credentials),
      ...line('Left out because the file is too large', left.large),
      ...line('Left as HEAD has it because a filter rewrites it (Git LFS and the like)', left.filtered),
      ...line('Left out because it is a checkout of its own', left.nested),
      ...(unreadable ? ['Some files could not be read and are not in it.'] : []),
      '',
    ].join('\n');
    commit = hex(must(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p])], message).toString('utf8').trim());
    if (!commit) throw new Error('git commit-tree gave no commit');
  }
  // DESCENT, CHECKED: the new tip has the old one in its history, or nothing
  // is pushed. A raw receive-pack would take a commit that does not.
  if (tip && !within(tip, commit)) return { result: 'refused', why: 'other-history', tip, ...answer };
  must(['update-ref', 'refs/fleetwright/made', commit]);

  // --- the pack: what the new tip reaches that no advertised tip does ---------
  const ids = [...new Set(haves.filter((h) => SHA.test(h)))].slice(0, 20000);
  /** @type {string[]} */
  let known = [];
  if (ids.length) {
    known = must(['cat-file', '--batch-check'], `${ids.join('\n')}\n`).toString('utf8').split('\n')
      .filter((l) => / (commit|tag) \d+$/.test(l)).map((l) => l.slice(0, 40));
  }
  return { result: 'commit', commit, old: tip, tree, wip, left, ...answer, revs: [commit, ...known.map((h) => `^${h}`)], env };
}

function main() {
  /** @type {any} */
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    writeSync(1, `${JSON.stringify({ result: 'error', text: 'no instructions on standard input' })}\n`);
    process.exit(2);
  }
  if (typeof input.deadline === 'number' && Number.isFinite(input.deadline)) deadline = input.deadline;
  try {
    if (input.mode === 'facts') {
      writeSync(1, `${JSON.stringify(facts(input))}\n`);
      return;
    }
    const made = build(input);
    const { revs, env, ...header } = /** @type {any} */ (made);
    writeSync(1, `${JSON.stringify(header)}\n`);
    if (header.result !== 'commit') return;
    const left = deadline - Date.now();
    const pack = spawnSync('git', [...OURS, 'pack-objects', '--revs', '--stdout', '-q', '--thin'], {
      env,
      input: `${revs.join('\n')}\n`,
      stdio: ['pipe', 'inherit', 'pipe'],
      ...(Number.isFinite(left) ? { timeout: Math.max(1, left), killSignal: /** @type {const} */ ('SIGKILL') } : {}),
    });
    // A HEADER THAT PROMISED A PACK AND A PACK THAT FAILED is told apart by
    // this status: the caller pushes nothing unless it is 0.
    if (pack.status !== 0) {
      process.stderr.write(`git pack-objects: ${String(pack.stderr || pack.error?.message || '').slice(0, 500)}\n`);
      process.exit(3);
    }
  } catch (e) {
    writeSync(1, `${JSON.stringify({ result: 'error', text: shown(/** @type {Error} */ (e).message, 300) })}\n`);
    process.exit(1);
  }
}

if (process.argv.slice(1).includes(RUN_WORD)) main();
