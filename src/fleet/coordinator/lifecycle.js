// A fleet's life on a coordinator that holds several: made, suspended,
// deleted (CONTRACT-T §6, docs/tenancy.md "A fleet's life").
//
// WHO DOES WHAT (Eli's decisions of 12 December 2026, decision 3):
//
//   - The OPERATOR makes a fleet, naming its first admin; suspends one and
//     lifts it; and schedules a deletion, with or without being asked.
//   - An ADMIN may ask the operator to delete the fleet (a request the
//     operator's list shows), confirm a deletion that is scheduled, which
//     records their consent and changes nothing else, and CANCEL one, any
//     admin, at any time until it happens.
//   - Every admin is told every day, by push and in the app, until the fleet
//     is deleted or the deletion cancelled. Seven days after it was
//     scheduled, with no admin having cancelled, the fleet is deleted. Until
//     then it keeps working.
//
// SUSPENDED IS SAID, NOT HIDDEN. A suspended fleet's object answers
// everything 503 with one sentence, and its machines back off; nothing is
// deleted. It was a plain 404 at the Worker, which told a fleet's people the
// same thing as an address that never existed.
//
// This module is the state and its words, with no storage and no clock of its
// own, so each rule is a test of its own; the object (fleet-do.js) keeps the
// row, `lifecycle`, and runs the alarm that tells and deletes.

/** How long after it is scheduled a fleet is deleted, unless an admin cancels (Decision 3). */
export const DELETION_GRACE_MS = 7 * 24 * 3600_000;

/** How often every admin is told, while a deletion is scheduled. */
export const DELETION_TELL_EVERY_MS = 24 * 3600_000;

/** How long a suspended fleet tells a machine or a phone to wait before asking again, in seconds. */
export const SUSPENDED_RETRY_AFTER_S = 3600;

/** The one sentence a suspended fleet answers everything with. */
export const SUSPENDED_TEXT = 'This fleet is suspended.';

/** And a deleted one's, from the tombstone its object keeps (fleet-do.js). */
export const DELETED_TEXT = 'This fleet was deleted.';

/** What an admin is told who cancels once the deletion has begun. */
export const PURGING_TEXT = 'This fleet is being deleted now, so the deletion can no longer be cancelled.';

/** The most admins whose consent a scheduled deletion records. */
const MAX_CONFIRMED = 64;

/** An address, as people are written everywhere: lower case, one @. */
const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;

/**
 * A day as a person reads it in a sentence: "Thu 14 Jan 2027", in UTC, which
 * is the clock the deletion runs on.
 *
 * @param {number} ms
 */
