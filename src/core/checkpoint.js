// Checkpoint commits: a session's checkout, committed and pushed to a branch
// of its own on an interval.
//
// Asked for as: "Add an optional checkpoint setting on start (e.g. checkpoint:
// { every: 15m, branch: "cloud-work" }). The host commits any changes in the
// session's git workdir as a WIP commit and pushes that branch on that
// interval, separately from the archive snapshot. Never push to main or the
// default branch."
//
// NOT THE ARCHIVE. The archive (archive.js) is the session itself, its
// console, its conversation and a patch, kept in the private repository its
// owner linked for that. A checkpoint is the WORK, as commits, in the
// repository the work belongs to, on the branch the start named. Different
// repository, different credential scope, different record fields; they share
// who the credential belongs to (ownerToken) and the rule that nothing here
// ever throws.
//
// ONE PASS, in this order, and each step can end it with a sentence:
//
//   1. WHICH CHECKOUT. The workspace is empty at start, so the first pass that
//      finds a checkout PINS it: the repository its `origin` names
//      (github.com only) and where it is. Every later pass goes to that
//      repository and nowhere else, and a checkout whose origin has changed
//      is refused. A session cannot aim its checkpoints somewhere new by
//      rewriting a remote.
//   2. WHOSE CREDENTIAL. The session owner's, for that repository, exactly as
//      the archive gets it. On a runner it is for the one repository, an hour.
//   3. WHAT THE REPOSITORY IS, ASKED NOW. Its default branch and whether it is
//      private, from GitHub, with that credential. Refused: the default
//      branch; a default that could not be read (never guessed); a public
//      repository unless this start was signed to allow one.
//   4. WHAT IT HOLDS, as a push sees it (git-receive.js). An empty repository
//      is refused: the first branch pushed to one becomes its default.
//   5. THE BUILD (checkpoint-build.js): a commit and a pack, made by a process
//      with no network and no credential, in a git directory of this
//      machine's own. Nothing of the session's is written, and none of its
//      configuration is run.
//   6. THE UPLOAD, by this process, never forced.
//
// WHERE THE BUILD RUNS. Contained sessions: a throwaway container over the
// workspace volume, read-only, with no network, no capabilities and the
// session's own user namespace, plus one volume of this machine's
// (`ckpt-<name>`) that no session ever mounts. Uncontained ones (a runner, a
// Mac): a child of the hub with an environment of four names. Either way the
// token is never on a command line, in an environment, in a file or in a
// container: it rides in the headers of this process's own requests.
//
// NEVER THROWS. Every outcome is written on the session's record so `list`
// and the phones can say what happened: `null` is nothing known yet, never
// "nothing wrong".

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_RE } from '../fleet/protocol/intents.js';
import { CHECKPOINT_BRANCH_RE, CHECKPOINT_MINUTES, CHECKPOINT_WAITING } from '../fleet/protocol/checkpoint.js';
import { ownerToken } from './archive.js';
import { advertisedRefs, pushPack, oneLine, ZERO_ID } from './git-receive.js';
import { hasSession } from './tmux.js';
import { sandboxNames, workspaceExists, podmanAvailable } from './podman.js';
import { sessionImage } from './sandbox-variant.js';
import { usernsArgs } from './sandbox-userns.js';
import { log } from '../log.js';

/** A file over this is left out of a checkpoint, and said. GitHub refuses 100MB. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** A push over this is not made, rather than half made. */
export const MAX_PACK_BYTES = 100 * 1024 * 1024;
/** What one pass is given, start to finish. */
export const PASS_MS = 3 * 60_000;
/** The most this machine keeps of one session's checkpoints before it stops taking them. */
export const MAX_STORE_BYTES = 2 * 1024 * 1024 * 1024;

const GITHUB_TIMEOUT_MS = 30_000;
/** Room for the build's first line ahead of the pack. */
const HEADER_MAX = 64 * 1024;
/** The word that tells checkpoint-build.js it was run. */
const RUN_WORD = 'fleetwright-checkpoint-build';
/**
 * The directories a build looks for `git` and `node` in, inside a container.
 * The session image's own PATH has `/work/.tools/bin` ahead of `/usr/bin`, so
 * that a tool a session installs wins over the system's; a `git` a session
 * put there must not be the one that builds its checkpoint.
 */
