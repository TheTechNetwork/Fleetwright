// An owner's invite: the one thing that lets an HTTPS sender exist in v2.
// The relay's owner signs it in GitHub Actions (scripts/invite.mjs, run by
// Fleetwright's "Mint relay invite" workflow) for one app, one sender's public
// key and, for an `invite+domain` app, one host; the relay checks it here
// against the owner's public key, `RELAY_INVITE_KEY`, which the deploy derives
// from the same secret and passes as a variable.
//
//   invite1.<base64url(payload bytes)>.<base64url(signature)>
//   payload: canonical { app, domain?, expires, issuedAt, key, kid, nonce, v: 1 }
//   signed:  push-apn-relay/v1/invite\n<payload>
//
// PRINTING ONE IS HARMLESS. It binds the sender's public key, and using it
// needs that key's signature over the relay's fresh challenge
// (relay.js, `verifySender`); an `invite+domain` invite also needs the same
// key shown at the domain's root. A copy in a public log is a statement that
// the owner allowed one key, which only that key's holder can use, once.
//
// ONLY ONE BYTE STRING IS VALID for a given invite: the decoded payload has to
// be exactly the canonical JSON of what it parses to. Otherwise a valid
// signature over one spelling would not be the signature over another, and
// two parsers could disagree about what was signed.

import { domainProblem } from './domain.js';
import { KEY_RE, KID_RE, NONCE_RE, SIGNATURE_RE, canonical, fromB64url, importPublic, kidOf, randomB64url, relaySigningInput, signP256, verifyP256, b64url } from './signing.js';

/** An invite is usable at most this long after it was issued. */
export const INVITE_MAX_LIFE = 30 * 24 * 3600_000;
/** The default an owner mints with. */
export const INVITE_DEFAULT_DAYS = 7;
/** How far an invite's issue time may be ahead of the relay's clock. */
export const INVITE_SKEW = 5 * 60_000;

const INVITE_RE = /^invite1\.([A-Za-z0-9_-]{1,2048})\.([A-Za-z0-9_-]{86})$/;
const FIELDS = ['app', 'domain', 'expires', 'issuedAt', 'key', 'kid', 'nonce', 'v'];

/**
 * @typedef {{ v: 1, app: string, domain?: string, key: string, kid: string, nonce: string, issuedAt: number, expires: number }} Invite
 */

/**
 * An invite taken apart and checked for shape only (CONTRACT.md, check 2):
 * three parts, a payload that is JSON with exactly the fields above, `v` 1,
 * and every field well formed. Not whether it is canonical or signed: that is
 * `inviteSigned`, and its refusal is `invite_invalid`, not a malformed request.
 *
 * @param {unknown} text
 * @returns {{ ok: true, invite: Invite, payload: string, signature: string } | { ok: false, text: string }}
 */
export function readInvite(text) {
  const m = typeof text === 'string' ? INVITE_RE.exec(text) : null;
  const bytes = m ? fromB64url(m[1]) : null;
  if (!m || !bytes) return { ok: false, text: 'An invite is invite1.<payload>.<signature>, as the owner\'s mint printed it.' };
  let payload;
  let parsed;
  try {
    payload = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false, text: 'An invite\'s payload is JSON.' };
  }
  const p = /** @type {any} */ (parsed);
  if (typeof p !== 'object' || p === null || Array.isArray(p) || Object.keys(p).some((k) => !FIELDS.includes(k))) {
    return { ok: false, text: 'An invite\'s payload is { v, app, domain?, key, kid, nonce, issuedAt, expires } and nothing else.' };
  }
  if (p.v !== 1) return { ok: false, text: 'This relay reads invites of version 1.' };
  if (typeof p.app !== 'string' || !p.app) return { ok: false, text: 'An invite names its app.' };
  if (p.domain !== undefined && domainProblem(p.domain)) return { ok: false, text: `An invite's domain is not one the relay checks: ${domainProblem(p.domain)}` };
  if (typeof p.key !== 'string' || !KEY_RE.test(p.key)) return { ok: false, text: 'An invite\'s key is the sender\'s public key, 87 characters.' };
  if (typeof p.kid !== 'string' || !KID_RE.test(p.kid)) return { ok: false, text: 'An invite\'s kid is 16 hex characters.' };
  if (typeof p.nonce !== 'string' || !NONCE_RE.test(p.nonce)) return { ok: false, text: 'An invite\'s nonce is 22 base64url characters.' };
  if (!Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expires)) return { ok: false, text: 'An invite\'s issuedAt and expires are milliseconds since the epoch.' };
  return { ok: true, invite: /** @type {Invite} */ (p), payload, signature: m[2] };
}

/**
 * Whether the owner signed this invite, in its one spelling (check 3). The
 * refusal names both kids, so an owner who rotated the key can tell an old
 * invite from a forged one.
 *
 * @param {{ invite: Invite, payload: string, signature: string }} read
 * @param {string} ownerKey the 87-character `RELAY_INVITE_KEY`
 * @returns {Promise<{ ok: true } | { ok: false, text: string }>}
 */
export async function inviteSigned({ invite, payload, signature }, ownerKey) {
  const ownerKid = await kidOf(ownerKey);
  const wrong = `This invite was not signed by this relay's owner key (the invite names kid ${invite.kid}; this relay's is ${ownerKid}). Ask for a new one.`;
  if (invite.kid !== ownerKid) return { ok: false, text: wrong };
  if (payload !== canonical(invite)) return { ok: false, text: 'This invite\'s payload is not in its one canonical spelling, so it is not the bytes the owner signed. Ask for a new one.' };
  if (!(await verifyP256(ownerKey, signature, relaySigningInput('invite', invite)))) return { ok: false, text: wrong };
  return { ok: true };
}

/**
 * Whether the invite is usable now (check 4): issued no later than a few
 * minutes from now, not yet expired, and never meant to last more than 30 days.
 *
 * @param {Invite} invite @param {number} now
 */
export function inviteCurrent(invite, now) {
  return invite.issuedAt <= now + INVITE_SKEW && now < invite.expires && invite.expires - invite.issuedAt <= INVITE_MAX_LIFE;
}

/**
 * A new invite, signed with the owner's private key: what scripts/invite.mjs
 * prints. `domain` only for an `invite+domain` app; `days` from 1 to 30.
 *
 * @param {{ app: string, domain?: string, key: string, days: number, now: number }} what
 * @param {CryptoKey} ownerPrivate @param {string} ownerKey the owner's 87-character public key
 * @returns {Promise<{ invite: string, payload: Invite }>}
 */
export async function mintInvite({ app, domain, key, days, now }, ownerPrivate, ownerKey) {
  if (!Number.isSafeInteger(days) || days < 1 || days > INVITE_MAX_LIFE / (24 * 3600_000)) throw new Error('days is 1 to 30');
  if (!(await importPublic(key))) throw new Error('the key is not a P-256 public key');
  if (domain !== undefined && domainProblem(domain)) throw new Error(/** @type {string} */ (domainProblem(domain)));
  const kid = /** @type {string} */ (await kidOf(ownerKey));
  /** @type {Invite} */
  const payload = { v: 1, app, ...(domain === undefined ? {} : { domain }), key, kid, nonce: randomB64url(16), issuedAt: now, expires: now + days * 24 * 3600_000 };
  const text = canonical(payload);
  const signature = await signP256(ownerPrivate, relaySigningInput('invite', payload));
  if (!SIGNATURE_RE.test(signature)) throw new Error('the signature is not raw r‖s');
  return { invite: `invite1.${b64url(new TextEncoder().encode(text))}.${signature}`, payload };
}
