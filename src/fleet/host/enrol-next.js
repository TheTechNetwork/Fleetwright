// What to tell somebody once the coordinator knows their host.
//
// Separated from the doing so it can be tested, because the wrong answer here
// is not a crash — it is a confidently printed instruction that wastes
// somebody's time, which no smoke test notices.
//
// The instruction it replaces was "Start the sidecar: sudo systemctl restart
// fleetwright-sidecar", printed unconditionally. On the common path that is
// wrong: enrolment registers the public half of a key the running sidecar is
// ALREADY signing with, it re-signs a fresh nonce on every dial, and the
// transport retries for ever with a backoff capped at MAX_BACKOFF_MS. A sidecar
// that is up connects by itself. Telling somebody to restart a healthy service,
// as root, to achieve what it was about to do anyway, teaches them the tool does
// not know what it is doing.

/**
 * How to start the sidecar's service on this operating system, by hand.
 *
 * ON A MAC IT IS launchd's, NOT systemd's. This printed `sudo systemctl start
 * fleetwright-sidecar` on every box, and a Mac has no systemctl: the one
 * instruction the box gave was a command not found. A LaunchDaemon that is
 * not running is one launchd does not hold (KeepAlive restarts any it does),
 * so the start is a bootstrap of its plist — and `kickstart` would only
 * answer that the service is not loaded. By absolute path: sudo looks a bare
 * name up on the caller's PATH, which on a Mac starts with Homebrew's.
 *
 * @param {string} [platform]
 */
export function startCommand(platform = process.platform) {
  return platform === 'darwin'
    ? 'sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/network.thetech.fleetwright-sidecar.plist'
    : 'sudo systemctl start fleetwright-sidecar';
}

/**
 * How to start the sidecar's service again, by hand: after joining another
 * fleet, when the one running still holds the last one (enrolNextStep).
 *
 * @param {string} [platform]
 */
export function restartCommand(platform = process.platform) {
  return platform === 'darwin'
    ? 'sudo /bin/launchctl kickstart -k system/network.thetech.fleetwright-sidecar'
    : 'sudo systemctl restart fleetwright-sidecar';
}

/**
 * @param {object} o
 * @param {boolean} [o.startsNext]   the caller starts (or restarts) the sidecar right after this
 * @param {boolean} o.unitInstalled  is there a unit file (or, on a Mac, a plist) for this on this box
 * @param {string}  o.state          `systemctl is-active` output, trimmed; on a Mac, `active` when launchd says running
 * @param {boolean} o.tty            can we ask a question and get an answer
 * @param {boolean} o.quiet          caller does its own service management
 * @param {number}  o.maxBackoffMs   the transport's reconnect ceiling
 * @param {string}  [o.platform]     process.platform, for which command starts it
 * @param {boolean} [o.joined]       this enrolment joined another fleet (left-fleet.js joiningAnother)
 * @returns {{ kind: 'caller-starts'|'connects-itself'|'no-service'|'offer-start'|'tell-start'|'tell-restart', text: string }}
 */
export function enrolNextStep({ startsNext = false, unitInstalled, state, tty, quiet, maxBackoffMs, platform = process.platform, joined = false }) {
  // THE INSTALLER STARTS IT NEXT, so there is nothing to tell anybody. A Mac
  // installed from the phone's line printed "The sidecar is not running" and
  // the command that starts it, and a moment later "fleetwright-sidecar
  // running": the installer enrols before it starts the sidecar (install.sh,
  // "Enrol BEFORE starting the sidecar"), so the sidecar is always stopped
  // here, and its own next line says whether it came up. Linux the same.
  if (startsNext) return { kind: 'caller-starts', text: '' };

  // Not an installed box at all — a checkout, a container, a Mac. `systemctl
  // is-active` answers "inactive" for a unit it has never heard of (exit 4), so
  // the state alone cannot tell these apart, and naming a unit that does not
  // exist is worse than naming nothing.
  if (!unitInstalled) {
    return { kind: 'no-service', text: 'The sidecar will connect the next time it dials the coordinator.' };
  }

  // A SIDECAR RUNNING FOR THE FLEET THIS MACHINE LEFT holds that fleet's id
  // and address in memory, and one whose fleet was deleted dials once a day:
  // it does not connect by itself, and this is the one case where the verb
  // is `restart`.
  if (joined && (state === 'active' || state === 'activating' || state === 'reloading')) {
    return { kind: 'tell-restart', text: `The sidecar is still running for the fleet this machine left. Start it again to join this one:  ${restartCommand(platform)}` };
  }
  if (state === 'active' || state === 'activating' || state === 'reloading') {
    const secs = Math.round(maxBackoffMs / 1000);
    return {
      kind: 'connects-itself',
      text: `Nothing else to do — the sidecar is running and will connect within ${secs}s.`,
    };
  }

  // Not running. The verb is `start`, never `restart`.
  if (quiet || !tty) {
    return { kind: 'tell-start', text: `The sidecar is not running.  ${startCommand(platform)}` };
  }
  return { kind: 'offer-start', text: 'The sidecar is not running. Start it now?' };
}
