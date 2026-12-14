// A box whose fleet was deleted (protocol 29, `forgetfleet`; CONTRACT-T §6;
// docs/sidecar.md "When its fleet is deleted").
//
// WHAT HAPPENS. Seven days after the operator schedules a fleet's deletion,
// with no admin having cancelled it, the fleet's object sends `forgetfleet`
// to every box still connected, naming the fleet's id, and then forgets
// everything. A box takes it only for the fleet it pinned (fleet-pin.js): a
// coordinator of one fleet cannot tell a box of another that its fleet is
// gone. A box that pins its admins, enforces signatures, or keeps its
// minter's key takes it only with the minter's signed farewell, its word
// that it was asked to forget the fleet (protocol/forget-fleet.js; the rule
// is sidecar.js #forgetFleet). Then it writes down that its fleet was
// deleted, here, closes its socket, and dials the old address no more than
// once a day.
//
// WHAT IT DOES NOT DO. Its sessions, its files and every sign-in it keeps
// stay exactly where they are: a deleted fleet is the coordinator's record of
// people and machines going, not this machine's work. Its operator takes it
// apart, or enrols it in another fleet, which deletes this file; and a
// config frame from the fleet it pinned, which is a fleet that is not
// deleted after all, deletes it too.
//
// KEPT IN THE SIDECAR'S STATE DIRECTORY, beside its key, as relocation.js
// keeps a move and for its reason: /etc is read-only to the sidecar.
//
//   { "fleet": "<the deleted fleet's id>", "at": <ms> }

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { FLEET_ID_RE } from '../protocol/intents.js';
import { FLEET_FILE } from './fleet-pin.js';
import { effectiveCoordinatorUrl, forgetRelocation, readRelocation } from './relocation.js';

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
 * Is enrolling now joining another fleet? When this box's fleet was deleted,
 * or when the address it enrols at is not the one it uses now: where it
 * enrolled last (identity.js recordAssignedName), AS MOVED. A box Round C
 * moved keeps the old address as `assignedBy`, and a move never rewrites
 * it, so enrolling again at its own fleet's new address is the same fleet:
 * comparing with `assignedBy` alone forgot the move and sent the box back
 * to the old address, which answers 410 once the legacy fleet is retired
 * (second server review, B2). Then, and only then, the fleet it pinned and
 * any move belong to the fleet it is leaving (forgetFleetPin).
 *
 * @param {{ dir: string|null|undefined, origin: string, assignedBy?: string|null }} o
 */
export function joiningAnother({ dir, origin, assignedBy = null }) {
  if (readLeft(dir)) return true;
  if (!assignedBy) return false;
  const move = dir ? readRelocation(dir) : null;
  /** @param {string} a @param {string} b */
  const same = (a, b) => {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  };
  // BOTH ENDS OF A MOVE ARE THIS FLEET'S, mid-move or confirmed: the old
  // address is the same fleet's alias until it retires, so enrolling again
  // at either end, having last enrolled at either, is the same fleet, and
  // its pin and the move stay. Comparing with the new address alone called
  // it another fleet and forgot both.
  const end = (/** @type {string} */ a) => same(a, move?.from ?? '') || same(a, move?.to ?? '');
  if (move && end(assignedBy) && end(origin)) return false;
  const using = effectiveCoordinatorUrl(assignedBy, move) ?? assignedBy;
  try {
    return new URL(using).origin !== new URL(origin).origin;
  } catch {
    return false;
  }
}

/**
 * The fleet this box pinned, the note that it was deleted, and any move,
 * forgotten: it is enrolled in another, whose id it pins when that fleet
 * names it. A pin set by hand (FLEETWRIGHT_FLEET_ID in the env file) is the
 * operator's and is not touched; the caller says so.
 *
 * @param {string|null|undefined} dir
 */
export function forgetFleetPin(dir) {
  if (!dir) return;
  forgetLeft(dir);
  rmSync(path.join(dir, FLEET_FILE), { force: true });
  forgetRelocation(dir);
}

/**
 * What health and `fleetwright-sidecar status` say of it: the day, and how to
 * join another fleet, which is its address in the env file and a pin from it.
 *
 * @param {number} at
 */
export function leftText(at) {
  return `This machine's fleet was deleted on ${new Date(at).toISOString().slice(0, 10)}. To join another, set FLEETWRIGHT_COORDINATOR_URL in its env file to that fleet's address and run fleetwright-sidecar enrol with a pin from it.`;
}

/** What a box that takes nothing unsigned says to a `forgetfleet` the minter did not sign. */
export const UNSIGNED_FAREWELL_TEXT = 'This machine takes its fleet being deleted only on the word of the minter it pinned, and this came without it, so it carries on.';

/** What a box that guards itself says when it holds no key of its minter's to check the farewell with. */
export const NO_MINTER_KEY_FAREWELL_TEXT = 'This machine takes its fleet being deleted only on the word of its minter, and it holds no key of the minter’s to check that word with, so it carries on.';

/** What a box says when the fleet named is not the one it pinned. */
export const WRONG_FLEET_TEXT = 'This machine is in another fleet than the one that was deleted, so it carries on.';
