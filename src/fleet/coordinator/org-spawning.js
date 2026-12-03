// What sessions started by sessions run on, as a fleet admin set it, and what
// the fleet keeps of each tree to hold it to its grant: the `/api/spawning`
// routes and the `spawning` record (docs/session-trees.md).
//
// THE SETTING (decision 6, the owner's answer to Q2). An engines line in the
// form a member's travels in, or null for none: a child of a person's own
// session then runs on Claude Code with the model it picks, and a member's
// child on the member's own list. A machine's admins may set their own on the
// machine (`boxengines.spawnEngines`), which wins for children that land
// there (spawn.js, spawnSettingFor). This one is the coordinator's word
// alone, which is why the box applies its own itself and never this.
//
// THE COUNTS AND THE ROOTS. How many children each live grant has started
// this UTC day, across the fleet (the box keeps its own besides), and where
// each tree's first session is, as its start's reply said: what You ›
// Delegations names the grant by. Both hold only live spawn grants' ids and
// trees and are swept when one goes, so they are bounded by the delegation
// store, which is bounded already (delegations.js); MAX_SPAWN_ROWS holds a
// record that comes back from storage to that as well.
//
// ONE VALUE, under `spawning`. NEVER THROWS. Every refusal is a code and a
// sentence.

import { decodeEngines, encodeEngines, enginesWords } from '../protocol/engines.js';
import { TREE_ID_RE, TREE_PARENT_RE, utcDay } from '../protocol/spawn.js';
import { oneLine } from '../../core/text.js';

/** The key the record is stored under. */
export const SPAWNING_KEY = 'spawning';
/**
 * The most rows `counts` or `roots` keeps. Far above what the delegation
 * store's own bound lets live at once (a spawn grant is some 300 bytes of its
 * 100 kB), so it is reached only by a record that did not come from here.
 */
export const MAX_SPAWN_ROWS = 512;

const GRANT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** @param {string} code @param {string} text */
const refuse = (code, text) => /** @type {const} */ ({ ok: false, error: { code }, text });

/**
 * What the phones show of the setting (U14), and what the routes answer with.
 *
 * @param {string|null} engines
 */
export function spawningText(engines) {
  const read = engines ? decodeEngines(engines) : null;
  if (read?.ok) return `Sessions started by sessions run on ${enginesWords(read.engines)}.`;
  return 'No admin has set this, so sessions started by sessions run on Claude Code with the model it picks.';
}

