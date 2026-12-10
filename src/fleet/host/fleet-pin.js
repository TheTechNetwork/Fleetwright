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
// operator changes it, by editing the file it is pinned in.
//
// PINNED IN THE BOX'S OWN ENV FILE, as FLEETWRIGHT_FLEET_ID: the sidecar owns
// /etc/fleetwright-sidecar.env (install.sh chowns it to the sidecar's
// account), its unit opens that one file for writing (ReadWritePaths=), and
// the line is where an operator already looks to see what a box was told to
// be. config.js reads it back at the next start, and install.sh keeps it on
// every upgrade. Where the file cannot be written (a unit from before this,
// a Mac whose /etc the account does not own, a runner with no file at all)
// the pin goes in the sidecar's own state directory instead, beside its key,
// and health names which file holds it. Where neither can be written it is
// held in memory and health says so: a box that restarts then takes the
// first fleet it is told again.
//
// C-5. `id` null is a box no coordinator has named a fleet to, which is every
// box behind a coordinator in single mode (today's production, every fork):
// it checks v1 signatures alone, as every box did before 27.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { FLEET_ID_RE } from '../protocol/intents.js';
import { setEnvValueOnce } from '../../core/env-file.js';

/** The env line a box's fleet is pinned in. */
export const FLEET_ENV_KEY = 'FLEETWRIGHT_FLEET_ID';
/** Where it is pinned when the env file cannot be written: the sidecar's own state directory. */
export const FLEET_FILE = 'fleet-id';

export class FleetPin {
  /**
   * @param {{ id?: string|null, envFile?: string|null, dir?: string|null, now?: () => number,
   *   log?: { info: (s: string) => void, warn: (s: string) => void } }} opts
   *   `id` FLEETWRIGHT_FLEET_ID as the process started with it (config.js,
   *   which refuses one that is not an id); `envFile` the file that came
   *   from; `dir` the sidecar's state directory
   */
  constructor({ id = null, envFile = null, dir = null, now = () => Date.now(), log = { info() {}, warn() {} } } = {}) {
    this.envFile = envFile;
    this.stateFile = dir ? path.join(dir, FLEET_FILE) : null;
    this.now = now;
    this.log = log;
    /** @type {string|null} the fleet this box is in, or null when none has been named */
    this.id = null;
    /** @type {string|null} the file the pin is in; null with an id is a pin held in memory */
    this.pinnedIn = null;
    /** @type {{ id: string, at: number }|null} the last fleet a coordinator named that is not this one */
    this.refused = null;
    /** @type {string|null} a sentence, for health, when the pin could not be written where it belongs */
    this.problem = null;
    if (id && FLEET_ID_RE.test(id)) {
      this.id = id;
      this.pinnedIn = envFile;
    } else if (this.stateFile) {
      try {
        const kept = readFileSync(this.stateFile, 'utf8').trim();
        if (FLEET_ID_RE.test(kept)) {
          this.id = kept;
          this.pinnedIn = this.stateFile;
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

  /** @param {string} fleet @returns {'refused'} */
  #refuse(fleet) {
    const fresh = this.refused?.id !== fleet;
    this.refused = { id: fleet, at: this.now() };
    if (fresh) {
      this.log.warn(
        `sidecar: the coordinator says this box is in fleet ${fleet}, and it is pinned to fleet ${this.id}${this.pinnedIn ? ` in ${this.pinnedIn}` : ''}; ` +
          `refused (fleet_changed). Signatures are still checked against ${this.id}. Only editing ${this.pinnedIn ?? 'the pin'} changes it.`,
      );
    }
    return 'refused';
  }

  /** @param {string} fleet @returns {'pinned'|'refused'} */
  #pin(fleet) {
    /** @type {string[]} */
    const why = [];
    if (this.envFile) {
      try {
        const r = setEnvValueOnce(this.envFile, FLEET_ENV_KEY, fleet);
        // SOMEBODY WROTE ONE SINCE THIS PROCESS STARTED: the file is the word.
        if (!r.wrote) {
          if (!FLEET_ID_RE.test(r.held)) {
            this.problem = `${this.envFile} gives ${FLEET_ENV_KEY} a value that is not a fleet’s id, so this box took no fleet; fix or remove that line and restart the sidecar`;
            this.log.warn(`sidecar: ${this.problem}`);
            this.refused = { id: fleet, at: this.now() };
            return 'refused';
          }
          this.id = r.held;
          this.pinnedIn = this.envFile;
          return r.held === fleet ? 'pinned' : this.#refuse(fleet);
        }
        return this.#kept(fleet, this.envFile);
      } catch (e) {
        why.push(`${this.envFile}: ${/** @type {Error} */ (e).message}`);
      }
    }
    if (this.stateFile) {
      try {
        mkdirSync(path.dirname(this.stateFile), { recursive: true });
        writeFileSync(`${this.stateFile}.part`, `${fleet}\n`, { mode: 0o600 });
        renameSync(`${this.stateFile}.part`, this.stateFile);
        return this.#kept(fleet, this.stateFile, why);
      } catch (e) {
        why.push(`${this.stateFile}: ${/** @type {Error} */ (e).message}`);
      }
    }
    return this.#kept(fleet, null, why);
  }

  /** @param {string} fleet @param {string|null} file @param {string[]} [why] @returns {'pinned'} */
  #kept(fleet, file, why = []) {
    this.id = fleet;
    this.pinnedIn = file;
    const because = why.length ? ` (${why.join('; ')})` : '';
    this.problem = !file
      ? `the fleet is held in memory only, so a restart takes the first fleet it is told again${because}`
      : because ? `the fleet is pinned in ${file}, because it could not be written in the env file${because}` : null;
    this.log.info(`sidecar: this box is in fleet ${fleet}, pinned ${file ? `in ${file}` : 'in memory only'}`);
    return 'pinned';
  }

  /** For this box's health. */
  report() {
    return {
      id: this.id,
      pinnedIn: this.pinnedIn,
      ...(this.refused ? { refused: { id: this.refused.id, at: this.refused.at, code: 'fleet_changed' } } : {}),
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }
}
