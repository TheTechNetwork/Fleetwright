// This machine's key, and how it gets one.
//
// A host keeps a P-256 private key in a file only it can read, and the
// coordinator keeps the public half. Connecting is signing a nonce; nothing
// reusable ever leaves the box. That replaces FLEETWRIGHT_HOST_TOKEN, which
// was the same string on every machine — unable to distinguish two hosts,
// unable to revoke one, and replayable by anything that saw a single
// connection.
//
// The key never leaves this file's directory and is never sent anywhere. What
// is sent, once, at enrolment, is the public half.

import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, statSync } from 'node:fs';
import path from 'node:path';

import { generateKeyPair, sign, fingerprint, signingInput } from '../crypto.js';
import { log } from '../../log.js';
import { forgetLeft, forgetFleetPin } from './left-fleet.js';

/**
 * Load this host's key, creating one the first time.
 *
 * Written 0600 in a 0700 directory, and the permissions are CHECKED on every
 * load rather than only set on creation. A key file that became readable —
 * a careless chmod, a restore from a backup, a package manager resetting a
 * directory — is worth refusing to start over, because the alternative is a
 * fleet credential sitting world-readable and nothing saying so.
 *
 * @param {string} file
 */
export async function loadOrCreateKey(file) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      // The usual cause is a box upgraded in place: the unit file gained
      // StateDirectory=fleetwright-sidecar, but the copy in /etc/systemd/system is only
      // refreshed by the installer, so nothing has created the directory and an
      // unprivileged service cannot create it under /var/lib itself. EACCES on
      // a path nobody mentioned is a crash loop with an obscure message
      // attached, so say what to run.
      throw new Error(
        `could not create ${dir}: ${/** @type {Error} */ (e).message}\n` +
          '  This box has no state directory for its key yet. Either re-run install.sh, or:\n' +
          `    sudo install -d -m 0700 -o "$(id -un)" ${dir}`,
      );
    }
  }

  if (existsSync(file)) {
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) {
      throw new Error(
        `${file} is mode ${mode.toString(8)} — a host key must not be readable by anyone else.\n` +
          `  chmod 600 ${file}`,
      );
    }
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    if (!stored?.privateJwk?.d) throw new Error(`${file} does not contain a host key`);
    return { ...stored, created: false };
  }

  const keys = await generateKeyPair();
  const record = { privateJwk: keys.privateJwk, publicJwk: keys.publicJwk, createdAt: Date.now() };
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  log.info(`host key created at ${file}`);
  return { ...record, created: true };
}

/**
 * This machine's fingerprint, read from its key file, or null when the file
 * cannot be read: absent, another account's (the sidecar's own, 0600, to
 * anybody but root), or not a key.
 *
 * NEVER MAKES ONE, unlike loadOrCreateKey. It is for a doctor that wants to
 * name the fingerprint a person compares on their phone, and a doctor that
 * wrote a key would hand the box an identity nobody enrolled. Unreadable is
 * said by leaving the number out, never by guessing one.
 *
 * @param {string} file
 * @returns {Promise<string|null>}
 */
export async function readFingerprint(file) {
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    return stored?.publicJwk?.x && stored.publicJwk.y ? await fingerprint(stored.publicJwk) : null;
  } catch {
    return null;
  }
}

/**
 * A join token's whole shape (src/fleet/coordinator/join-tokens.js): the
 * prefix, a twelve-hex id and a forty-eight-hex secret. A pin is six digits,
 * so neither can be mistaken for the other.
 */
export const JOIN_TOKEN_RE = /^fwj_[0-9a-f]{12}_[0-9a-f]{48}$/;

/** @param {unknown} value */
export function isJoinToken(value) {
  return JOIN_TOKEN_RE.test(String(value ?? '').trim());
}

/**
 * Present the public half to a coordinator, spending an enrolment code.
 *
 * ENROLLED IS IN A FLEET AGAIN: a note that this box's last fleet was
 * deleted (left-fleet.js) is deleted with it, from `stateDir`, the sidecar's
 * state directory, so the box dials as often as any other from its next start.
 * And when it is another fleet (`joining`, left-fleet.js joiningAnother), the
 * fleet it pinned and any move go too, so the new fleet's id is pinned when
 * that fleet names it instead of refused as another's.
 *
 * A JOIN TOKEN IN PLACE OF THE PIN (`fwj_…`, src/fleet/coordinator/join-tokens.js)
 * is spent at its own route, and names the machine itself: the coordinator
 * made it for one name and answers with that name, so `hostId` is not sent,
 * because a box's default name is its hostname and that is rarely the one the
 * person chose. `joinName` is sent when the caller knows the name the token
 * was made for (a join file holds it), and a token made for another name is
 * then refused without being spent.
 *
 * @param {{ origin: string, code: string, hostId?: string, joinName?: string|null, publicJwk: any, fetchImpl?: typeof fetch, stateDir?: string|null, joining?: boolean }} spec
 */