const SYSTEM_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const MB = (/** @type {number} */ b) => `${Math.round(b / 1048576)}MB`;

/** checkpoint-build.js, as the text `node -e` is given. Read once. */
let buildText = '';
function buildScript() {
  if (!buildText) buildText = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'checkpoint-build.js'), 'utf8');
  return buildText;
}

/**
 * Whether this machine can take checkpoints at all, for its own report
 * (`checkpoints` in its facts): a reason from CHECKPOINT_HOST_WHY when not,
 * and null when it could not be worked out, which is cannot tell and is
 * reported as nothing (C-5). Worked out once: what a machine has installed
 * does not change under a running hub, and this is read on every look at
 * the hub's state.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ platform?: string, hasGit?: () => boolean }} [given]  what the machine is, when the caller knows better than this process
 * @returns {{ checkpoints: boolean|null, checkpointsWhy: string|null }}
 */
export function checkpointsFact(cfg, given) {
  if (!given) {
    const had = facts.get(cfg);
    if (had) return had;
  }
  const { platform = process.platform, hasGit = gitOnPath } = given ?? {};
  /** @type {{ checkpoints: boolean|null, checkpointsWhy: string|null }} */
  let fact;
  try {
    // A WINDOWS RUNNER IS GIVEN NO REPOSITORY TOKENS (docs/runner-central.md),
    // so there is nobody to push as.
    if (platform === 'win32') fact = { checkpoints: false, checkpointsWhy: 'windows' };
    // A contained session's build runs in its own image, which has git.
    else if (contained(cfg)) fact = { checkpoints: true, checkpointsWhy: null };
    else fact = hasGit() ? { checkpoints: true, checkpointsWhy: null } : { checkpoints: false, checkpointsWhy: 'no-git' };
  } catch {
    fact = { checkpoints: null, checkpointsWhy: null };
  }
  if (!given && fact.checkpoints !== null) facts.set(cfg, fact);
  return fact;
}

/** @type {WeakMap<object, { checkpoints: boolean|null, checkpointsWhy: string|null }>} */
const facts = new WeakMap();

/** @type {boolean|null} */
let gitSeen = null;
function gitOnPath() {
  if (gitSeen === null) gitSeen = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
  return gitSeen;
}

/** Whether this machine's sessions run in containers. @param {import('../config.js').Config} cfg */
function contained(cfg) {
  return Boolean(cfg.sandbox) && typeof cfg.podmanBin === 'string' && cfg.podmanBin !== '' && podmanAvailable(cfg);
}

/**
 * `owner/repo` on github.com, from a remote's URL in any of the forms git
 * takes, or what it is instead. The URL is a session's text: it is parsed,
 * never passed on, and a user or token in it is dropped here.
 *
 * @param {string|null|undefined} origin
 * @returns {{ kind: 'github', repo: string } | { kind: 'other' } | { kind: 'none' }}
 */
export function githubRepoOf(origin) {
  const s = String(origin ?? '').trim();
  if (!s) return { kind: 'none' };
  let pathPart = null;
  // git@github.com:owner/repo(.git), the form with no scheme.
  const scp = /^(?:[A-Za-z0-9._-]+@)?github\.com:(?!\/)(.+)$/i.exec(s);
  if (scp) pathPart = scp[1];
  else {
    try {
      const u = new URL(s);
      if (['https:', 'http:', 'ssh:', 'git:'].includes(u.protocol) && u.hostname.toLowerCase() === 'github.com') pathPart = u.pathname;
    } catch { /* not a URL */ }
  }
  if (pathPart === null) return { kind: 'other' };
  const repo = pathPart.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  return REPO_RE.test(repo) ? { kind: 'github', repo } : { kind: 'other' };
}

/**
 * Run checkpoint-build.js over a session's workspace, with `input` on its
 * standard input, and collect what it prints: bounded in time and size.
 *
 * @param {import('../config.js').Config} cfg @param {import('./registry.js').SessionRecord} rec
 * @param {Record<string, unknown>} input  everything but where the workspace and this machine's directory are
 * @param {{ timeoutMs: number, cap: number }} opts
 * @returns {Promise<{ status: number, stdout: Buffer, stderr: string, timedOut: boolean, over: boolean } | { missing: string }>}
 */