export class OrgSpawning {
  /** @param {{ now?: () => number }} [opts] */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** @type {{ engines: string|null, updatedBy: string|null, updatedAt: number }} */
    this.setting = { engines: null, updatedBy: null, updatedAt: 0 };
    /** The UTC day `counts` is for. */
    this.day = utcDay(now());
    /** @type {Map<string, number>} grant id → children started under it today */
    this.counts = new Map();
    /** @type {Map<string, { hostId: string, name: string }>} tree → its first session */
    this.roots = new Map();
    this.dirty = false;
  }

  /** A new UTC day empties the counts. */
  #roll() {
    const day = utcDay(this.now());
    if (day === this.day) return;
    this.day = day;
    this.counts.clear();
    this.dirty = true;
  }

  /**
   * An admin's change. Null is "use the default".
   *
   * @param {{ email?: string|null, admin?: boolean }|null} who
   * @param {unknown} input  `{ engines: string|null }`
   */
  set(who, input) {
    if (who && !who.admin) return refuse('not_admin', 'What sessions started by sessions run on is set by an admin. Anybody can read it.');
    const raw = /** @type {any} */ (input)?.engines;
    /** @type {string|null} */
    let engines = null;
    if (raw !== null) {
      // In the member form and held to its rules (C13), read back as the
      // one canonical line a child's start carries. Anything but a line or
      // null, a body without the field included, is no engines named.
      const read = decodeEngines(raw);
      if (!read.ok) return refuse('bad_engines', read.text);
      engines = encodeEngines(read.engines);
    }
    this.setting = { engines, updatedBy: who?.email || 'an admin', updatedAt: this.now() };
    this.dirty = true;
    return { ok: true, ...this.read() };
  }

  /** What GET answers, and what a PUT answers with once it is done. */
  read() {
    return { engines: this.setting.engines, updatedBy: this.setting.updatedBy, updatedAt: this.setting.updatedAt, text: spawningText(this.setting.engines) };
  }

  /** @param {string} grantId */
  count(grantId) {
    this.#roll();
    return this.counts.get(grantId) ?? 0;
  }

  /**
   * One more child under this grant today, if that is within `perDay`.
   * Checked and counted in one step, so two asks at once cannot both take the
   * last one.
   *
   * @param {string} grantId @param {number} perDay
   */
  admit(grantId, perDay) {
    this.#roll();
    const n = this.counts.get(grantId) ?? 0;
    if (n >= perDay) return false;
    this.counts.set(grantId, n + 1);
    this.dirty = true;
    return true;
  }

  /**
   * Where a tree's first session is, from its start's reply. A display field
   * only: nothing is allowed or refused by it.
   *
   * @param {string} tree @param {string} hostId @param {string} name
   */
  noteRoot(tree, hostId, name) {
    if (!TREE_ID_RE.test(tree) || !TREE_PARENT_RE.test(`${hostId}/${name}`)) return;
    if (!this.roots.has(tree) && this.roots.size >= MAX_SPAWN_ROWS) return;
    this.roots.set(tree, { hostId, name });
    this.dirty = true;
  }

  /** @param {string} tree */
  rootOf(tree) {
    return this.roots.get(tree) ?? null;
  }

  /**
   * Keep only what live grants own (Delegations#liveSpawns).
   *
   * @param {Array<{ id: string, tree: string }>} live
   */
  sweep(live) {
    this.#roll();
    const ids = new Set(live.map((g) => g.id));
    const trees = new Set(live.map((g) => g.tree));
    for (const id of [...this.counts.keys()]) if (!ids.has(id)) { this.counts.delete(id); this.dirty = true; }
    for (const tree of [...this.roots.keys()]) if (!trees.has(tree)) { this.roots.delete(tree); this.dirty = true; }
  }

  /** Whether anything changed since this was last asked, and forget that it did. */
  takeChange() {
    const was = this.dirty;
    this.dirty = false;
    return was;
  }

  serialise() {
    return {
      setting: { ...this.setting },
      day: this.day,
      counts: Object.fromEntries(this.counts),
      roots: Object.fromEntries([...this.roots].map(([tree, r]) => [tree, { ...r }])),
    };
  }

  /**
   * Back from storage, checked as if a stranger wrote it. A setting that does
   * not read is none; a count from another day is none.
   *
   * @param {unknown} saved
   */
  restore(saved) {
    const s = /** @type {any} */ (saved);
    if (!s || typeof s !== 'object') return;
    const raw = s.setting?.engines;
    const read = typeof raw === 'string' ? decodeEngines(raw) : null;
    this.setting = {
      engines: read?.ok ? encodeEngines(read.engines) : null,
      updatedBy: typeof s.setting?.updatedBy === 'string' ? oneLine(s.setting.updatedBy, 200) : null,
      updatedAt: Number.isSafeInteger(s.setting?.updatedAt) && s.setting.updatedAt > 0 ? s.setting.updatedAt : 0,
    };
    this.counts.clear();
    this.roots.clear();
    if (s.day === utcDay(this.now()) && s.counts && typeof s.counts === 'object') {
      for (const [id, n] of Object.entries(s.counts).slice(0, MAX_SPAWN_ROWS)) {
        if (GRANT_ID_RE.test(id) && Number.isSafeInteger(n) && /** @type {number} */ (n) > 0) this.counts.set(id, /** @type {number} */ (n));
      }
    }
    this.day = utcDay(this.now());
    if (s.roots && typeof s.roots === 'object') {
      for (const [tree, r] of Object.entries(s.roots).slice(0, MAX_SPAWN_ROWS)) {
        const at = /** @type {any} */ (r);
        if (typeof at?.hostId === 'string' && typeof at?.name === 'string') this.noteRoot(tree, at.hostId, at.name);
      }
    }
    this.dirty = false;
  }
}

/** What each refusal answers with. Anything not here is a 400. */
const STATUS = Object.freeze({ not_admin: 403 });

/**
 * The `/api/spawning` routes, for both coordinators.
 *
 *   GET /api/spawning   { ok, engines, updatedBy, updatedAt, text }, anybody signed in
 *   PUT /api/spawning   { engines: string|null }, an admin
 *
 * Returns null for a path that is not one of these.
 *
 * @param {{ spawningFor: Function, setSpawning: Function }} core
 * @param {string} method @param {string} pathname
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {() => Promise<any>} readBody
 * @returns {Promise<{ status: number, body: any }|null>}
 */
export async function spawningRoute(core, method, pathname, requester, readBody) {
  if (pathname !== '/api/spawning') return null;
  if (method === 'GET') return { status: 200, body: core.spawningFor(requester) };
  if (method !== 'PUT') return { status: 405, body: { ok: false, error: 'method not allowed' } };
  const answer = core.setSpawning(requester, await readBody());
  return { status: answer.ok ? 200 : (STATUS[/** @type {keyof typeof STATUS} */ (answer.error?.code)] ?? 400), body: answer };
}