export async function enrol({ origin, code, hostId, joinName = null, publicJwk, fetchImpl, stateDir = null, joining = false }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const token = isJoinToken(code);
  const res = await doFetch(`${origin.replace(/\/$/, '')}/api/enroll/${token ? 'join' : 'host'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(
      token
        ? { token: String(code).trim(), publicJwk, ...(joinName ? { hostId: joinName } : {}) }
        : { code: String(code).replace(/\s+/g, ''), hostId, publicJwk },
    ),
  });
  const body = /** @type {any} */ (await res.json().catch(() => null));
  if (!res.ok || !body?.ok) {
    throw new Error(body?.text || `enrolment failed: ${res.status}`);
  }
  if (joining) {
    forgetFleetPin(stateDir);
    log.info('this machine joined another fleet: the fleet it pinned, and any move, are forgotten');
  } else if (forgetLeft(stateDir)) log.info('the note that this machine\'s last fleet was deleted is gone: it is enrolled again');
  return body;
}

/**
 * Answer a coordinator's challenge.
 *
 * Two round trips before the socket opens — ask for a nonce, sign it — which is
 * the cost of nothing reusable being on the wire. It happens once per
 * connection, and a host reconnects on the order of minutes at worst.
 *
 * @param {{ origin: string, hostId: string, privateJwk: any, fetchImpl?: typeof fetch }} spec
 * @returns {Promise<{ nonce: string, proof: string }>}
 */
export async function proveIdentity({ origin, hostId, privateJwk, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch(`${origin.replace(/\/$/, '')}/api/host/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId }),
  });
  if (!res.ok) throw new Error(`could not get a challenge: ${res.status}`);
  const { nonce } = /** @type {any} */ (await res.json());
  if (!nonce) throw new Error('the coordinator issued no challenge');

  // BOTH halves go back. The coordinator keeps no per-host record of what it
  // issued — the nonce carries its own proof of origin — so the answer has to
  // say which challenge it is answering.
  return { nonce, proof: await sign(privateJwk, signingInput('host-connect', { hostId, nonce })) };
}

/**
 * Ask a coordinator whether it would accept this host, without connecting.
 *
 * What `doctor` needs: "the key on disk is enrolled and not revoked" is not
 * something a host can determine by itself, and the alternative diagnosis is
 * reading a reconnect loop out of the journal.
 *
 * @param {{ origin: string, hostId: string, privateJwk: any, fetchImpl?: typeof fetch }} spec
 */
export async function checkEnrolled({ origin, hostId, privateJwk, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const { nonce, proof } = await proveIdentity({ origin, hostId, privateJwk, fetchImpl });
  const res = await doFetch(`${origin.replace(/\/$/, '')}/api/host/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hostId, nonce, proof }),
  });
  const body = /** @type {any} */ (await res.json().catch(() => null));
  // `refused` is the coordinator saying no about THIS KEY: a 401 with its
  // own answer, which is how /api/host/verify says not enrolled or revoked.
  // Anything else (a 503, a 429, a deploy's page) is a coordinator that did
  // not answer the question, and a moving box must not read it as no.
  if (!res.ok || !body?.ok) {
    return { ok: false, reason: body?.text || `coordinator said ${res.status}`, refused: res.status === 401 && body?.ok === false };
  }
  return { ok: true, fingerprint: body.fingerprint };
}

/** @param {any} publicJwk */
export function keyFingerprint(publicJwk) {
  return fingerprint(publicJwk);
}

/**
 * Where the name a coordinator ASSIGNED this key is kept: beside the key,
 * because the two travel together — the coordinator knows this key under
 * exactly one name.
 *
 * Only `enrol-actions` writes it. A pin enrolment asks for a name and gets it;
 * a GitHub Actions enrolment is TOLD its name, derived from the job token so a
 * job cannot call itself after a permanent host. The sidecar that starts a
 * moment later in the workflow has to dial under that name, and it is a
 * different process: setting `process.env` in the enrol step reached nobody,
 * so the runner enrolled as `gha-<owner>-<repo>-<run>-<attempt>` and dialled
 * as `gha-mac-<run>-<attempt>`, and was refused as never enrolled.
 *
 * @param {string} hostKeyFile
 */
export function assignedNameFile(hostKeyFile) {
  return path.join(path.dirname(hostKeyFile), 'host-id.json');
}

/**
 * Record the name a coordinator gave this key.
 * @param {string} hostKeyFile @param {{ hostId: string, origin: string }} spec
 */
export function recordAssignedName(hostKeyFile, { hostId, origin }) {
  const file = assignedNameFile(hostKeyFile);
  writeFileSync(file, `${JSON.stringify({ hostId, assignedBy: origin, at: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/**
 * The name a coordinator gave this key, or null when nobody has.
 *
 * Null is the normal answer on a permanent host, which was never told its
 * name. Anything unreadable or malformed is also null: a broken file must not
 * turn into a host called "undefined".
 *
 * @param {string} hostKeyFile
 */
export function readAssignedName(hostKeyFile) {
  try {
    const parsed = JSON.parse(readFileSync(assignedNameFile(hostKeyFile), 'utf8'));
    const id = typeof parsed?.hostId === 'string' ? parsed.hostId.trim() : '';
    return id || null;
  } catch {
    return null;
  }
}