function runBuild(cfg, rec, input, { timeoutMs, cap }) {
  /** @type {string} */ let bin;
  /** @type {string[]} */ let args;
  /** @type {Record<string, string>|undefined} */ let env;
  /** @type {Record<string, unknown>} */ let where;
  const tail = ['--input-type=module', '-e', buildScript(), RUN_WORD];
  if (contained(cfg)) {
    // THE VOLUME MUST ALREADY EXIST: `-v name:/work` creates one that does not
    // (files.js), and a checkpoint must never be what makes a workspace.
    if (!workspaceExists(cfg, rec.name)) return Promise.resolve({ missing: 'it has no workspace volume' });
    const names = sandboxNames(rec.name);
    bin = cfg.podmanBin;
    args = [
      'run', '--rm', '-i', ...usernsArgs(cfg),
      // The session's files, never writable from here; and this machine's own
      // directory for the session, which no session mounts.
      '-v', `${names.work}:/work:ro`,
      '-v', `${names.checkpoint}:/ckpt`,
      '--network', 'none',
      '--cap-drop=all',
      '--security-opt', 'no-new-privileges',
      '--pids-limit', '256',
      '--env', `PATH=${SYSTEM_PATH}`,
      '--env', 'HOME=/nonexistent',
      '--workdir', '/',
      // NOT THE IMAGE'S ENTRYPOINT, which is tini and then
      // sandbox/entrypoint.sh: that prepares a session, writing git's global
      // configuration under $HOME with `set -e`, and HOME here is
      // /nonexistent. It ended every build before node ran, so every pass
      // on every contained box said "could not lock config file
      // /nonexistent/.gitconfig" and pushed nothing. It is the session's
      // setup, which a build runs none of. tini stays first, as for the
      // other helpers run in the session image (session-port.js dialArgv),
      // and runs node directly. Named as one program with its arguments after
      // the image, not as the JSON list dialArgv gives: docker takes
      // --entrypoint as a single path, and CI runs this under docker too
      // (ci.yml, sandbox.yml).
      '--entrypoint', '/usr/bin/tini',
      sessionImage(cfg),
      '--', 'node', ...tail,
    ];
    where = { root: '/work', gitDir: '/ckpt/git' };
  } else {
    if (!rec.cwd) return Promise.resolve({ missing: 'its working directory is gone' });
    let root;
    try {
      root = realpathSync(rec.cwd);
    } catch {
      return Promise.resolve({ missing: 'its working directory is gone' });
    }
    const dir = path.join(cfg.stateDir, 'checkpoints');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    bin = process.execPath;
    args = tail;
    // AN ENVIRONMENT OF ITS OWN, not the hub's: the hub's holds this machine's
    // tokens, and git reads a dozen GIT_* names from whatever it is given.
    env = { PATH: process.env.PATH || SYSTEM_PATH, HOME: '/nonexistent' };
    where = { root, gitDir: path.join(dir, `${rec.name}.git`) };
  }
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const out = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let over = false;
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true, ...(env ? { env, cwd: '/' } : {}) });
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    /** @param {number} status */
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out), stderr, timedOut, over });
    };
    // THE BUILD ENDS ITSELF at the deadline it is given; this is for one that
    // did not.
    const timer = setTimeout(() => { timedOut = true; kill(); finish(1); }, timeoutMs + 10_000);
    timer.unref?.();
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > cap) {
        over = true;
        kill();
        return finish(1);
      }
      out.push(d);
    });
    child.stderr.on('data', (d) => { if (stderr.length < 4096) stderr += d; });
    child.on('error', (e) => { stderr += e.message; finish(1); });
    child.on('close', (code) => finish(code === null ? 1 : code));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ...input, ...where, deadline: Date.now() + timeoutMs }));
  });
}

/**
 * Remove what this machine keeps for a session's checkpoints, when the
 * session's own volumes go. Best effort; it holds nothing that is not on
 * GitHub or in the workspace.
 *
 * @param {import('../config.js').Config} cfg @param {string} name
 */
export function forgetCheckpoints(cfg, name) {
  try {
    rmSync(path.join(cfg.stateDir, 'checkpoints', `${name}.git`), { recursive: true, force: true });
  } catch { /* best effort */ }
}

/**
 * The build's first line, and the bytes after it.
 * @param {Buffer} out
 * @returns {{ header: any, rest: Buffer }}
 */
