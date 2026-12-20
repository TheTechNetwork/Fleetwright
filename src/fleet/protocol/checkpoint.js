// Checkpoint commits: the words every end shares (protocol 35).
//
// A session started with a checkpoint branch has its checkout committed and
// pushed to that branch on an interval, by the machine it runs on
// (src/core/checkpoint.js). This file is what the fleet, a machine and the
// tools that take words all agree on: which branch names are taken at all,
// how long an interval may be, what a machine may say went wrong, and what
// the fleet holds a machine's report to.
//
// THREE SIGNED PARAMETERS ON `start`, all flat, because a parameter is one
// scalar and a device signs every one of them (intent-signature.js):
//
//   checkpointBranch   the branch. Naming it is what turns checkpoints on.
//   checkpointEvery    whole minutes between them, 15 when absent.
//   checkpointPublic   `yes` lets them go to a public repository. Absent or
//                      `no`, a public repository is refused when the push
//                      would be made, because a checkpoint carries files
//                      nobody chose to publish and a branch there is
//                      readable by anyone the moment it lands.
//
// Signed, so neither the fleet nor a session can turn any of them on for a
// start a person signed without them: the machine rebuilds what was signed
// from what it was sent, and a parameter that was added fails the signature.
//
// NO `node:` IMPORTS. The fleet's side runs in a Worker.

/** The first protocol whose machines take a checkpoint setting on `start`. */
export const CHECKPOINT_PROTOCOL = 35;

/**
 * Minutes between checkpoints. Five at the least, because each one starts a
 * container, walks the checkout and pushes; 240 at the most, because a
 * temporary machine lives 350 minutes and a longer interval could pass its
 * whole life with a phone saying checkpoints are on.
 */
export const CHECKPOINT_MINUTES = Object.freeze({ min: 5, max: 240, default: 15 });

/** Characters in a checkpoint branch's name. */
export const CHECKPOINT_BRANCH_MAX = 100;

/**
 * A branch a checkpoint may go to, as the whole of the value.
 *
 * Refused by the name alone, at whichever end reads it first: `main`,
 * `master`, `HEAD` and `gh-pages` in any case (a push to `gh-pages` publishes
 * a website); anything that is not a plain branch name to git (`..`, `//`, a
 * part starting with a dot, a trailing `/` or `.`, `.lock` ending a part,
 * `refs/` in front); and anything that could be read as a flag or a path by
 * a command line, because it starts with a letter or a digit and holds only
 * letters, digits, `.`, `_`, `-` and `/`.
 *
 * The repository's own default branch is not a name this can know. The
 * machine asks GitHub for it before every push (src/core/checkpoint.js).
 */
