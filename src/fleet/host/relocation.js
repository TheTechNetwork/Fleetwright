// A box following its fleet to a new address (protocol 28, CONTRACT-T §5.1,
// docs/sidecar.md "Which address it uses").
//
// WHERE THE NEW ADDRESS IS KEPT. The sidecar reads its coordinator from
// FLEETWRIGHT_COORDINATOR_URL in /etc/fleetwright-sidecar.env, and the unit
// keeps all of /etc read-only to it (install/fleetwright-sidecar.service): a
// sidecar that could rewrite that file could be talked out of the settings in
// it that exist so nothing reaching it can choose them. So a move is kept in
// its own state directory, beside its key, as `coordinator.json`:
//
//   { "from": "<the env file's address>", "to": "<the new one>", "at": <ms>, "confirmedAt": <ms>|null }
//
// and the address it uses is `to` while the env file still says `from`.
// THE HAND EDIT WINS: change the env file to anything else and that is the
// address, whatever the state file says. The installer folds a confirmed move
// into the env file on its next upgrade, as root, and deletes the state file
// (install.sh, fold_relocation).
//
// CONFIRMED, OR UNDONE. A move is confirmed when the new address has taken
// this box's proof and its first config frame names the fleet this box is
// pinned to. Not within ten minutes, or a frame naming another fleet, and
// the state file is deleted and the box dials its old address again; health
// says it went back and why (`unreachable`, `wrong_fleet`, `refused`).
//
// One line of JSON, so the installer's shell and a machine's console report
// can read it with sed.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { MOVE_ORIGIN_RE } from '../protocol/relocate.js';
import { MINTER_KEY_FILE } from './intent-keys.js';

/** The state file, in the sidecar's own state directory. */
export const RELOCATION_FILE = 'coordinator.json';
/** How long a move has to be confirmed before the box goes back. */
export const RELOCATE_CONFIRM_MS = 10 * 60_000;
/** How long after its reply a box that took a move dials the new address. */
export const RELOCATE_DIAL_AFTER_MS = 500;
/**
 * How long a box waits for the new address's minter key before refusing the
 * move: well inside the time the coordinator waits for the reply, so a key
 * that comes late never writes a move after the asker gave up.
 */
export const RELOCATE_KEY_WAIT_MS = 10_000;

/** @typedef {{ from: string, to: string, at: number, confirmedAt: number|null }} Relocation */

/** @param {unknown} url */
const clean = (url) => String(url ?? '').trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').toLowerCase();

/**
 * The move kept in `dir`, or null for none, or one in no shape a box writes.
 *
 * @param {string|null|undefined} dir @returns {Relocation|null}
 */
export function readRelocation(dir) {
  if (!dir) return null;
  try {
    const s = JSON.parse(readFileSync(path.join(dir, RELOCATION_FILE), 'utf8'));
    if (!s || typeof s !== 'object') return null;
    if (typeof s.from !== 'string' || !MOVE_ORIGIN_RE.test(s.from) || typeof s.to !== 'string' || !MOVE_ORIGIN_RE.test(s.to)) return null;
    if (!Number.isSafeInteger(s.at)) return null;
    return { from: s.from, to: s.to, at: s.at, confirmedAt: Number.isSafeInteger(s.confirmedAt) ? s.confirmedAt : null };
  } catch {
    return null;
  }
}

/** @param {string} dir @param {Relocation} state */
export function writeRelocation(dir, state) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, RELOCATION_FILE);
  writeFileSync(`${file}.part`, `${JSON.stringify({ from: state.from, to: state.to, at: state.at, confirmedAt: state.confirmedAt })}\n`, { mode: 0o644 });
  renameSync(`${file}.part`, file);
}

/** @param {string|null|undefined} dir @returns {boolean} whether there was one */
export function forgetRelocation(dir) {
  if (!dir) return false;
  const file = path.join(dir, RELOCATION_FILE);
  try {
    readFileSync(file);
  } catch {
    return false;
  }
  rmSync(file, { force: true });
  return true;
}

/**
 * The address this box uses: the move's `to` while the env file still says
 * its `from`, and the env file's otherwise.
 *
 * @param {string} envUrl  FLEETWRIGHT_COORDINATOR_URL as the env file has it
 * @param {Relocation|null} state
 */
export function effectiveCoordinatorUrl(envUrl, state) {
  if (!envUrl || !state) return envUrl;
  return clean(envUrl) === clean(state.from) ? state.to : envUrl;
}

/** @param {number} ms */
const onDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * What `fleetwright-sidecar relocate` prints.
 *
 * @param {string} envUrl @param {Relocation|null} state
 */
export function relocationStatus(envUrl, state) {
  const used = effectiveCoordinatorUrl(envUrl, state);
  if (state && used === state.to) return `This machine uses ${state.to}, moved from ${state.from} on ${onDay(state.at)}.`;
  return `This machine uses ${used || 'no address'}. It has not been moved.`;
}

/** What `fleetwright-sidecar relocate --back` prints. @param {string} to  where the box now goes */
export function backText(to) {
  return `Back to ${to || 'no address'}. Restart the sidecar to reconnect: sudo systemctl restart fleetwright-sidecar`;
}

/**
 * What `--back` prints when the kept move was not the address the env file
 * leads to (the file was edited since): it is forgotten. A sidecar already
 * running keeps the address it started with, which may still be the move's,
 * until it restarts, so this does not say the machine uses the file's now.
 *
 * @param {string} envUrl
 */
export function backUnusedText(envUrl) {
  return `This machine's env file names ${envUrl || 'no address'}, which the sidecar uses from its next start; one running now keeps the address it started with until then. The move it kept was not in use, and is forgotten.`;
}

/** The reply a box gives a move it takes. @param {string} to */
export function movingText(to) {
  return `Moving to ${to}. If this machine cannot connect there within ten minutes it comes back.`;
}

/**
 * `relocate` and `relocate --back`, on the box, as the account that owns its
 * key (sudo -u), like pin-admin: the state file is that account's.
 *
 * @param {string} dir @param {string} envUrl @param {string[]} args
 * @returns {{ code: number, text: string }}
 */
export function relocateCommand(dir, envUrl, args) {
  const state = readRelocation(dir);
  if (args[0] === '--back') {
    if (!state) return { code: 0, text: relocationStatus(envUrl, null) };
    // WHERE IT ENDS UP, which is the env file's address once the move is
    // forgotten: the move's `from` while the env file still names it, and
    // otherwise whatever a person wrote there since.
    const inUse = effectiveCoordinatorUrl(envUrl, state) === state.to;
    forgetRelocation(dir);
    return { code: 0, text: inUse ? backText(envUrl) : backUnusedText(envUrl) };
  }
  if (args.length) return { code: 2, text: 'usage: fleetwright-sidecar relocate [--back]' };
  return { code: 0, text: relocationStatus(envUrl, state) };
}

/**
 * The minter's signing key a box keeps beside its own (intent-keys.js), for
 * a box that asks for no key list and so holds no IntentKeys. Null for none.
 *
 * @param {string|null|undefined} dir
 * @returns {{ kty: 'EC', crv: 'P-256', x: string, y: string }|null}
 */
export function readKeptMinterKey(dir) {
  if (!dir) return null;
  try {
    const k = JSON.parse(readFileSync(path.join(dir, MINTER_KEY_FILE), 'utf8'));
    return k?.kty === 'EC' && k?.crv === 'P-256' && typeof k.x === 'string' && typeof k.y === 'string' ? { kty: 'EC', crv: 'P-256', x: k.x, y: k.y } : null;
  } catch {
    return null;
  }
}