function splitHeader(out) {
  const nl = out.indexOf(10);
  if (nl === -1 || nl > HEADER_MAX) return { header: null, rest: out };
  try {
    const header = JSON.parse(out.subarray(0, nl).toString('utf8'));
    return { header: header && typeof header === 'object' ? header : null, rest: out.subarray(nl + 1) };
  } catch {
    return { header: null, rest: out };
  }
}

/**
 * @typedef {{ where: string, head: string|null, ref: string|null, origin: string|null }} Checkout
 */

/**
 * Which checkout a pass is of. The one already pinned, where it was; before
 * that the top of the workspace, else the one whose origin is the repository
 * the start's task named, else the only one there is. Several with nothing to
 * choose by is said, never guessed.
 *
 * @param {Checkout[]} checkouts
 * @param {{ repo: string|null, where: string|null }} pin
 * @returns {{ ok: true, checkout: Checkout } | { ok: false, why: string, names?: string[] }}
 */
export function chooseCheckout(checkouts, pin) {
  if (!checkouts.length) return { ok: false, why: CHECKPOINT_WAITING };
  const repoOf = (/** @type {Checkout} */ c) => {
    const r = githubRepoOf(c.origin);
    return r.kind === 'github' ? r.repo.toLowerCase() : null;
  };
  if (pin.where) {
    const there = checkouts.find((c) => c.where === pin.where);
    if (there) return { ok: true, checkout: there };
  }
  if (pin.repo) {
    const same = checkouts.filter((c) => repoOf(c) === pin.repo?.toLowerCase());
    if (same.length === 1) return { ok: true, checkout: same[0] };
    if (pin.where) return { ok: false, why: CHECKPOINT_WAITING };
  }
  const top = checkouts.find((c) => c.where === '.');
  if (top) return { ok: true, checkout: top };
  if (checkouts.length === 1) return { ok: true, checkout: checkouts[0] };
  return { ok: false, why: 'several-checkouts', names: checkouts.map((c) => c.where) };
}

/** "3 that look like credentials (.env, deploy.pem and 1 more)" @param {number} n @param {string[]} names @param {string} what */
function counted(n, names, what) {
  const more = n - names.length;
  return `${n} ${what} (${names.map((s) => oneLine(s, 60)).join(', ')}${more > 0 ? ` and ${more} more` : ''})`;
}

/**
 * What a checkpoint left out, as the end of its sentence; empty when nothing.
 * @param {any} left the build's own count
 */
function leftOutText(left) {
  /** @type {string[]} */
  const parts = [];
  /** @param {string} key @param {string} what */
  const add = (key, what) => {
    const set = left?.[key];
    const n = Number(set?.count) || 0;
    if (n > 0) parts.push(counted(n, Array.isArray(set.names) ? set.names.map(String) : [], what));
  };
  add('credentials', 'that look like credentials');
  add('large', `over ${MB(MAX_FILE_BYTES)}`);
  add('filtered', 'that a filter rewrites, left as HEAD has them');
  add('nested', 'that are checkouts of their own');
  const unreadable = Number(left?.unreadable) > 0 ? ' Some files could not be read and are not in it.' : '';
  return `${parts.length ? ` Left out: ${parts.join('; ')}.` : ''}${unreadable}`;
}

/** Sessions with a pass under way, and the promise that settles when it ends. */
/** @type {Map<string, Promise<unknown>>} */
const passing = new Map();

/** The reasons a pass gives way to one already under way instead of waiting for it. */
const YIELDING = new Set(['interval', 'pause']);

/**
 * Checkpoint one session now, and write the outcome on its record.
 * NEVER THROWS. A session started without a checkpoint branch is skipped.
 *
 * `deadline`, when given, is the moment the pass must be over by whatever
 * `budgetMs` says: a pass that waited for one under way does not start a
 * whole budget of its own after it.
 *
 * @param {{ cfg: import('../config.js').Config, registry: import('./registry.js').Registry, name: string,
 *   reason: string, fetchImpl?: typeof globalThis.fetch, now?: () => number, broker?: string, budgetMs?: number,
 *   deadline?: number }} args
 * @returns {Promise<{ ok: boolean|null, text: string, skipped?: boolean, why?: string|null }>}
 */
