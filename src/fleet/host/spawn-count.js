// How many sessions this box has started today under each grant a session
// holds to start sessions (protocol 26, docs/session-trees.md).
//
// THE BOX'S OWN COUNT, BESIDE THE COORDINATOR'S. The coordinator counts a
// grant's children across the whole fleet; this counts the ones that landed
// here, and refuses past what the grant says a day (`spawn.perDay`). Neither
// side trusts the other for its half (spawn.js), so a coordinator that lied
// about its count can start at most `perDay` children a day on this box, and
// no more, whatever it says.
//
// KEYED BY WHO SIGNED THE GRANT AND ITS ID, never by the id alone. An id is
// whatever the phone that made the grant chose, and the coordinator keeps
// grants it has not checked: another person could file a grant of their own
// under somebody else's id and spend that person's count here. The signer is
// the one the box verified (checkDelegation), so the pair is one grant.
//
// KEPT UNTIL THE UTC DAY ENDS, whatever happens to the grant meanwhile. A
// grant withdrawn and filed again under the same id is the same grant, and
// it does not come back with a fresh count; the day rolls at midnight UTC,
// the one moment the coordinator rolls its own (spawn.js utcDay).
//
// ON DISK, so a restart is not a fresh day: `${dir}/spawn-count.json`, 0600,
// in this process's own state directory beside its key, written by rename
// so a box that loses power mid-write has the old count or the new one.
// Read once, at boot; this process is the only writer, and every change is
// one synchronous read-check-write, so two children arriving together cannot
// both take the last one.
//
// CANNOT TELL REFUSES. A file that is there and cannot be read, or a box with
// nowhere to keep it, is not a count of nothing: a child is refused until it
// can be counted, because a count that lapsed when its file did is one a
// coordinator could lapse.

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { utcDay } from '../protocol/spawn.js';

/** The file, in the sidecar's own state directory. */
export const SPAWN_COUNT_FILE = 'spawn-count.json';
/** How many grants one day's count may name. Past it, nothing more is started here that day. */
export const SPAWN_COUNT_MAX_IDS = 256;

/**
 * @typedef {{ ok: true, n: number }
 *   | { ok: false, why: 'cap', n: number }
 *   | { ok: false, why: 'full' }
 *   | { ok: false, why: 'unkept', message: string }} Admitted
 *   `n`, on `ok`, how many this one makes today; on `cap`, how many there were
 */

export class SpawnCount {
  /**
   * @param {{ dir: string|null, now?: () => number }} opts
   */
  constructor({ dir, now = Date.now }) {
    this.file = dir ? path.join(dir, SPAWN_COUNT_FILE) : null;
    this.now = now;
    /** Why the count cannot be kept, or null. @type {string|null} */
    this.problem = this.file ? null : 'this box has no state directory to keep it in';
    /** @type {{ day: string, counts: Record<string, number> }} */
    this.held = { day: utcDay(now()), counts: {} };
    if (this.file) this.#read();
  }

  #read() {
    let text;
    try {
      text = readFileSync(/** @type {string} */ (this.file), 'utf8');
    } catch (e) {
      if (/** @type {any} */ (e)?.code === 'ENOENT') return;
      this.problem = `${this.file} cannot be read: ${/** @type {Error} */ (e).message}`;
      return;
    }
    try {
      const raw = JSON.parse(text);
      if (!raw || typeof raw.day !== 'string' || !raw.counts || typeof raw.counts !== 'object' || Array.isArray(raw.counts)) throw new Error('it is not a count');
      /** @type {Record<string, number>} */
      const counts = {};
      for (const [k, v] of Object.entries(raw.counts)) {
        if (!Number.isSafeInteger(v) || /** @type {number} */ (v) < 0) throw new Error('it holds something that is not a count');
        counts[k] = /** @type {number} */ (v);
      }
      this.held = { day: raw.day, counts };
    } catch (e) {
      this.problem = `${this.file} cannot be read: ${/** @type {Error} */ (e).message}`;
    }
  }

  /** The counts of today, the day rolled over if it ended. */
  #today() {
    const day = utcDay(this.now());
    if (this.held.day !== day) this.held = { day, counts: {} };
    return this.held;
  }

  /**
   * How many children this box has started today under one person's grant.
   *
   * @param {string} person  the grant's signer, as the box verified it
   * @param {string} grantId
   */
  count(person, grantId) {
    return this.#today().counts[key(person, grantId)] ?? 0;
  }

  /**
   * Take one more child under this grant, or say why not: the grant's day is
   * spent (`cap`), today already names as many grants as it may (`full`), or
   * the count cannot be read or written (`unkept`). Counted when taken, and
   * written before this returns: a child that then fails to start has still
   * spent one, as it has at the coordinator.
   *
   * @param {string} person @param {string} grantId @param {number} perDay
   * @returns {Admitted}
   */
  admit(person, grantId, perDay) {
    if (this.problem) return { ok: false, why: 'unkept', message: this.problem };
    const today = this.#today();
    const k = key(person, grantId);
    const n = today.counts[k] ?? 0;
    if (n >= perDay) return { ok: false, why: 'cap', n };
    if (!(k in today.counts) && Object.keys(today.counts).length >= SPAWN_COUNT_MAX_IDS) return { ok: false, why: 'full' };
    const next = { day: today.day, counts: { ...today.counts, [k]: n + 1 } };
    const at = /** @type {string} */ (this.file);
    const tmp = `${at}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
      renameSync(tmp, at);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* nothing to clean up */ }
      return { ok: false, why: 'unkept', message: `${at} could not be written: ${/** @type {Error} */ (e).message}` };
    }
    this.held = next;
    return { ok: true, n: n + 1 };
  }
}

/** One grant: who signed it and its id. A newline is in neither. @param {string} person @param {string} grantId */
function key(person, grantId) {
  return `${String(person).toLowerCase()}\n${grantId}`;
}
