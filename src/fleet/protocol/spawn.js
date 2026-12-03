// Sessions that start sessions (protocol 26, docs/session-trees.md): the
// numbers, the shapes and the two rules the coordinator, the box and the
// tests must all read the same way.
//
// WHAT IT IS. A person starting a session from New session may let it start
// sessions of its own. The phone signs the start, carrying a new random
// `tree` id, and a SPAWN GRANT: an ordinary delegation (intent-signature.js)
// with one more signed key, `spawn`, that names the tree, how deep it may go,
// how many a day, and in which mode. The session asks its own box over its
// hook socket; the box asks the coordinator; the coordinator checks the tree
// and the grant and starts the child under it, and the box that takes the
// child checks the signature and the grant again.
//
// WHO ENFORCES WHAT, said once here because two sides read these numbers:
// the coordinator holds depth, the fleet-wide daily count and the model; the
// box holds seven days, mode, its own daily count, members and tree scope
// (docs/security.md). Neither trusts the other for its half.
//
// NO IMPORTS BUT engines.js, so the Worker bundles take this file and
// nothing here can come to need the protocol table it is part of.

import { decodeEngines, DEFAULT_ENGINE, ENGINES_PARAM_RE, MAX_ENGINES_LINE } from './engines.js';

/** The protocol a box must speak to start, take or report a session in a tree. */
export const SPAWN_PROTOCOL = 26;
/** What a spawn grant may cover, and nothing else: a child is started, read and stopped. */
export const SPAWN_VERBS = Object.freeze(['start', 'peek', 'stop']);
/** The person's own session is depth 0; its children are 1, theirs 2, and theirs 3. */
export const SPAWN_MAX_DEPTH = 3;
/** The most sessions one grant may start in a UTC day, whatever a phone asked for. */
export const SPAWN_MAX_PER_DAY = 50;
/** What the phones offer for a day's count; 20 is their default. */
export const SPAWN_PER_DAY_CHOICES = Object.freeze([5, 20, 50]);
/** What the phones offer for how long a grant lasts, in days; a day is their default. */
export const SPAWN_DAYS_CHOICES = Object.freeze([1, 7]);
/** The longest a spawn grant may run. Other grants keep their month (DELEGATION_MAX_MS). */
export const SPAWN_GRANT_MAX_MS = 7 * 24 * 60 * 60_000;
/** Live spawn grants one person may keep, an allowance of its own beside the other eight. */
export const MAX_SPAWN_GRANTS_PER_PERSON = 8;
/** A tree's id, which a phone makes: 24 random base64url characters, held to 16..64. */
export const TREE_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** The session a child was started by, as `<hostId>/<session name>`. */
export const TREE_PARENT_RE = /^[A-Za-z0-9._:-]{1,128}\/[A-Za-z0-9._-]{1,128}$/;

const MODES = Object.freeze(['safe', 'dangerous']);
const SPAWN_KEYS = Object.freeze(['depth', 'engines', 'mode', 'perDay', 'tree']);

/**
 * @typedef {{ tree: string, depth: number, perDay: number, mode: 'safe'|'dangerous', engines: string }} Spawn
 *   `engines`, SIGNED: the engines line the phone read from GET /api/spawning
 *   when it signed, `""` for none set, which is Claude Code alone. Nothing a
 *   child runs may be outside it, whatever anybody sets later: without it, a
 *   coordinator holding the grant chose the engines, a paid API key among
 *   them (B2 security review). Required: a grant from before it has none to
 *   be held to, and is refused rather than read as allowing any.
 */

/**
 * A grant's `spawn`, if it is in the one shape it takes, else null.
 *
 * NO OTHER KEYS. The object is in the bytes a phone signs, and a box rebuilds
 * them from what this returns: a key dropped here would leave a signature
 * checked over something that is not what arrived. So a `spawn` with
 * anything more is not one at all, and the grant carrying it is refused.
 *
 * @param {unknown} raw
 * @returns {Spawn|null}
 */
export function spawnShape(raw) {
  const s = /** @type {any} */ (raw);
  if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
  const keys = Object.keys(s);
  if (keys.length !== SPAWN_KEYS.length || keys.some((k) => !SPAWN_KEYS.includes(k))) return null;
  if (typeof s.tree !== 'string' || !TREE_ID_RE.test(s.tree)) return null;
  if (!Number.isSafeInteger(s.depth) || s.depth < 1 || s.depth > SPAWN_MAX_DEPTH) return null;
  if (!Number.isSafeInteger(s.perDay) || s.perDay < 1 || s.perDay > SPAWN_MAX_PER_DAY) return null;
  if (!MODES.includes(s.mode)) return null;
  if (typeof s.engines !== 'string' || !signedEngines(s.engines)) return null;
  return { tree: s.tree, depth: s.depth, perDay: s.perDay, mode: s.mode, engines: s.engines };
}

/**
 * What a grant's signed line allows, as a list: `""` is Claude Code alone
 * with the model it picks, anything else an engines line as a member's is
 * written, held to the same checks. Null for a line that is neither.
 *
 * @param {unknown} line
 * @returns {Array<{ engine: string, model?: string }>|null}
 */