export async function checkpointSession({ cfg, registry, name, reason, fetchImpl = fetch, now = () => Date.now(), broker, budgetMs = PASS_MS, deadline = Infinity }) {
  const rec = registry.get(name);
  const branch = rec?.checkpointBranch;
  if (!rec || typeof branch !== 'string' || !branch) return { ok: true, skipped: true, text: '' };
  // ONE PASS PER SESSION AT A TIME, as the archive has it: an interval's pass
  // gives way to one under way, and a stop waits, because the stop is the last
  // chance and must not be the one dropped.
  while (passing.has(name)) {
    if (YIELDING.has(reason)) return { ok: true, skipped: true, text: 'already being checkpointed' };
    await passing.get(name);
  }
  /** @type {() => void} */
  let done = () => {};
  passing.set(name, new Promise((resolve) => { done = () => resolve(undefined); }));
  try {
    return await checkpointOnce({ cfg, registry, rec, name, branch, fetchImpl, now, broker, budgetMs, deadline });
  } catch (e) {
    log.warn(`checkpoint: ${name}: a pass failed`, e);
    return { ok: false, why: 'could-not-read', text: 'The checkpoint could not be taken.' };
  } finally {
    passing.delete(name);
    done();
  }
}

/**
 * @param {{ cfg: import('../config.js').Config, registry: import('./registry.js').Registry,
 *   rec: import('./registry.js').SessionRecord, name: string, branch: string,
 *   fetchImpl: typeof globalThis.fetch, now: () => number, broker?: string, budgetMs: number, deadline: number }} args
 * @returns {Promise<{ ok: boolean|null, text: string, why?: string|null }>}
 */