export function dayOf(ms) {
  const d = new Date(ms);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[d.getUTCDay()]} ${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * The moment as a person reads it in a sentence, "Thu 14 Jan 2027 at 19:00
 * UTC": a push is written once for admins in every time zone, so it names
 * the zone it is in, and each phone shows the same moment in its own.
 *
 * @param {number} ms
 */
export function momentOf(ms) {
  const d = new Date(ms);
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return `${dayOf(ms)} at ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

/**
 * What every admin is told, each day, while a deletion is scheduled.
 *
 * @param {number} purgeAt
 */
export function deletionNotice(purgeAt) {
  return `This fleet will be deleted on ${momentOf(purgeAt)}. Cancel it, or agree to it, under You.`;
}

/**
 * @typedef {{ at: number, by: string }} Request
 *   an admin asking the operator to delete the fleet
 * @typedef {{ at: number, purgeAt: number, by: string, confirmedBy: Array<{ email: string, at: number }>, toldAt: number|null, purgingAt?: number|null }} Deleting
 *   a deletion the operator scheduled: when, when it happens, by which
 *   operator, the admins who confirmed it, when the admins were last told,
 *   and when the purge began, after which nothing cancels it
 * @typedef {{ at: number, by: string, invited?: boolean, minterKept?: boolean }} Made
 * @typedef {{ status: 'active'|'suspended', since: number|null, reason: string|null, requested: Request|null, deleting: Deleting|null, made: Made|null }} Row
 *   `made`: when the operator made this fleet, and who, and whether its first
 *   admin was sent the invitation and the minter took it; null for one that
 *   was not made that way (the legacy fleet, and every fleet in single mode)
 */

/** @param {unknown} v */
const email = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  return EMAIL_RE.test(s) ? s : null;
};

/** @param {unknown} v */
const time = (v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) > 0 ? /** @type {number} */ (v) : null);

/**
 * One fleet's standing: suspended or not, a deletion asked for, a deletion
 * scheduled. Read back from storage as if a stranger wrote it.
 */
export class Lifecycle {
  constructor() {
    /** @type {Row} */
    this.row = { status: 'active', since: null, reason: null, requested: null, deleting: null, made: null };
  }

  /** @param {unknown} kept */
  restore(kept) {
    const k = /** @type {any} */ (kept);
    if (!k || typeof k !== 'object') return;
    const requested = k.requested && time(k.requested.at) && email(k.requested.by)
      ? { at: /** @type {number} */ (time(k.requested.at)), by: /** @type {string} */ (email(k.requested.by)) }
      : null;
    const d = k.deleting;
    const deleting = d && time(d.at) && time(d.purgeAt) && typeof d.by === 'string'
      ? {
          at: /** @type {number} */ (time(d.at)),
          purgeAt: /** @type {number} */ (time(d.purgeAt)),
          by: String(d.by).slice(0, 320),
          confirmedBy: (Array.isArray(d.confirmedBy) ? d.confirmedBy : [])
            .map((/** @type {any} */ c) => ({ email: email(c?.email), at: time(c?.at) }))
            .filter((/** @type {any} */ c) => c.email && c.at)
            .slice(0, MAX_CONFIRMED),
          toldAt: time(d.toldAt),
          purgingAt: time(d.purgingAt),
        }
      : null;
    this.row = {
      status: k.status === 'suspended' ? 'suspended' : 'active',
      since: time(k.since),
      reason: typeof k.reason === 'string' && k.reason ? k.reason.slice(0, 300) : null,
      requested,
      deleting: /** @type {Deleting|null} */ (deleting),
      made: k.made && time(k.made.at) && typeof k.made.by === 'string'
        ? { at: /** @type {number} */ (time(k.made.at)), by: String(k.made.by).slice(0, 320), invited: k.made.invited === true, minterKept: k.made.minterKept === true }
        : null,
    };
  }

  serialise() {
    return structuredClone(this.row);
  }

  /**
   * The operator making this fleet, once. The first admin is invited and the
   * minter told of it only the first time, so asking again changes nothing.
   *
   * @param {string} by @param {number} now
   * @returns {boolean} whether this was the first time
   */
  found(by, now) {
    if (this.row.made) return false;
    this.row.made = { at: now, by: String(by).slice(0, 320), invited: false, minterKept: false };
    return true;
  }

  /** Whether making this fleet left a step undone: the invitation, or the minter's row. */
  get unfinished() {
    const m = this.row.made;
    return Boolean(m && (!m.invited || !m.minterKept));
  }

  get suspended() {
    return this.row.status === 'suspended';
  }

  /**
   * Suspended, or not, as the operator says. Nothing else changes: a
   * deletion scheduled stays scheduled.
   *
   * @param {'active'|'suspended'} status @param {string|null} reason @param {number} now
   * @returns {boolean} whether it changed
   */
  setStatus(status, reason, now) {
    if (this.row.status === status) return false;
    this.row.status = status;
    this.row.since = now;
    this.row.reason = status === 'suspended' && reason ? String(reason).slice(0, 300) : null;
    return true;
  }

  /**
   * An admin asking the operator to delete the fleet, or no longer asking.
   *
   * @param {string|null} by  the admin, or null to withdraw
   * @param {number} now
   */
  request(by, now) {
    const who = by === null ? null : email(by);
    this.row.requested = who ? { at: now, by: who } : null;
  }

  /**
   * The operator scheduling a deletion: seven days from now. Scheduled
   * again, it keeps the first date, so asking twice never moves it later.
   *
   * @param {string} by  the operator's address @param {number} now
   * @returns {Deleting}
   */
  schedule(by, now) {
    if (!this.row.deleting) {
      this.row.deleting = { at: now, purgeAt: now + DELETION_GRACE_MS, by: String(by).slice(0, 320), confirmedBy: [], toldAt: null };
    }
    return this.row.deleting;
  }

  /**
   * A deletion cancelled, by the operator or any admin. The request it came
   * from goes too: whoever asked can ask again.
   *
   * @returns {boolean} whether one was scheduled
   */
  cancel() {
    if (this.purging) return false;
    const was = this.row.deleting !== null;
    this.row.deleting = null;
    this.row.requested = null;
    return was;
  }

  /**
   * An admin saying yes to a scheduled deletion. Consent, recorded; the
   * date does not move.
   *
   * @param {string} by @param {number} now
   * @returns {boolean} whether there was a deletion to confirm
   */
  confirm(by, now) {
    const d = this.row.deleting;
    const who = email(by);
    if (!d || !who) return false;
    if (!d.confirmedBy.some((c) => c.email === who) && d.confirmedBy.length < MAX_CONFIRMED) d.confirmedBy.push({ email: who, at: now });
    return true;
  }

  /**
   * What the alarm owes now: to delete the fleet, to tell its admins again,
   * or nothing.
   *
   * @param {number} now
   * @returns {'purge'|'tell'|null}
   */
  due(now) {
    const d = this.row.deleting;
    if (!d) return null;
    if (now >= d.purgeAt) return 'purge';
    return d.toldAt === null || now - d.toldAt >= DELETION_TELL_EVERY_MS ? 'tell' : null;
  }

  /**
   * The purge begun: written before anything is forgotten, so a cancel
   * that arrives while the machines and the minter are being told is
   * refused in words rather than answered "will not be deleted" over a
   * fleet that is then deleted anyway.
   *
   * @param {number} now
   */
  beginPurge(now) {
    if (this.row.deleting && !this.row.deleting.purgingAt) this.row.deleting.purgingAt = now;
  }

  /** Whether the purge has begun, which nothing cancels. */
  get purging() {
    return Boolean(this.row.deleting?.purgingAt);
  }

  /** @param {number} now */
  told(now) {
    if (this.row.deleting) this.row.deleting.toldAt = now;
  }

  /**
   * What a phone shows (GET /api/tenant/deletion): whether anybody asked,
   * and a deletion scheduled with its date and who said yes.
   */
  view() {
    const d = this.row.deleting;
    return {
      requested: this.row.requested ? { ...this.row.requested } : null,
      deleting: d ? { at: d.at, purgeAt: d.purgeAt, by: d.by, confirmedBy: d.confirmedBy.map((c) => c.email), purging: Boolean(d.purgingAt) } : null,
    };
  }

  /**
   * What the operator's list shows of this (the directory's `seen`): a date
   * and the admins who confirmed, and when an admin asked. Nothing else.
   */
  seen() {
    const d = this.row.deleting;
    return {
      deleting: d ? { purgeAt: d.purgeAt, confirmedBy: d.confirmedBy.map((c) => c.email) } : null,
      deletionRequested: this.row.requested ? { at: this.row.requested.at } : null,
    };
  }
}
