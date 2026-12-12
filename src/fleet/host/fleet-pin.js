// Which fleet this box is in, and why it keeps the first one it was told
// (protocol 27, CONTRACT-T §15.12).
//
// WHAT IT IS FOR. One coordinator may hold several fleets, and two of them
// may each have a box called `pi`. A person's device signs the fleet's id
// beside the box's name (intent-signature.js, v2), and a box checks a
// signature against the fleet it is in, so a signature made for `pi` in one
// fleet does not hold at `pi` in another. The box learns its fleet from the
// coordinator, in a config frame (`fleet`, config-frame.js).
//
// THE COORDINATOR'S WORD ONCE, AND NEVER AGAIN. A coordinator that could
// change which fleet a box is in could make it take another fleet's
// signatures, which is the thing the id is there to stop. So the first fleet
// a box is told is PINNED, and a frame naming another one later is refused:
// the connection is kept, the box goes on checking against the fleet it
// pinned, and its health says `fleet_changed` until somebody looks. Only an
// operator changes it.
//
// PINNED IN THE SIDECAR'S OWN STATE DIRECTORY, as `fleet-id` beside its key,
// and nowhere in /etc. It used to be written into the box's env file, which
// meant opening that file to the sidecar for writing (ReadWritePaths=): the
// same file holds FLEETWRIGHT_REQUIRE_SIGNED and FLEETWRIGHT_ADMINS, the
// settings that exist so that nothing reaching the sidecar can choose them,
// and a sidecar that can rewrite them can be talked out of them. Now the unit
// keeps /etc read-only to it and the env file is read and never written.
//
// THE OPERATOR'S WORD WINS. FLEETWRIGHT_FLEET_ID in the env file, set by
// hand, is the fleet the box is in, whatever `fleet-id` says: that is how an
// operator moves a box to another fleet, or pins it before any coordinator
// has said. Without it, `fleet-id` is read; without either, the box takes the
// first fleet it is told and writes `fleet-id`. Where that cannot be written
// it is held in memory and health says so: a box that restarts then takes the
// first fleet it is told again.
//
// HEALTH SAYS WHERE IN A WORD (`env`, `state`, `memory`), never as a path or
// an error from the filesystem: health is read by every member of the fleet,
// and how this box lays out its disk is its operator's to read in its log.
//
// C-5. `id` null is a box no coordinator has named a fleet to, which is every
// box behind a coordinator in single mode (today's production, every fork):
// it checks v1 signatures alone, as every box did before 27.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { FLEET_ID_RE } from '../protocol/intents.js';

/** The env line an operator pins a box's fleet with by hand. */
export const FLEET_ENV_KEY = 'FLEETWRIGHT_FLEET_ID';
/** Where the sidecar pins the first fleet it is told: its own state directory. */
export const FLEET_FILE = 'fleet-id';

/** @typedef {'env'|'state'|'memory'} PinnedIn */

export class FleetPin {
  /**
   * @param {{ id?: string|null, dir?: string|null, now?: () => number,
   *   log?: { info: (s: string) => void, warn: (s: string) => void } }} opts
   *   `id` FLEETWRIGHT_FLEET_ID as the process started with it (config.js,
   *   which refuses one that is not an id); `dir` the sidecar's state directory
   */
  constructor({ id = null, dir = null, now = () => Date.now(), log = { info() {}, warn() {} } } = {}) {
    this.stateFile = dir ? path.join(dir, FLEET_FILE) : null;
    this.now = now;
    this.log = log;
    /** @type {string|null} the fleet this box is in, or null when none has been named */
    this.id = null;
    /** @type {PinnedIn|null} where the pin is, in a word; null with no pin */
    this.pinnedIn = null;
    /** @type {{ id: string, at: number }|null} the last fleet a coordinator named that is not this one */
    this.refused = null;
    if (id && FLEET_ID_RE.test(id)) {
      this.id = id;
      this.pinnedIn = 'env';
    } else if (this.stateFile) {
      try {
        const kept = readFileSync(this.stateFile, 'utf8').trim();
        if (FLEET_ID_RE.test(kept)) {
          this.id = kept;
          this.pinnedIn = 'state';
        }
      } catch { /* none pinned yet */ }
    }
  }

  /**
   * A coordinator says this box is in `fleet`. Taken and pinned when the box
   * is in none; refused when it is in another. Never throws.
   *
   * @param {string} fleet  already shaped by readConfigFrame
   * @returns {'pinned'|'same'|'refused'}
   */
  told(fleet) {
    if (!FLEET_ID_RE.test(fleet)) return 'refused';
    if (this.id === fleet) return 'same';
    if (this.id) return this.#refuse(fleet);
    return this.#pin(fleet);
  }

  /** Where the pin is, for the log, which only the box's operator reads. */
  #where() {
    return this.pinnedIn === 'env' ? `${FLEET_ENV_KEY} in the sidecar's env file`
      : this.pinnedIn === 'state' ? String(this.stateFile)
        : 'memory only';
  }

  /** @param {string} fleet @returns {'refused'} */
  #refuse(fleet) {
    const fresh = this.refused?.id !== fleet;
    this.refused = { id: fleet, at: this.now() };
    if (fresh) {
      this.log.warn(
        `sidecar: the coordinator says this box is in fleet ${fleet}, and it is pinned to fleet ${this.id} (${this.#where()}); ` +
          `refused (fleet_changed). Signatures are still checked against ${this.id}. To move it, set ${FLEET_ENV_KEY} in the sidecar's env file and restart it.`,
      );
    }
    return 'refused';
  }

  /** @param {string} fleet @returns {'pinned'} */
  #pin(fleet) {
    this.id = fleet;
    this.pinnedIn = 'memory';
    if (this.stateFile) {
      try {
        mkdirSync(path.dirname(this.stateFile), { recursive: true });
        writeFileSync(`${this.stateFile}.part`, `${fleet}\n`, { mode: 0o600 });
        renameSync(`${this.stateFile}.part`, this.stateFile);
        this.pinnedIn = 'state';
      } catch (e) {
        this.log.warn(`sidecar: could not write ${this.stateFile} (${/** @type {Error} */ (e).message}), so fleet ${fleet} is held in memory only: a restart takes the first fleet it is told again`);
      }
    }
    this.log.info(`sidecar: this box is in fleet ${fleet}, pinned in ${this.#where()}`);
    return 'pinned';
  }

  /** For this box's health: the id, where it is pinned in a word, and a refusal since. */
  report() {
    return {
      id: this.id,
      pinnedIn: this.pinnedIn,
      ...(this.refused ? { refused: { id: this.refused.id, at: this.refused.at, code: 'fleet_changed' } } : {}),
    };
  }
}