async function checkpointOnce({ cfg, registry, rec, name, branch, fetchImpl, now, broker, budgetMs, deadline }) {
  const at = now();
  const until = Math.min(Date.now() + budgetMs, deadline);
  const r = rec;
  /**
   * @param {boolean|null} ok @param {string|null} why @param {string} text @param {string} [commit]
   * @returns {{ ok: boolean|null, text: string, why: string|null }}
   */
  const note = (ok, why, text, commit) => {
    registry.upsert(name, {
      checkpointAt: at,
      checkpointOk: ok,
      checkpointWhy: why,
      checkpointText: text,
      ...(commit ? { checkpointPushedAt: at, checkpointCommit: commit } : {}),
    });
    if (ok === false) log.warn(`checkpoint: ${name}: ${text}`);
    else log.info(`checkpoint: ${name}: ${text}`);
    return { ok, text, why };
  };
  /** @param {string} why @param {string} text */
  const refused = (why, text) => note(false, why, text);

  // THE NAME AGAIN, HERE, whatever was checked before it got this far.
  if (!CHECKPOINT_BRANCH_RE.test(branch)) return refused('default-branch', `${oneLine(branch, 40)} is not a branch a checkpoint goes to, so nothing was pushed.`);
  const fact = checkpointsFact(cfg);
  if (fact.checkpoints === false) {
    return refused('could-not-read', fact.checkpointsWhy === 'windows'
      ? 'A Windows machine is given no repository tokens yet, so it cannot push checkpoints.'
      : 'git is not installed on this machine, so it cannot push checkpoints.');
  }

  // 1. WHICH CHECKOUT.
  const seen = await runBuild(cfg, rec, { mode: 'facts' }, { timeoutMs: Math.min(60_000, Math.max(1000, until - Date.now())), cap: 1024 * 1024 });
  if ('missing' in seen) return note(null, CHECKPOINT_WAITING, `Nothing to checkpoint yet: ${seen.missing}.`);
  const found = splitHeader(seen.stdout).header;
  if (seen.status !== 0 || found?.result !== 'facts' || !Array.isArray(found.checkouts)) {
    if (found?.result === 'no-git') return refused('could-not-read', 'git is not installed where this session runs, so it cannot be checkpointed.');
    if (seen.timedOut || (found?.result === 'error' && found.text === 'too-slow')) return refused('too-slow', tooSlow(budgetMs));
    return refused('could-not-read', `The session's workspace could not be read (${oneLine(seen.stderr || `exit ${seen.status}`, 160)}), so nothing was pushed.`);
  }
  /** @type {Checkout[]} */
  const checkouts = found.checkouts
    .filter((/** @type {any} */ c) => c && typeof c.where === 'string')
    .map((/** @type {any} */ c) => ({
      where: c.where,
      head: typeof c.head === 'string' ? c.head : null,
      ref: typeof c.ref === 'string' ? c.ref : null,
      origin: typeof c.origin === 'string' ? c.origin : null,
    }));
  const pinned = typeof r.checkpointRepo === 'string' && REPO_RE.test(r.checkpointRepo) ? r.checkpointRepo : null;
  const chosen = chooseCheckout(checkouts, { repo: pinned, where: typeof r.checkpointWhere === 'string' ? r.checkpointWhere : null });
  if (!chosen.ok) {
    if (chosen.why === CHECKPOINT_WAITING) {
      return note(null, CHECKPOINT_WAITING, pinned
        ? `Nothing to checkpoint: the checkout of ${pinned} is not in the session's workspace.`
        : 'Nothing to checkpoint yet: the session has not cloned a repository into its workspace.');
    }
    const names = (chosen.names || []).slice(0, 6).map((n) => oneLine(n, 40)).join(', ');
    return refused('several-checkouts', `The workspace holds several checkouts (${names}) and nothing says which one to checkpoint, so none was pushed. A checkpoint follows one repository.`);
  }
  const co = chosen.checkout;
  const origin = githubRepoOf(co.origin);
  if (origin.kind === 'none') return refused('no-origin', 'The session\'s checkout has no origin, so there is nowhere on GitHub to push its checkpoints.');
  if (origin.kind === 'other') return refused('not-github', 'The origin of the session\'s checkout is not a github.com repository, so its checkpoints cannot be pushed.');
  // THE PIN. A different origin after it is refused; nothing is pushed to
  // wherever it now says, and nothing more to where it said before.
  if (pinned && origin.repo.toLowerCase() !== pinned.toLowerCase()) {
    return refused('origin-changed', `This session's checkpoints go to ${pinned}, and its checkout's origin now names ${origin.repo}, so nothing was pushed.`);
  }
  const repo = pinned ?? origin.repo;
  if (!pinned || !r.checkpointWhere) registry.upsert(name, { checkpointRepo: repo, checkpointWhere: co.where });
  // As the full ref, so a tag of the same name does not hide it (checkpoint-build.js).
  if (co.ref === `refs/heads/${branch}`) return refused('same-branch', `${branch} is the branch this session is working on. A checkpoint goes to a branch of its own.`);
  // THIS MACHINE'S OWN STATE IS NEVER IN A CHECKPOINT. An uncontained
  // session's directory is the machine owner's to choose (files-direct.js);
  // were it one that holds the state directory, every credential here would
  // be a file in the checkout.
  if (!contained(cfg) && holdsState(cfg, rec.cwd, co.where)) {
    return refused('could-not-read', 'The session\'s checkout holds this machine\'s own Fleetwright files, so it is not checkpointed.');
  }

  // 2. WHOSE CREDENTIAL.
  const cred = await ownerToken(cfg, rec.createdBy, repo, broker === undefined ? {} : { broker });
  if (cred.token === null) return refused('no-credential', `Not pushed to ${repo}: ${cred.why}.`);
  const { token } = cred;

  // 3. WHAT THE REPOSITORY IS, ASKED NOW.
  /** @type {any} */
  let about = null;
  let status = 0;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'fleetwright' },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    status = res.status;
    about = res.ok ? await res.json() : null;
  } catch (e) {
    return refused('unreachable', `Could not reach GitHub: ${oneLine(/** @type {Error} */ (e).message, 120)}`);
  }
  if (status === 401) return refused('no-credential', `GitHub rejected the credential for ${repo} (401). Reconnect GitHub.`);
  const fallback = typeof about?.default_branch === 'string' ? about.default_branch : '';
  if (!fallback) {
    return refused('default-unknown', `GitHub would not say which branch of ${repo} is its default (${status}), so nothing was pushed: a checkpoint never goes there on a guess.`);
  }
  if (fallback.toLowerCase() === branch.toLowerCase()) {
    return refused('default-branch', `${branch} is the default branch of ${repo}. A checkpoint never goes to the default branch, so nothing was pushed.`);
  }
  const isPublic = about.private !== true;
  if (isPublic && r.checkpointPublic !== true) {
    return refused('public', `${repo} is public, and this session was not started with “Allow a public repository”, so nothing was pushed: anyone can read what is pushed there.`);
  }
  if (about.permissions && about.permissions.push === false) {
    return refused('read-only', `The credential this machine has for ${repo} can read it and not push.`);
  }

  // 4. WHAT IT HOLDS.
  const adv = await advertisedRefs({ repo, token, fetchImpl });
  if (!adv.ok) return refused(adv.why, adv.text);
  if (adv.empty) {
    return refused('empty-repository', `${repo} has no branches yet, and the first branch pushed to an empty repository becomes its default. Nothing was pushed.`);
  }
  const ref = `refs/heads/${branch}`;
  const tip = adv.refs.get(ref) ?? null;

  // 5. THE BUILD.
  const title = oneLine(String(rec.title || name).replace(/[[\]()<>*_`|\\#!]/g, ''), 80) || name;
  const left = until - Date.now();
  if (left < 2000) return refused('too-slow', tooSlow(budgetMs));
  const built = await runBuild(cfg, rec, {
    mode: 'build',
    where: co.where,
    branch,
    tip,
    haves: adv.haves,
    subject: `WIP checkpoint: ${title} on ${cfg.hostname}, ${new Date(at).toISOString()}`,
    maxFile: MAX_FILE_BYTES,
    maxStore: MAX_STORE_BYTES,
    at,
  }, { timeoutMs: left, cap: MAX_PACK_BYTES + HEADER_MAX });
  if ('missing' in built) return note(null, CHECKPOINT_WAITING, `Nothing to checkpoint: ${built.missing}.`);
  if (built.over) return refused('too-big', `The checkpoint is over the ${MB(MAX_PACK_BYTES)} a push carries, so none of it was pushed rather than half.`);
  if (built.timedOut) return refused('too-slow', tooSlow(budgetMs));
  const { header, rest: pack } = splitHeader(built.stdout);
  if (!header || typeof header.result !== 'string') {
    return refused('could-not-read', `The session's checkout could not be read (${oneLine(built.stderr || `exit ${built.status}`, 160)}), so nothing was pushed.`);
  }
  if (header.result === 'error') {
    if (header.text === 'too-slow') return refused('too-slow', tooSlow(budgetMs));
    return refused('could-not-read', `The session's checkout could not be read (${oneLine(String(header.text || ''), 160)}), so nothing was pushed.`);
  }
  if (header.result === 'refused' && header.why === CHECKPOINT_WAITING) {
    return note(null, CHECKPOINT_WAITING, 'Nothing to checkpoint: the checkout is no longer where it was.');
  }
  // THE ORIGIN AS THE BUILD ITSELF FOUND IT, a moment after the look above.
  const still = githubRepoOf(header.origin);
  if (still.kind !== 'github' || still.repo.toLowerCase() !== repo.toLowerCase()) {
    return refused('origin-changed', `This session's checkpoints go to ${repo}, and its checkout's origin no longer names it, so nothing was pushed.`);
  }
  if (header.result === 'refused') {
    if (header.why === 'same-branch') return refused('same-branch', `${branch} is the branch this session is working on. A checkpoint goes to a branch of its own.`);
    if (header.why === 'other-history') {
      return refused('other-history', `${branch} in ${repo} holds commits that are not this session's (it is at ${String(tip || '').slice(0, 7)}), so nothing was pushed over them.`);
    }
    if (header.why === 'too-big') return refused('too-big', `This machine's own copy of the session's checkpoints has grown past ${MB(MAX_STORE_BYTES)}, so no more are taken.`);
    return refused('could-not-read', 'The session\'s checkout could not be read, so nothing was pushed.');
  }
  if (header.result === 'unchanged') {
    return note(true, null, tip ? `Nothing had changed since the last checkpoint on ${branch}.` : 'Nothing to checkpoint yet: the checkout has no files.');
  }
  const commit = typeof header.commit === 'string' && /^[0-9a-f]{40}$/.test(header.commit) ? header.commit : null;
  if (header.result !== 'commit' || built.status !== 0 || !commit || (header.old ?? null) !== tip || pack.length < 12) {
    return refused('could-not-read', `The checkpoint could not be built (${oneLine(built.stderr || `exit ${built.status}`, 160)}), so nothing was pushed.`);
  }

  // 6. THE UPLOAD. `old` is the tip the build was made on; the server moves
  // the branch only from there.
  const remaining = until - Date.now();
  if (remaining < 1000) return refused('too-slow', tooSlow(budgetMs));
  const pushed = await pushPack({ repo, token, ref, old: tip ?? ZERO_ID, tip: commit, pack, caps: adv.caps, fetchImpl, timeoutMs: remaining });
  if (!pushed.ok) return refused(pushed.why, pushed.text);
  const open = isPublic ? ', which is public: anyone can read it' : '';
  return note(true, null, `Pushed a checkpoint to ${branch} in ${repo} (${commit.slice(0, 7)})${open}.${leftOutText(header.left)}`, commit);
}

/** @param {number} budgetMs */
function tooSlow(budgetMs) {
  const span = budgetMs >= 60_000 ? `${Math.round(budgetMs / 60_000)} minutes` : `${Math.round(budgetMs / 1000)} seconds`;
  return `Reading the checkout took longer than the ${span} a checkpoint is given, so nothing was pushed.`;
}

/**
 * Whether a checkout on this machine has the hub's own state or secrets
 * inside it.
 *
 * @param {import('../config.js').Config} cfg @param {string} cwd @param {string} where
 */
function holdsState(cfg, cwd, where) {
  let co;
  try {
    co = realpathSync(where === '.' ? cwd : path.join(cwd, where));
  } catch {
    return false;
  }
  for (const dir of [cfg.stateDir, /** @type {any} */ (cfg).secretsDir]) {
    if (!dir) continue;
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      continue;
    }
    if (real === co || real.startsWith(co + path.sep)) return true;
  }
  return false;
}

