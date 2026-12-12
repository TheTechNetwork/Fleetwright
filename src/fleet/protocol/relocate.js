// A machine following its fleet to a new address (protocol 28, CONTRACT-T §5.1,
// docs/tenancy.md "Moving to fltwrt.com"): the shape of a move, the bytes the
// minter signs, and the one check the box, the tests and both phones read the
// same way.
//
// WHY THE MINTER SIGNS IT. A box keeps one address, its coordinator's, and a
// coordinator that could change it by its own word could hand the box to
// anybody: the coordinator is the party this design distrusts (docs/trust.md).
// The minter is the one other party a box already believes, through the
// signing key it pinned from `/.well-known/fleetwright-minter` the first time
// it fetched a key list (src/fleet/host/intent-keys.js). So the coordinator
// asks the minter for a move, the minter signs it only to the asking fleet's
// own address (worker/src/minter.js `/relocate`), and the box checks the
// signature against the key it pinned before it believes anything in it.
//
// WHAT IS SIGNED: { v: 1, fleet, from, to, notBefore, notAfter }, under
// signingInput('relocate', move) (src/fleet/crypto.js), ES256. `fleet` is the
// fleet's twenty-character id, so a move made for one fleet holds at no box of
// another; `from` is the address the box must be at now, so a move cannot pull
// a box off an address the fleet never had; the window is at most thirty days,
// so an old move cannot be replayed once the fleet has moved again.
//
// WHAT THIS DOES NOT CHECK, and who does: that `to` answers with the same
// minter key (the box fetches it, sidecar.js; a phone fetches it too), and
// that the box's own admins agree when it pins them (pinned-admins.js,
// isBoxWide). Both need the network or the box's files, and this module is
// loaded by the Worker, a box and the tests alike.
//
// NO IMPORTS BUT crypto.js AND THE SHAPES, so the Worker bundles take it.

import { signingInput, verify } from '../crypto.js';
import { FLEET_ID_RE, SIG_RE } from './intents.js';

/** The longest window a move may be signed for. */
export const MOVE_WINDOW_MAX_MS = 30 * 24 * 60 * 60_000;

/**
 * The addresses a box moves to without being told of any others: one label
 * under fltwrt.com, as the tenant directory makes them (tenants.js). The same
 * pattern both phones check `to` against.
 */
export const MOVE_TO_RE = /^https:\/\/[a-z][a-z0-9-]*[a-z0-9]\.fltwrt\.com$/;

/** An address: https, a host and nothing after it. What `from` and `to` are. */
export const MOVE_ORIGIN_RE = /^https:\/\/[a-z0-9.-]{1,253}(?::\d{1,5})?$/;

/**
 * @typedef {{ v: 1, fleet: string, from: string, to: string, notBefore: number, notAfter: number }} Move
 */

/**
 * The bytes the minter signs for a move, and a box and a phone check.
 *
 * @param {Move} move
 */
export function moveInput(move) {
  return signingInput('relocate', {
    v: move.v,
    fleet: move.fleet,
    from: move.from,
    to: move.to,
    notBefore: move.notBefore,
    notAfter: move.notAfter,
  });
}

/**
 * A move and its signature in the one shape they take, else null: from the
 * `move` parameter as it came on the wire (JSON text), or already parsed.
 * Nothing beyond the six keys is kept, so nothing unsigned rides along.
 *
 * @param {unknown} raw
 * @returns {{ move: Move, signature: string }|null}
 */
export function moveShape(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { move, signature } = /** @type {Record<string, any>} */ (value);
  if (typeof signature !== 'string' || !SIG_RE.test(signature)) return null;
  const m = moveFields(move);
  return m ? { move: m, signature } : null;
}

/**
 * A move in the one shape a box takes, signature aside, else null: what the
 * minter checks before it signs anything. Only the six keys are kept.
 *
 * @param {unknown} move
 * @returns {Move|null}
 */
