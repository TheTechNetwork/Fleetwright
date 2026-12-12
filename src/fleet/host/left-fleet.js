// A box whose fleet was deleted (protocol 29, `forgetfleet`; CONTRACT-T §6;
// docs/sidecar.md "When its fleet is deleted").
//
// WHAT HAPPENS. Seven days after the operator schedules a fleet's deletion,
// with no admin having cancelled it, the fleet's object sends `forgetfleet`
// to every box still connected, naming the fleet's id, and then forgets
// everything. A box takes it only for the fleet it pinned (fleet-pin.js): a
// coordinator of one fleet cannot tell a box of another that its fleet is
// gone. Then it writes down that its fleet was deleted, here, closes its
// socket, and dials the old address no more than once a day.
//
// WHAT IT DOES NOT DO. Its sessions, its files and every sign-in it keeps
// stay exactly where they are: a deleted fleet is the coordinator's record of
// people and machines going, not this machine's work. Its operator takes it
// apart, or enrols it in another fleet, which deletes this file.
//
// KEPT IN THE SIDECAR'S STATE DIRECTORY, beside its key, as relocation.js
// keeps a move and for its reason: /etc is read-only to the sidecar.
//
//   { "fleet": "<the deleted fleet's id>", "at": <ms> }

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { FLEET_ID_RE } from '../protocol/intents.js';

/** The state file, in the sidecar's own state directory. */
export const LEFT_FILE = 'left.json';

/** How often a box whose fleet was deleted dials its old address: once a day. */
export const LEFT_REDIAL_MS = 24 * 3600_000;

/** @typedef {{ fleet: string, at: number }} Left */

/**
 * The deletion kept in `dir`, or null for none, or one in no shape a box writes.
 *
 * @param {string|null|undefined} dir @returns {Left|null}
 */
export function readLeft(dir) {
  if (!dir) return null;
  try {
    const s = JSON.parse(readFileSync(path.join(dir, LEFT_FILE), 'utf8'));
    return s && typeof s.fleet === 'string' && FLEET_ID_RE.test(s.fleet) && Number.isSafeInteger(s.at) ? { fleet: s.fleet, at: s.at } : null;
  } catch {
    return null;
  }
}

/** @param {string} dir @param {Left} left */
export function writeLeft(dir, left) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LEFT_FILE);
  writeFileSync(`${file}.part`, `${JSON.stringify({ fleet: left.fleet, at: left.at })}\n`, { mode: 0o644 });
  renameSync(`${file}.part`, file);
}

/**
 * Forgotten, as enrolling in a fleet does: the machine is in one again.
 *
 * @param {string|null|undefined} dir @returns {boolean} whether there was one
 */
export function forgetLeft(dir) {
  if (!dir || !readLeft(dir)) return false;
  rmSync(path.join(dir, LEFT_FILE), { force: true });
  return true;
}

/**
 * What health and `fleetwright-sidecar status` say of it.
 *
 * @param {number} at
 */
export function leftText(at) {
  return `This machine's fleet was deleted on ${new Date(at).toISOString().slice(0, 10)}. To join another, enrol it there: fleetwright-sidecar enrol <pin>.`;
}

/** What a box says when the fleet named is not the one it pinned. */
export const WRONG_FLEET_TEXT = 'This machine is in another fleet than the one that was deleted, so it carries on.';
