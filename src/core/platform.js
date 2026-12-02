// What this box is, as far as the things an operating system decides go.
//
// THE `platform` BLOCK ON /api/state AND ON THE HEALTH FRAME, and the one
// place its answers are worked out. The phones draw a Mac's machine page from
// it — no sandbox, no system upgrades, no reboot, and whether "Restart to
// apply" and "puts it back on its own" may be said at all — and the
// coordinator refuses a reboot or an upgrade to a box that says
// "unavailable" here. Absent on an older box, which every reader takes as
// cannot tell, never as available (the macOS contract, shared by every layer
// of the round that made this).
//
// EVERY ANSWER IS ABOUT WHAT IS SO, NOT WHAT IS CONFIGURED. `selfRestart` is
// whether something will bring this process back when it exits, which only
// the supervisor that started it can say; `autoRevert` is whether the
// watchdog that reverts an update is on the disk and the window it needs is
// not zero. A field this file cannot read the truth of is not in this block.

import { existsSync } from 'node:fs';

/**
 * The commit-confirm watchdog's script, root's and outside the release tree
 * (install.sh): /usr/local/sbin on Linux, /Library/Fleetwright on a Mac,
 * whose /usr/local/sbin is Homebrew's on Intel.
 */
export const CONFIRM_BIN = Object.freeze({
  linux: '/usr/local/sbin/fleetwright-confirm',
  darwin: '/Library/Fleetwright/fleetwright-confirm',
});

/** What starts it on a clock: the systemd timer, or the LaunchDaemon on a Mac. */
export const CONFIRM_CLOCK = Object.freeze({
  linux: '/etc/systemd/system/fleetwright-confirm.timer',
  darwin: '/Library/LaunchDaemons/network.thetech.fleetwright-confirm.plist',
});

/**
 * Which operating system, in the contract's two words. A box is one or the
 * other; anything that is not a Mac is answered as Linux, which is what the
 * rest of this product assumes about it already.
 *
 * @param {string} [platform]
 * @returns {'linux'|'darwin'}
 */
export function hostOs(platform = process.platform) {
  return platform === 'darwin' ? 'darwin' : 'linux';
}

/**
 * What started this process and brings it back when it exits.
 *
 * systemd says so itself: INVOCATION_ID is set for every service it starts,
 * the cheapest reliable signal there is and better than guessing from PPID.
 * launchd says nothing, so the plists say it for it
 * (FLEETWRIGHT_SUPERVISOR=launchd, install/fleetwright.plist) — a Mac's hub
 * used to answer "Not running under systemd, so this cannot restart itself"
 * while KeepAlive stood ready to bring it straight back.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'systemd'|'launchd'|'none'}
 */
export function supervisor(env = process.env) {
  if (env.INVOCATION_ID) return 'systemd';
  if (env.FLEETWRIGHT_SUPERVISOR === 'launchd') return 'launchd';
  return 'none';
}

/**
 * Can this process restart itself to apply an update — exit, and be brought
 * back on the new code? Only under a supervisor that brings it back.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function canSelfRestart(env = process.env) {
  return supervisor(env) !== 'none';
}

/**
 * Is the watchdog that puts an update back installed: its script, and the
 * clock that runs it on this operating system. Both, because either alone
 * reverts nothing.
 *
 * @param {{ platform?: string, exists?: (p: string) => boolean }} [opts]
 */
export function watchdogInstalled({ platform = process.platform, exists = existsSync } = {}) {
  const os = hostOs(platform);
  return exists(CONFIRM_BIN[os]) && exists(CONFIRM_CLOCK[os]);
}

/**
 * The `platform` block, exactly the contract's fields and nothing else: the
 * coordinator drops a field it does not know rather than default it.
 *
 * `autoRevert` is the watchdog installed AND a trial window that is not zero:
 * with FLEETWRIGHT_UPDATE_CONFIRM_MS=0 no trial is ever armed, so the
 * watchdog has nothing to put back and saying it would is the claim C-5 is
 * about. On a Mac the three things a Mac does not do are said as such — no
 * session sandbox (podman there is a Linux VM, with no Xcode in it), no
 * system upgrades, and no reboot, because FileVault leaves a Mac rebooted
 * from afar at its unlock screen with nobody to type the password.
 *
 * @param {{ updateConfirmMs?: number|null }} [cfg]
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, exists?: (p: string) => boolean }} [opts]
 */
export function platformFacts(cfg = {}, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const os = hostOs(platform);
  const mac = os === 'darwin';
  const windowOn = cfg.updateConfirmMs === undefined || cfg.updateConfirmMs === null || cfg.updateConfirmMs > 0;
  return {
    os,
    service: supervisor(env),
    selfRestart: canSelfRestart(env),
    autoRevert: windowOn && watchdogInstalled({ platform, exists }),
    sandbox: mac ? 'unavailable' : 'available',
    systemUpgrades: mac ? 'unavailable' : 'available',
    reboot: mac ? 'unavailable' : 'available',
  };
}

/**
 * What `/sandbox` says on a Mac, asked or told: there is no image to choose.
 * The coordinator still sends the verb to a Mac and the fleet's tools offer
 * it, so the hub is where the honest answer lives.
 */
export const MAC_NO_SESSION_IMAGE = 'Sessions on this Mac run without a container, so there is no session image to choose.';
