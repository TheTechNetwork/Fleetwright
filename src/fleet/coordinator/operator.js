// The operator, as a fleet sees it: who runs the coordinator that holds
// several fleets, and what that person may do to one (CONTRACT-T §4).
//
// NOT AN ADMIN OF ANYTHING. The operator deploys the Workers and holds the
// Cloudflare account, and from `ops.<domain>` may list the fleets, by counts
// and times only, and name a recovery admin for a fleet that has asked for
// one. Naming one grants the operator nothing: the named person must still
// sign in through a real issuer, as anybody does, and only then is made an
// admin, once. Everything the operator does to a fleet is written into that
// fleet's own record (`opaudit:` rows) and said to its admins' phones, by the
// fleet's object, so a fleet hears it from itself.
//
// THE HONEST LIMIT (§4.6). This is enforced by code the operator deploys, so
// it is a promise kept by the same party it binds. What it buys is that
// nothing happens to a fleet quietly, and that the record of it is the
// fleet's, readable by its admins in its export.

/**
 * The header the Worker puts on a request it makes for the operator, and
 * deletes from every request that arrives from outside (worker.js toObject),
 * so a fleet's object knows the operator is asking and who.
 */
export const OPERATOR_HEADER = 'x-fleetwright-operator';

/** One row per thing the operator did to this fleet, numbered, under this prefix. */
export const OPAUDIT_PREFIX = 'opaudit:';

/** The most rows a fleet keeps, oldest out first (CONTRACT-T §4.4). */
export const MAX_OPAUDIT_ROWS = 5_000;

/** How long a row is kept: 400 days (CONTRACT-T §4.4). */
export const OPAUDIT_RETENTION_MS = 400 * 24 * 3600_000;

/** Rows looked at, oldest first, each time one is written: more than one is added, so the sweep keeps pace. */
export const OPAUDIT_SWEEP = 8;

/**
 * The operators' addresses, from FLEETWRIGHT_OPERATORS: whole addresses only.
 * A domain would make everybody at it an operator, which is never meant.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function operatorsFrom(raw) {
  return String(raw ?? '')
    .split(/[,\s]+/)
    .map((a) => a.trim().toLowerCase())
    .filter((a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a));
}

/**
 * The row key for the `seq`th thing, zero-padded so the rows list oldest first.
 *
 * @param {number} seq
 */
export function auditKey(seq) {
  return `${OPAUDIT_PREFIX}${String(seq).padStart(10, '0')}`;
}

/**
 * Which operator the Worker says is asking, or null when the header is not
 * one it could have written.
 *
 * @param {string|null} value
 * @returns {{ email: string }|null}
 */
export function readOperatorHeader(value) {
  if (typeof value !== 'string') return null;
  try {
    const told = JSON.parse(value);
    const email = typeof told?.email === 'string' ? told.email.trim().toLowerCase() : '';
    return /^[^@\s]+@[^@\s]+$/.test(email) ? { email } : null;
  } catch {
    return null;
  }
}

/**
 * Which of the oldest rows to delete: past the count, or past their age.
 *
 * @param {Array<[string, any]>} oldest the oldest rows, oldest first
 * @param {number} seq the number of the row just written
 * @param {number} now
 * @returns {string[]}
 */
export function auditSweep(oldest, seq, now) {
  const floor = seq - MAX_OPAUDIT_ROWS;
  return oldest
    .filter(([key, row]) => Number(key.slice(OPAUDIT_PREFIX.length)) <= floor || !(Number(row?.at) > now - OPAUDIT_RETENTION_MS))
    .map(([key]) => key);
}