export const CHECKPOINT_BRANCH_RE =
  /^(?!(?:main|master|head|gh-pages)$)(?!refs\/)(?!.*(?:\.\.|\/\/|\/\.|\.lock(?:\/|$)))(?!.*[/.]$)[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/i;

/** How a refusal names that shape. */
export const CHECKPOINT_BRANCH_SHAPE = 'a branch of its own, like cloud-work (not main, master, HEAD or gh-pages)';

/**
 * Minutes, from the words a person or a tool wrote: `15`, `15m`, `15 minutes`,
 * `1h`, `2 hours`. Null for anything else, including a fraction: the wire
 * carries whole minutes, so there is one spelling to sign.
 *
 * @param {unknown} said
 * @returns {number|null}
 */
export function minutesOf(said) {
  if (typeof said === 'number') return Number.isInteger(said) ? said : null;
  if (typeof said !== 'string') return null;
  const m = /^\s*(\d{1,4})\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?\s*$/i.exec(said);
  if (!m) return null;
  const n = Number(m[1]);
  return /^h/i.test(m[2] || '') ? n * 60 : n;
}

/**
 * The setting as a person or a tool writes it, `{ branch, every, public }`,
 * made into the three parameters the wire carries, or a sentence saying what
 * is wrong with it. `every` takes minutesOf's words; `public` is true or
 * false. Where words come in: the MCP tool's `checkpoint`, and a machine's
 * own `/new --checkpoint-…`.
 *
 * @param {unknown} setting
 * @returns {{ ok: true, params: { checkpointBranch: string, checkpointEvery?: number, checkpointPublic?: 'yes' } } | { ok: false, text: string }}
 */
export function checkpointFromWords(setting) {
  const shape = 'A checkpoint is written { branch: "cloud-work", every: "15m" }, with public: true to allow a public repository.';
  if (!setting || typeof setting !== 'object' || Array.isArray(setting)) return { ok: false, text: shape };
  const { branch, every, public: open, ...rest } = /** @type {Record<string, unknown>} */ (setting);
  const extra = Object.keys(rest);
  if (extra.length) return { ok: false, text: `A checkpoint takes branch, every and public, and not ${extra.slice(0, 3).join(', ')}. ${shape}` };
  if (typeof branch !== 'string' || !branch.trim()) return { ok: false, text: `A checkpoint needs a branch to push to. ${shape}` };
  /** @type {{ checkpointBranch: string, checkpointEvery?: number, checkpointPublic?: 'yes' }} */
  const params = { checkpointBranch: branch.trim() };
  if (every !== undefined && every !== null) {
    const minutes = minutesOf(every);
    if (minutes === null) return { ok: false, text: `A checkpoint's \`every\` is minutes or hours, like "15m" or "1h". Checkpoints are between ${CHECKPOINT_MINUTES.min} and ${CHECKPOINT_MINUTES.max} minutes apart.` };
    params.checkpointEvery = minutes;
  }
  if (open === true || open === 'yes') params.checkpointPublic = 'yes';
  else if (!(open === undefined || open === null || open === false || open === 'no')) return { ok: false, text: 'A checkpoint\'s `public` is true or false.' };
  const wrong = checkpointProblem(params);
  return wrong ? { ok: false, text: wrong } : { ok: true, params };
}

/**
 * What is wrong with a start's checkpoint setting, in words, or null. Asked
 * before a machine is chosen, and again by the machine itself.
 *
 * @param {{ checkpointBranch?: unknown, checkpointEvery?: unknown, checkpointPublic?: unknown, taskBranch?: unknown }} params
 * @returns {string|null}
 */
export function checkpointProblem(params) {
  const { checkpointBranch: branch, checkpointEvery: every, checkpointPublic: pub } = params;
  const has = (/** @type {unknown} */ v) => v !== undefined && v !== null && v !== '';
  if (!has(branch)) {
    if (has(every)) return 'A checkpoint interval needs a branch to push to. Name one with checkpointBranch, or leave the interval out.';
    if (has(pub)) return 'Allowing a public repository says where checkpoints may go, and this start names no checkpoint branch. Name one with checkpointBranch, or leave checkpointPublic out.';
    return null;
  }
  if (typeof branch !== 'string' || branch.length > CHECKPOINT_BRANCH_MAX || !CHECKPOINT_BRANCH_RE.test(branch)) {
    const name = typeof branch === 'string' ? branch.slice(0, 40) : 'that';
    if (typeof branch === 'string' && /^(main|master|head|gh-pages)$/i.test(branch)) {
      return `${name} is not a branch a checkpoint goes to. Checkpoints never go to main, master, gh-pages or a repository's default branch; name a branch of its own, like cloud-work.`;
    }
    return `“${name}” is not a branch name a checkpoint can use. Name ${CHECKPOINT_BRANCH_SHAPE}.`;
  }
  if (has(params.taskBranch) && params.taskBranch === branch) {
    return `${branch} is the branch this task is worked on. A checkpoint goes to a branch of its own, so the session's own pushes of its branch are never refused.`;
  }
  if (has(every)) {
    const n = /** @type {number} */ (every);
    if (!Number.isInteger(n) || n < CHECKPOINT_MINUTES.min || n > CHECKPOINT_MINUTES.max) {
      return `Checkpoints are between ${CHECKPOINT_MINUTES.min} and ${CHECKPOINT_MINUTES.max} minutes apart.`;
    }
  }
  if (has(pub) && pub !== 'yes' && pub !== 'no') return 'checkpointPublic is yes or no.';
  return null;
}

/**
 * Why a checkpoint was not pushed: every code a machine may give, whether a
 * person has to do something about it, and the fleet's own words for it. An
 * event carries the code and never the machine's sentence (the rule
 * `session.engine` set: a string from a machine is not put on somebody's lock
 * screen), so these words are the fleet's.
 *
 * `act`: nothing will change until a person does something, so it is said the
 * first time. The rest can pass by themselves and are said the second time in
 * a row.
 */
export const CHECKPOINT_WHY = Object.freeze({
  'several-checkouts': { act: true, says: 'its workspace holds several checkouts and nothing says which one to push' },
  'no-origin': { act: true, says: 'its checkout has no origin on GitHub' },
  'not-github': { act: true, says: 'its checkout’s origin is not on github.com' },
  'no-credential': { act: true, says: 'the machine has no GitHub sign-in to push as the session’s owner' },
  'read-only': { act: true, says: 'the machine’s GitHub credential can read the repository and not push to it' },
  public: { act: true, says: 'the repository is public, and the session was not started to allow that' },
  'default-branch': { act: true, says: 'the branch is the repository’s default branch' },
  'empty-repository': { act: true, says: 'the repository has no branches yet, and the first one pushed would become its default' },
  'same-branch': { act: true, says: 'the branch is the one the session itself is working on' },
  'other-history': { act: true, says: 'the branch holds commits that are not this session’s' },
  'origin-changed': { act: true, says: 'the checkout’s origin is no longer the repository its checkpoints go to' },
  'too-big': { act: true, says: 'the checkpoint is too large to push' },
  'default-unknown': { act: false, says: 'GitHub would not say which branch is the repository’s default' },
  'too-slow': { act: false, says: 'reading the checkout takes longer than a checkpoint is given' },
  rejected: { act: false, says: 'GitHub refused the push' },
  unreachable: { act: false, says: 'GitHub could not be reached' },
  'could-not-read': { act: false, says: 'the checkout could not be read' },
});

/**
 * Not a failure: the session has not cloned anything yet. Carried on a
 * session's record like the codes above, and never an event.
 */
export const CHECKPOINT_WAITING = 'no-checkout';

/** Why a machine cannot take checkpoints at all, as it reports it. */
export const CHECKPOINT_HOST_WHY = Object.freeze({
  'no-git': 'git is not installed on this machine, so it cannot push checkpoints.',
  windows: 'A Windows machine is given no repository tokens yet, so it cannot push checkpoints.',
});

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const TEXT_MAX = 600;

/** A machine's sentence, held to one bounded line of printable text. @param {unknown} v */
function sentence(v) {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const flat = v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat ? flat.slice(0, TEXT_MAX) : null;
}

/** @param {unknown} v */
const time = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1e14 ? Math.floor(v) : null);

