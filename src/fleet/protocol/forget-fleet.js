// THE MINTER'S WORD THAT IT WAS ASKED TO FORGET A FLEET (protocol 29), which
// a box checks before it takes `forgetfleet` from a coordinator.
//
// `forgetfleet` makes a box stop working with its fleet: it writes down that
// the fleet was deleted and dials once a day. A coordinator that could send it
// on its own word could do that to any box that guards itself, which is a box
// that asked to take nothing box-wide from the coordinator alone. So the
// fleet's minter, which the box already pinned the signing key of (relocate.js,
// intent-keys.js), signs `{ v: 1, fleet, at }` when the purge asks it to
// forget the fleet, and the coordinator carries that as `farewell`.
//
// WHAT IT SAYS, AND NO MORE (C-5): that the minter was asked, by the fleet's
// own object, to forget this fleet, and did. The object asks only from a
// purge, which runs only once a deletion is past its seven days and can no
// longer be cancelled. It is not an independent record that the fleet was
// deleted; it is the one party the box already trusts saying it was told to
// let go.
//
// WHO NEEDS IT is decided in one place, sidecar.js #forgetFleet: a box that
// pins its admins, enforces signatures, or keeps its minter's key takes the
// verb only with a farewell that holds under that key. A pin file the box
// cannot read counts as pinning: a box that cannot tell whether it guards
// itself is treated as one that does. A box that guards
// none of those takes the verb as it takes any other, and does not check a
// farewell beside it.
//
// WHAT IS SIGNED: signingInput('forget-fleet', { v: 1, fleet, at })
// (src/fleet/crypto.js), ES256 with the minter's signing key. A fleet's id is
// never anybody's again once it is deleted (worker/src/tenants-do.js keeps the
// row), so the statement cannot be turned against another fleet, and needs no
// window: it stays true.

import { signingInput, verify } from '../crypto.js';
import { FLEET_ID_RE, SIG_RE } from './intents.js';

/** How far ahead of the box's clock a statement may say it was made. */
export const FAREWELL_SKEW_MS = 5 * 60_000;

/** @typedef {{ v: 1, fleet: string, at: number }} Forget */

/** The bytes the minter signs. @param {Forget} forget */
export function forgetInput(forget) {
  return signingInput('forget-fleet', { v: 1, fleet: forget.fleet, at: forget.at });
}

/**
 * The statement in its one shape, or null. Takes the parameter as the
 * coordinator carries it: an object, or its JSON.
 *
 * @param {unknown} raw
 * @returns {{ forget: Forget, signature: string }|null}
 */
export function farewellShape(raw) {
  /** @type {any} */
  let o = raw;
  if (typeof raw === 'string') {
    try {
      o = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const f = o?.forget;
  if (!f || f.v !== 1 || typeof f.fleet !== 'string' || !FLEET_ID_RE.test(f.fleet) || !Number.isSafeInteger(f.at)) return null;
  if (typeof o.signature !== 'string' || !SIG_RE.test(o.signature)) return null;
  return { forget: { v: 1, fleet: f.fleet, at: f.at }, signature: o.signature };
}

/**
 * Whether `raw` is the minter's word that it was asked to forget `fleetId`, under the
 * key this box pinned.
 *
 * @param {{ raw: unknown, pinnedKey: any, fleetId: string|null|undefined, now?: number }} o
 * @returns {Promise<boolean>}
 */
export async function checkFarewell({ raw, pinnedKey, fleetId, now = Date.now() }) {
  const shaped = farewellShape(raw);
  if (!shaped || !pinnedKey || !fleetId || shaped.forget.fleet !== fleetId) return false;
  if (shaped.forget.at > now + FAREWELL_SKEW_MS) return false;
  return verify(pinnedKey, shaped.signature, forgetInput(shaped.forget));
}