/** One minute's pass over the machine at a time: a slow GitHub must not stack them. */
let sweeping = false;

/**
 * Checkpoint every running session whose interval has passed, one after
 * another. Called once a minute; a session is due `checkpointEvery` minutes
 * after it started or was last tried.
 *
 * With `all`, every running session that has a checkpoint branch, whatever
 * its interval: the last pass when a runner's hub is told to stop. That one
 * is never dropped for a minute's pass under way, because it is the last
 * chance; each session's pass waits on the one already taking it
 * (checkpointSession), so the two never overlap on a session. And the
 * sessions are taken side by side, inside the one `budgetMs` between them, so
 * every session gets the window and not only the first.
 *
 * @param {{ cfg: import('../config.js').Config, registry: import('./registry.js').Registry, reason?: string, all?: boolean,
 *   now?: () => number, fetchImpl?: typeof globalThis.fetch, budgetMs?: number }} args
 * @returns {Promise<number>} how many sessions were tried
 */
export async function checkpointRunning({ cfg, registry, reason = 'interval', all = false, now = () => Date.now(), fetchImpl, budgetMs }) {
  const running = () => registry.list().filter((rec) => rec.status === 'running' && rec.checkpointBranch && hasSession(rec.name));
  const extra = fetchImpl ? { fetchImpl } : {};
  if (all) {
    const budget = budgetMs || PASS_MS;
    const deadline = Date.now() + budget;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    try {
      const names = running().map((rec) => rec.name);
      const passes = Promise.allSettled(names.map((name) => checkpointSession({ cfg, registry, name, reason, now, budgetMs: budget, deadline, ...extra })));
      // A pass that does not end by the deadline (a GitHub that never answers)
      // is left behind rather than waited for.
      await Promise.race([passes, new Promise((resolve) => { timer = setTimeout(resolve, budget); })]);
      return names.length;
    } catch (e) {
      log.warn('checkpoint: the last pass over the machine failed', e);
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }
  if (sweeping) return 0;
  sweeping = true;
  try {
    let tried = 0;
    for (const rec of running()) {
      const every = rec.checkpointEvery ?? CHECKPOINT_MINUTES.default;
      const since = Math.max(Number(rec.checkpointAt) || 0, Number(rec.createdAt) || 0);
      if (now() - since < every * 60_000) continue;
      tried++;
      await checkpointSession({ cfg, registry, name: rec.name, reason, now, ...extra, ...(budgetMs ? { budgetMs } : {}) });
    }
    return tried;
  } catch (e) {
    log.warn('checkpoint: a pass over the machine failed', e);
    return 0;
  } finally {
    sweeping = false;
  }
}