/**
 * A session's checkpoint state as a machine reported it, held to its shape:
 * every field a known type within its bounds or null, and nothing else kept.
 * `null` is "nothing said", which a phone shows as nothing rather than as a
 * state. A session with no checkpoint branch has none of it.
 *
 * @param {any} s a session, as a machine's list gave it
 * @returns {{ checkpointBranch: string, checkpointEvery: number, checkpointPublic: boolean, checkpointRepo: string|null,
 *   checkpointAt: number|null, checkpointOk: boolean|null, checkpointPushedAt: number|null, checkpointCommit: string|null,
 *   checkpointWhy: string|null, checkpointText: string|null } | null}
 */
export function checkpointSession(s) {
  const branch = s?.checkpointBranch;
  if (typeof branch !== 'string' || branch.length > CHECKPOINT_BRANCH_MAX || !CHECKPOINT_BRANCH_RE.test(branch)) return null;
  const every = s.checkpointEvery;
  const why = s.checkpointWhy;
  return {
    checkpointBranch: branch,
    checkpointEvery: Number.isInteger(every) && every >= CHECKPOINT_MINUTES.min && every <= CHECKPOINT_MINUTES.max ? every : CHECKPOINT_MINUTES.default,
    checkpointPublic: s.checkpointPublic === true,
    checkpointRepo: typeof s.checkpointRepo === 'string' && REPO.test(s.checkpointRepo) ? s.checkpointRepo : null,
    checkpointAt: time(s.checkpointAt),
    checkpointOk: typeof s.checkpointOk === 'boolean' ? s.checkpointOk : null,
    checkpointPushedAt: time(s.checkpointPushedAt),
    checkpointCommit: typeof s.checkpointCommit === 'string' && COMMIT.test(s.checkpointCommit) ? s.checkpointCommit : null,
    checkpointWhy: typeof why === 'string' && (why === CHECKPOINT_WAITING || Object.hasOwn(CHECKPOINT_WHY, why)) ? why : null,
    checkpointText: sentence(s.checkpointText),
  };
}

/**
 * Whether a machine takes checkpoints, as it reported it: `true`, `false`
 * with a reason from CHECKPOINT_HOST_WHY, or null when it did not say. A
 * machine that did not say is never offered one (C-5: absent is unknown).
 *
 * @param {any} health
 * @returns {{ checkpoints: boolean|null, checkpointsWhy: string|null }}
 */
export function checkpointHost(health) {
  const c = health?.checkpoints;
  if (c === true) return { checkpoints: true, checkpointsWhy: null };
  if (c !== false) return { checkpoints: null, checkpointsWhy: null };
  const why = health.checkpointsWhy;
  return { checkpoints: false, checkpointsWhy: typeof why === 'string' && Object.hasOwn(CHECKPOINT_HOST_WHY, why) ? why : null };
}
