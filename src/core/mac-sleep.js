// Whether this Mac goes to sleep, and the one line that stops it.
//
// A MAC THAT SLEEPS IS A BOX THAT IS NOT THERE: its sessions stop, its
// sidecar drops off the fleet, and the phone shows it offline until somebody
// wakes it. How a person's Mac sleeps is their decision, so neither the
// installer nor `doctor` changes it (the macOS contract, decision 6). Both say
// so, in the same words, with the same command: install.sh prints PMSET_FIX
// at the end of a run and `fleetwright doctor` prints it beside the warning,
// and test/mac-host.test.js holds the two to one line.
//
// `-c`: on power. A Mac mini is always on power; a laptop kept as a box is
// plugged in, and one on its battery is better left to sleep than drained.

/** The command that keeps this Mac awake on power. */
// By absolute path: sudo looks a bare name up on the caller's PATH, which on
// a Mac starts with Homebrew's, a directory the box's account may own.
export const PMSET_FIX = 'sudo /usr/bin/pmset -c sleep 0';

/**
 * The idle minutes before this Mac sleeps, out of `pmset -g`, whose settings
 * in use are one per line (` sleep                1 (sleep prevented by …)`).
 * 0 is never; null is a reply with no sleep line, which is cannot tell.
 *
 * @param {string} text
 * @returns {number|null}
 */
export function sleepMinutes(text) {
  const m = /^\s*sleep\s+(\d+)\b/m.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}