export function moveFields(move) {
  if (!move || typeof move !== 'object' || Array.isArray(move)) return null;
  const m = /** @type {Record<string, unknown>} */ (move);
  if (m.v !== 1) return null;
  if (typeof m.fleet !== 'string' || !FLEET_ID_RE.test(m.fleet)) return null;
  if (typeof m.from !== 'string' || !MOVE_ORIGIN_RE.test(m.from)) return null;
  if (typeof m.to !== 'string' || !MOVE_ORIGIN_RE.test(m.to)) return null;
  if (!Number.isSafeInteger(m.notBefore) || !Number.isSafeInteger(m.notAfter)) return null;
  const notBefore = /** @type {number} */ (m.notBefore);
  const notAfter = /** @type {number} */ (m.notAfter);
  if (notAfter <= notBefore || notAfter - notBefore > MOVE_WINDOW_MAX_MS) return null;
  return { v: 1, fleet: m.fleet, from: m.from, to: m.to, notBefore, notAfter };
}

/**
 * Where a box moves to besides one label under fltwrt.com, from its
 * FLEETWRIGHT_RELOCATE_TO: a comma-separated list of addresses, or `none`,
 * which refuses every move. Unset is the default and lists nothing.
 *
 * @param {unknown} setting
 * @returns {{ none: boolean, listed: string[] }}
 */
export function relocateTargets(setting) {
  const words = String(setting ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  if (words.includes('none')) return { none: true, listed: [] };
  return { none: false, listed: words.filter((w) => MOVE_ORIGIN_RE.test(w)) };
}

/** @param {number} ms */
function when(ms) {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * May this box take this move? Every check that needs neither the network
 * nor the box's files, in the order a person would want the first failure
 * named: who signed it, which fleet, when, from where, to where.
 *
 * @param {{
 *   move: unknown,
 *   signature: unknown,
 *   pinnedKey: any,
 *   fleetId: string|null|undefined,
 *   current: string,
 *   allowTo?: { none: boolean, listed: string[] },
 *   now?: number,
 * }} o
 *   `pinnedKey` the minter's signing key this box pinned (a public JWK), or
 *   null when it pinned none; `fleetId` the fleet it is in; `current` the
 *   address it uses now; `allowTo` its FLEETWRIGHT_RELOCATE_TO (relocateTargets)
 * @returns {Promise<{ ok: true, move: Move } | { ok: false, code: string, text: string }>}
 */
export async function checkMove({ move, signature, pinnedKey, fleetId, current, allowTo = { none: false, listed: [] }, now = Date.now() }) {
  const shaped = moveShape({ move, signature });
  // NOT SIGNED is also NOT A MOVE: a shape the minter never makes cannot have
  // been signed by it, and the person reading this cares about the first.
  if (!shaped || !pinnedKey || !(await verify(pinnedKey, shaped.signature, moveInput(shaped.move)))) {
    return { ok: false, code: 'relocate_unsigned', text: "This move is not signed by the fleet's minter, so this machine stays where it is." };
  }
  const m = shaped.move;
  // A BOX THAT KNOWS NO FLEET cannot say a move is for its own, and C-5 is
  // that it does not guess; nor does it say the move is for another fleet,
  // which it does not know either. It says which of the two it is.
  if (!fleetId) {
    return {
      ok: false,
      code: 'relocate_fleet_unknown',
      text: 'This machine has not been told which fleet it is in, so it takes no move for any fleet and stays where it is.',
    };
  }
  if (m.fleet !== fleetId) {
    return { ok: false, code: 'relocate_fleet', text: 'This move is for another fleet than the one this machine is in.' };
  }
  if (now < m.notBefore || now > m.notAfter) {
    return { ok: false, code: 'relocate_window', text: `This move was signed for ${when(m.notBefore)} to ${when(m.notAfter)}, and it is not that now.` };
  }
  const here = String(current ?? '').replace(/\/+$/, '').toLowerCase();
  if (m.from !== here) {
    return { ok: false, code: 'relocate_from', text: `This move is from ${m.from}, and this machine is at ${here || 'no address'}.` };
  }
  if (allowTo.none || !(MOVE_TO_RE.test(m.to) || allowTo.listed.includes(m.to))) {
    return { ok: false, code: 'relocate_to', text: `${m.to} is not an address this machine moves to. FLEETWRIGHT_RELOCATE_TO lists any others.` };
  }
  return { ok: true, move: m };
}
