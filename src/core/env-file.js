// Load a systemd EnvironmentFile into process.env.
//
// WHY THIS EXISTS AS A MODULE
//
// Each of these services is configured by an /etc file that systemd hands to
// the unit with EnvironmentFile=. systemd reads it as root before dropping to
// User=, so THE SERVICE ALWAYS WORKS. A person running the same binary from a
// shell gets nothing: their shell has never heard of that file.
//
// So every CLI subcommand — enrol, doctor, identity — has to load it for
// itself, and until now only bin/fleetwright did. `fleetwright-sidecar enrol`
// therefore reported "FLEETWRIGHT_COORDINATOR_URL is not set" on a box where
// the URL was sitting in /etc/fleetwright-sidecar.env, correctly, having just
// been written by the installer that printed the command to run.
//
// It stayed hidden because every caller inside the project already passed the
// value explicitly: the installer enrols with the variables spelled out on the
// command line. The only path that went through the environment was the one a
// human types, which no test covers and no install exercises.
//
// Real environment variables win, so `FLEETWRIGHT_HOST_ID=x fleetwright-sidecar
// identity` still overrides the file, and systemd's own values are never
// second-guessed.

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { adoptLegacyEnv } from '../fleet/legacy-names.js';

/**
 * @param {string} file  the EnvironmentFile to read
 * @param {NodeJS.ProcessEnv} [env]  defaults to process.env; injectable for tests
 * @returns {string[]} the names actually set from the file, for diagnostics
 */
export function loadEnvFile(file, env = process.env) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    // Not installed system-wide, or not readable by this user. Both are normal
    // — a checkout run from a working tree has no /etc file at all — so this is
    // not an error. What IS worth saying is when a required value is missing,
    // and that is the caller's job, where it can name the value.
    return [];
  }

  const set = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
    if (env[key] !== undefined) continue; // the real environment wins
    // systemd strips one layer of surrounding quotes; match that exactly,
    // otherwise a quoted value works as a service and not from a shell.
    env[key] = line
      .slice(eq + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
    set.push(key);
  }
  // A file written before the rename says AGENT_HUB_X; the code reads
  // FLEETWRIGHT_X. See src/fleet/legacy-names.js.
  adoptLegacyEnv(env);
  return set;
}

/**
 * Give KEY a value in an env file, in place, unless the file already gives it
 * one: the one value a running process writes into its own EnvironmentFile,
 * the fleet a box is pinned to (src/fleet/host/fleet-pin.js).
 *
 * IN PLACE, NEVER BY RENAME. The sidecar's unit leaves /etc read-only but for
 * this one file (ProtectSystem=full, ReadWritePaths= in
 * install/fleetwright-sidecar.service), and a file opened up that way can be
 * written but not replaced. So a key the file does not name is APPENDED,
 * which cannot lose a byte of what is there, after a newline when the file
 * does not end in one (install.sh's set_env says what gluing two lines
 * together cost). Only a key the file names with nothing after the `=` has
 * the file rewritten, to fill that line.
 *
 * A VALUE THE FILE ALREADY GIVES IS NEVER REPLACED. It is somebody's: whoever
 * edited the file since the process started, or the process itself before a
 * restart. It is handed back as `held`, read as systemd reads it (the last
 * line naming the key, one layer of quotes off), for the caller to decide
 * against.
 *
 * A FILE THAT IS NOT THERE IS NOT MADE, and that throws like a file that
 * cannot be written: a box run without one keeps its settings elsewhere, and
 * an env file appearing in /etc because of a frame is not something anybody
 * set up.
 *
 * @param {string} file
 * @param {string} key  an env name
 * @param {string} value  one line, no quotes: it is written bare
 * @returns {{ wrote: true } | { wrote: false, held: string }}
 */
export function setEnvValueOnce(file, key, value) {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new TypeError(`${key} is not an env name`);
  if (!/^[^\s'"\\]+$/.test(value)) throw new TypeError(`${key} takes one word with no quote, backslash or space`);
  const text = readFileSync(file, 'utf8');
  const named = text.split('\n').map((raw) => raw.trim()).filter((line) => line.startsWith(`${key}=`));
  const held = named.map((line) => line.slice(key.length + 1).trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean).at(-1);
  if (held) return { wrote: false, held };
  if (named.length) {
    writeFileSync(file, text.replace(new RegExp(`^[ \\t]*${key}=.*$`, 'gm'), `${key}=${value}`));
  } else {
    appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${key}=${value}\n`);
  }
  return { wrote: true };
}
