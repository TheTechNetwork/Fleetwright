// An admin letting the operator look at, or fix, their fleet for a while
// (protocol 29, CONTRACT-T §4.2-§4.3, docs/tenancy.md "Operator access"): the
// shape of the grant, the bytes the admin's phone signs, and the one check the
// coordinator, the tests and both phones read the same way.
//
// WHAT IS SIGNED: { v: 1, fleet, level, from, until, by, nonce }, under
// signingInput('operator-grant', grant) (src/fleet/crypto.js), ES256, with the
// phone's own signing key, the one signed intents already use
// (DeviceSigning.swift, DeviceSigning.kt). `fleet` is the fleet's
// twenty-character id, so a grant made for one fleet is no grant at another;
// `level` is `look` or `fix`; `from` and `until` are milliseconds, and the
// difference is one hour, a day or a week, never longer and never "until I
// turn it off" (Decision 6); `by` is the admin's address; `nonce` makes two
// grants made in the same millisecond two different things.
//
// EVIDENCE, NOT ENFORCEMENT (§4.6). The coordinator keeps the grant and its
// signature beside it, so the fleet's record of who let the operator in, and
// for how long, is the admin's own signed word rather than a row the
// coordinator wrote. What lets the operator in is the coordinator comparing
// `until` with the time on every request, and the operator deploys that code.
// No box ever sees a grant: it is not an intent and changes nothing a box
// does, and a box that pins its own admins takes nothing from the operator
// whatever the grant says.
//
// NO IMPORTS BUT crypto.js AND THE SHAPES, so the Worker bundles take it.

import { signingInput, verify } from '../crypto.js';
import { FLEET_ID_RE, SIG_RE, KID_RE } from './intents.js';
import { keyId } from './intent-signature.js';

/** What the operator may be let do: look, or look and fix. Look is offered first. */
export const GRANT_LEVELS = Object.freeze(['look', 'fix']);

/** The only lengths a grant may run for: an hour, a day, a week (Decision 6). */
export const GRANT_DURATIONS_MS = Object.freeze([3_600_000, 86_400_000, 604_800_000]);

/** How far `from` may be from the coordinator's clock when the grant arrives. */
export const GRANT_SKEW_MS = 5 * 60_000;

/** A grant's nonce: what the phones make, 16 to 64 characters of base64url. */
export const GRANT_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** An address, as a grant's `by` is written: lower case, one @. */
const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;

/**
 * @typedef {{ v: 1, fleet: string, level: 'look'|'fix', from: number, until: number, by: string, nonce: string }} Grant
 */

/**
 * The bytes an admin's phone signs for a grant, and the coordinator checks.
 *
 * @param {Grant} grant
 */
export function grantInput(grant) {
  return signingInput('operator-grant', {
    v: grant.v,
    fleet: grant.fleet,
    level: grant.level,
    from: grant.from,
    until: grant.until,
    by: grant.by,
    nonce: grant.nonce,
  });
}

/**
 * A grant in the one shape it takes, else null. Nothing beyond the seven keys
 * is kept, so nothing unsigned rides along with it.
 *
 * @param {unknown} raw
 * @returns {Grant|null}
 */
export function grantShape(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const g = /** @type {Record<string, unknown>} */ (raw);
  if (g.v !== 1) return null;
  if (typeof g.fleet !== 'string' || !FLEET_ID_RE.test(g.fleet)) return null;
  if (typeof g.level !== 'string' || !GRANT_LEVELS.includes(g.level)) return null;
  if (!Number.isSafeInteger(g.from) || !Number.isSafeInteger(g.until)) return null;
  const from = /** @type {number} */ (g.from);
  const until = /** @type {number} */ (g.until);
  if (!GRANT_DURATIONS_MS.includes(until - from)) return null;
  if (typeof g.by !== 'string' || g.by !== g.by.trim().toLowerCase() || !EMAIL_RE.test(g.by)) return null;
  if (typeof g.nonce !== 'string' || !GRANT_NONCE_RE.test(g.nonce)) return null;
  return { v: 1, fleet: g.fleet, level: /** @type {'look'|'fix'} */ (g.level), from, until, by: g.by, nonce: g.nonce };
}

/**
 * May this fleet keep this grant? Every check, in one sentence for a person
 * and a reason for the record: its shape, the fleet, who made it, when, and
 * that the key named signed it.
 *
 * @param {{ grant: unknown, sig: unknown, kid: unknown, key: unknown, fleetId: string|null|undefined, by: string|null|undefined, now?: number }} o
 *   `fleetId` this fleet's id; `by` the address of the admin sending it
 * @returns {Promise<{ ok: true, grant: Grant } | { ok: false, code: 'bad_grant', text: string, why: string }>}
 */
export async function checkGrant({ grant, sig, kid, key, fleetId, by, now = Date.now() }) {
  /** @param {string} why */
  const no = (why) => ({ ok: /** @type {const} */ (false), code: /** @type {const} */ ('bad_grant'), text: 'That grant is not one this fleet can keep.', why });
  const g = grantShape(grant);
  if (!g) return no('shape');
  if (!fleetId || g.fleet !== fleetId) return no('fleet');
  if (!by || g.by !== String(by).trim().toLowerCase()) return no('by');
  if (Math.abs(g.from - now) > GRANT_SKEW_MS) return no('from');
  if (typeof sig !== 'string' || !SIG_RE.test(sig) || typeof kid !== 'string' || !KID_RE.test(kid)) return no('signature');
  const k = /** @type {any} */ (key);
  if (!k || typeof k !== 'object' || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') return no('key');
  const jwk = { kty: 'EC', crv: 'P-256', x: k.x, y: k.y };
  if ((await keyId(jwk)) !== kid) return no('key');
  let held = false;
  try {
    held = await verify(jwk, sig, grantInput(g));
  } catch {
    held = false;
  }
  return held ? { ok: true, grant: g } : no('signature');
}