export function signedEngines(line) {
  if (line === '') return [{ engine: DEFAULT_ENGINE }];
  if (typeof line !== 'string' || line.length > MAX_ENGINES_LINE || !ENGINES_PARAM_RE.test(line)) return null;
  const read = decodeEngines(line);
  return read.ok ? read.engines : null;
}

/**
 * Whether every engine in a list is one a grant's signed line names, with
 * the model it names where it names one. A list of none (`null`) is Claude
 * Code with the model it picks. What a start carries is checked by this at
 * the box (delegationGap), and what the coordinator writes is cut to it
 * (childEngines), so neither side can run a child outside what was signed.
 *
 * @param {Array<{ engine: string, model?: string }>|null} engines
 * @param {string} line  the grant's `spawn.engines`
 */
export function insideGrant(engines, line) {
  const signed = signedEngines(line);
  if (!signed) return false;
  return (engines ?? [{ engine: DEFAULT_ENGINE }]).every((e) => signed.some((g) => g.engine === e.engine && (!g.model || g.model === e.model)));
}

/**
 * The UTC day a time falls on, `YYYY-MM-DD`: what a day's count is kept by,
 * on the coordinator and on every box alike, so "after midnight UTC" means
 * one moment everywhere.
 *
 * @param {number} t  epoch ms
 */
export function utcDay(t) {
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Which setting decides what a child runs on, for a child that lands on one
 * machine (owner's answer to Q2, ENGINES-BC 2.10).
 *
 * THE MACHINE'S OWN, WHERE IT IS SET, because a box's own settings narrow
 * what the fleet says and narrowing wins (decision 2). Otherwise the
 * fleet's, which may itself be unset (null).
 *
 * CANNOT TELL IS NOT "NOT SET" (C-5). A machine that did not say, or said it
 * cannot read its own setting, reports null, and a child is never placed
 * there: `{ ok: false }`. Only `""` means its admins left it to the fleet.
 *
 * @param {{ machine: unknown, fleet: string|null }} args
 *   `machine`, the box's `spawnEngines` as reported: a line, `""`, or null/absent
 * @returns {{ ok: true, setting: string|null } | { ok: false }}
 */
export function spawnSettingFor({ machine, fleet }) {
  if (typeof machine !== 'string') return { ok: false };
  if (machine !== '') return { ok: true, setting: machine };
  return { ok: true, setting: typeof fleet === 'string' && fleet ? fleet : null };
}

/**
 * What a child runs on, under the setting that applies to it (spawnSettingFor).
 * ONE RULE, run by the coordinator before it sends and by the box on arrival
 * when its own setting is set, so the two cannot come to disagree.
 *
 *   own child (the root named no member): `memberEngines` is null, and the
 *     answer is the setting's list when one is set, else null: Claude Code on
 *     the model it picks.
 *   member child: `memberEngines` is the member's list (its default, alone,
 *     when its record names none). With no setting it is that list as it is.
 *     With one, it keeps only the engines the setting names, in the member's
 *     order, each with the setting's model; nothing left is `{ ok: false }`.
 *
 * A setting that does not read as an engines line is no engine at all, and
 * is `{ ok: false }`: a child is never run on a guess at what an admin meant.
 *
 * AND THEN INSIDE WHAT THE GRANT SIGNED (`grant`, its `spawn.engines`), when
 * given: only the engines its line names, in the order above, each with the
 * line's model where it names one. Nothing left is `{ ok: false }`. So a
 * setting changed after the grant was signed narrows a child and never
 * widens one, and nobody holding the grant can put it on another engine.
 *
 * @param {{ memberEngines: Array<{ engine: string, model?: string }>|null, setting: string|null, grant?: string }} args
 * @returns {{ ok: true, engines: Array<{ engine: string, model?: string }>|null } | { ok: false }}
 */
export function childEngines({ memberEngines, setting, grant }) {
  const set = typeof setting === 'string' && setting ? decodeEngines(setting) : null;
  if (set && !set.ok) return { ok: false };
  const named = set && set.ok ? set.engines : null;
  /** @type {Array<{ engine: string, model?: string }>|null} */
  let engines = named;
  if (memberEngines !== null) {
    if (!named) engines = memberEngines;
    else {
      engines = [];
      for (const e of memberEngines) {
        const theirs = named.find((n) => n.engine === e.engine);
        if (theirs) engines.push(theirs.model ? { engine: e.engine, model: theirs.model } : { engine: e.engine });
      }
      if (!engines.length) return { ok: false };
    }
  }
  if (grant === undefined) return { ok: true, engines };
  const signed = signedEngines(grant);
  if (!signed) return { ok: false };
  /** @type {Array<{ engine: string, model?: string }>} */
  const kept = [];
  for (const e of engines ?? [{ engine: DEFAULT_ENGINE }]) {
    const allowed = signed.find((g) => g.engine === e.engine);
    if (!allowed) continue;
    const model = allowed.model ?? e.model;
    kept.push(model ? { engine: e.engine, model } : { engine: e.engine });
  }
  if (!kept.length) return { ok: false };
  // Claude Code with the model it picks, as it was before the grant was read.
  if (engines === null && kept.length === 1 && kept[0].engine === DEFAULT_ENGINE && !kept[0].model) return { ok: true, engines: null };
  return { ok: true, engines: kept };
}
