// Moving a checkout onto packaged releases, from the app.
//
// THE LAST THING ABOUT UPDATING THAT NEEDED A SHELL. A packaged box updates by
// fetching a tarball, checking a sha256 and moving a symlink — all of it as the
// service user. A CHECKOUT cannot get there on its own: becoming packaged means
// rewriting systemd units and reloading the daemon, and the service is
// unprivileged on purpose.
//
// So there is one narrow sudoers rule, and everything about it is written to be
// reviewable. /usr/local/sbin/fleetwright-migrate is root-owned and takes no
// arguments; the install tree is NOT a candidate for it, because the service
// user can write that tree — it has to, in order to unpack releases into it —
// and a rule naming a script the caller can rewrite is root with extra steps.
//
// What this module does is decide WHETHER and report WHAT HAPPENED. The
// judgement of whether a release is worth taking is decideRelease's, reached
// through checkRelease, so a migration cannot be offered for a release the box
// would then refuse.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { requestRestart } from './restart-watch.js';
import { recordUpdateOutcome } from './update-outcome.js';
import { APT_REPAIR } from './apt-release.js';

export const MIGRATE_BIN = '/usr/local/sbin/fleetwright-migrate';

/*
 * A MAC HAS THE HELPER NOW, and is told what every other box is told. This
 * file used to carry a sentence of its own for a Mac — "there is no helper to
 * install ... the root half of an update is the installer itself, run by
 * hand" — because install.sh skipped the helper on Darwin. It installs it
 * there now (install/fleetwright-migrate has a launchd branch, with the same
 * one-line sudoers rule), so a Mac without one is a Mac installed before
 * that, and re-running the installer once is exactly what puts it there.
 */

/**
 * Can this box be moved onto packaged releases, and is there one to move to?
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ packaged?: boolean }} status what updateStatus said — `packaged`
 *   is absent on a checkout, which is the shape updateStatus really returns
 * @param {{ available: string|null, configured: boolean }} release what checkRelease found
 * @param {{ exists?: (p: string) => boolean }} [opts]
 * @returns {{ can: boolean, reason: string, message: string }}
 */
export function migrationState(cfg, status, release, { exists = existsSync } = {}) {
  if (status.packaged) {
    return { can: false, reason: 'packaged', message: 'This box already installs packaged releases.' };
  }
  if (!release.configured) {
    return {
      can: false,
      reason: 'unconfigured',
      message:
        'This box does not know where its releases come from, so there is nothing to move it to.\n' +
        'Re-run the installer as root with --upgrade, and FLEETWRIGHT_RELEASE_MANIFEST=<manifest URL> if it cannot\n' +
        'work the address out. Root moves a box only to an address the installer recorded, never to one in /etc/fleetwright.env.',
    };
  }
  // THE GRANT IS CHECKED BEFORE IT IS OFFERED. A button that fails with "sudo:
  // a password is required" has told somebody nothing they can act on from a
  // phone, and the remedy is one command on the box — so name it here, where
  // whoever is reading can pass it on, rather than after they have tapped.
  if (!exists(MIGRATE_BIN)) {
    return {
      can: false,
      reason: 'no_helper',
      message:
        `${MIGRATE_BIN} is not installed on this box, so it cannot move itself.\n` +
        'Re-run the installer with --upgrade and it will put it there.',
    };
  }
  if (!release.available) {
    return {
      can: false,
      reason: 'nothing_waiting',
      message: 'This box is a checkout, and there is no release waiting that it could move to.',
    };
  }
  return {
    can: true,
    reason: 'ready',
    message:
      `This box is a git checkout. ${release.available} is waiting as a package.\n` +
      'Applying an update will move it onto packaged releases — after which updates are a ' +
      'download and a symlink, with no checkout to drift.',
  };
}

/**
 * Do it.
 *
 * Synchronous and slow — it downloads a release and re-runs the installer —
 * which is why the caller only reaches this on an explicit apply and never on a
 * check. Twenty minutes is the timeout because the installer may build a
 * sandbox image on the way through, and a migration killed halfway is worse
 * than one that took a while.
 *
 * @param {{ run?: typeof spawnSync }} [opts]
 */
export function migrate({ run = spawnSync } = {}) {
  // `sudo -n`: never prompt. There is no terminal here and a sudo waiting for a
  // password would hang until the timeout with nothing to show for it.
  const r = run('sudo', ['-n', MIGRATE_BIN], { encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.status === 0) {
    return {
      ok: true,
      // The tail, because the installer's output is long and what somebody
      // needs is how it ended.
      text: `Moved onto packaged releases.\n\n${out.split('\n').slice(-12).join('\n')}`,
    };
  }
  return {
    ok: false,
    text:
      `The migration failed.\n\n${out.split('\n').slice(-12).join('\n') || `sudo exited ${r.status}`}\n\n` +
      'Nothing was switched over: the units still point at the checkout, and this box is ' +
      'running exactly what it was running before.',
  };
}


/**
 * The whole answer for `/update` on a box that is still a checkout, or null
 * when there is nothing to say and git should have its turn.
 *
 * HERE RATHER THAN IN commands.js, and not for tidiness. The branch this
 * replaces was four returns deep inside the update verb, where the only way to
 * reach it was through a dispatch that does real network I/O and a real
 * `existsSync` — so it was code nothing executed, which the coverage gate said
 * out loud on the first run after it landed. Moved here it takes injections and
 * is tested directly.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ packaged?: boolean }} status
 * @param {{ available: string|null, configured: boolean }} release
 * @param {{ apply?: boolean, check?: boolean, exists?: (p: string) => boolean, run?: typeof spawnSync }} opts
 * @returns {{ ok: boolean, text: string, buttons?: Array<{label: string, command: string}> }|null}
 */
export function migrationReply(cfg, status, release, { apply = false, check = false, exists = existsSync, run = spawnSync } = {}) {
  if (status.packaged || !cfg.releaseManifest) return null;
  const m = migrationState(cfg, status, release, { exists });

  if (m.can) {
    // THE SAME CHECK/APPLY SPLIT AS THE REST OF THIS SCREEN. A layout change is
    // not a thing to discover having happened, so a bare /update says what
    // would happen and only an explicit apply does it.
    if (!apply) {
      return {
        ok: true,
        text: `${m.message}\n\n/update --apply to do it.`,
        buttons: [{ label: 'Move to packaged releases', command: '/update --apply' }],
      };
    }
    return migrate({ run });
  }

  // Two of the four refusals are worth saying even though the git path still
  // works, because they are the REASON this box is still a checkout and both
  // name a fix. `packaged` cannot be reached from here and `nothing_waiting` is
  // not news — git has the better answer for those.
  if (check && (m.reason === 'no_helper' || m.reason === 'unconfigured')) {
    return { ok: true, text: m.message };
  }
  return null;
}

/**
 * Whether the helper's output says an installer ran, which is the only thing
 * that makes exit 0 mean what the heal claims it means.
 *
 * Both of the helper's routes announce the installer before they run it —
 * "running the installer from the verified release, with --repair" on a box
 * already at the manifest's version, and "running the installer from the
 * verified release" on one being brought forward — and the words are the
 * helper's own, from install/fleetwright-migrate. A helper that says neither
 * and exits 0 is one from before those words existed, and it did nothing.
 *
 * @param {string} out  the helper's stdout and stderr, together
 * @returns {boolean}
 */
export function ranInstaller(out) {
  return /running the installer/.test(out);
}

/**
 * Whether root's half of this box is the release's, read without root.
 *
 * THE FACT A JOURNAL HELD AND A PHONE DID NOT. The helper is what every update
 * runs as root, and the installer is the only thing that writes it — so a
 * helper that the installer never refreshed is a box whose updates restart
 * the services and refresh nothing root owns, and the only place that said
 * so was a warning in fleetwright's journal, on a box whose owner does not
 * want to open a shell to read it. This is the same fact as a value the
 * health frame can carry.
 *
 * COMPARED, NOT VERSIONED. The helper carries no version of its own, and
 * inventing one would be a number to keep in step with a file. The release
 * ships its copy under install/, the installer writes exactly that copy, and
 * after a heal that ran the two are the same bytes. Different bytes is a
 * heal that did not run the installer, on this release or an earlier one.
 *
 * Against the tree THIS PROCESS runs, not `current`: between an update's
 * symlink swap and the heal that follows, `current` is newer than the helper
 * for a few seconds, and a frame in that window would call a healthy box
 * stale. The running tree's copy is what the last heal that restarted this
 * process installed, so a mismatch there is a heal that did not.
 *
 * Three answers, and null is CANNOT TELL: no helper on the box, or a tree
 * with no copy to compare against, which is a checkout or a very old release.
 * Neither is "stale".
 *
 * @param {{ installRoot: string, bin?: string, read?: (p: string) => Buffer }} opts
 * @returns {'current'|'stale'|null}
 */
export function helperState({ installRoot, bin = MIGRATE_BIN, read = (p) => readFileSync(p) }) {
  let installed;
  let shipped;
  try {
    installed = read(bin);
  } catch {
    return null;
  }
  try {
    shipped = read(path.join(installRoot, 'install', 'fleetwright-migrate'));
  } catch {
    return null;
  }
  return installed.equals(shipped) ? 'current' : 'stale';
}

/**
 * The one command, for the one time it is needed.
 *
 * NOT A COPY OUT OF THE RELEASE TREE, which is what this was:
 * `sudo install … <install dir>/install/fleetwright-migrate /usr/local/sbin/…`.
 * That tree is the service user's — applyRelease unpacks into it as them —
 * so the sentence told a person to take a file the service user can rewrite
 * and install it, as root, at the one path sudoers lets the service user run
 * as root. It is #1188's hole, handed over as advice.
 *
 * A verified installer run is what refreshes the helper, from its own tree:
 * apt's package on an apt box, and on any other the one-liner, which fetches
 * and checks a release and runs ITS installer. `--repair` asks nothing and
 * puts back only what this box already agreed to.
 *
 * Including on a converted box, which keeps its old checkout and so used to
 * send the one-liner down the checkout route: root's git in the service
 * user's repository, then their install.sh. bootstrap.sh now uses a checkout
 * as root only when root owns it outright, and a box whose units run the
 * release fetches the release. Only packaged boxes are shown this; a checkout
 * box's /update names its own way (commands.js, checkoutNote).
 *
 * @param {{ releaseSource?: string }} [cfg]
 */
export function helperRefreshCommand(cfg) {
  if (cfg?.releaseSource === 'apt') return APT_REPAIR;
  // /bin/sh, not `sh`: sudo finds a bare name on the caller's PATH, which on
  // a Mac starts with Homebrew's, the box account's to fill.
  return 'curl -fsSL <your coordinator>/install | sudo /bin/sh -s -- --repair';
}

/**
 * The sentence a screen shows for a stale helper, or null when there is
 * nothing to say.
 *
 * Says what it costs — updates still land and the services still restart,
 * because the marker does not depend on the helper — before it says what to
 * type, so that the reader knows this is one command and not a broken box.
 *
 * @param {'current'|'stale'|null|undefined} state
 * @param {{ releaseSource?: string }} [cfg]
 * @returns {string|null}
 */
export function describeHelper(state, cfg) {
  if (state !== 'stale') return null;
  return (
    'The update helper on this box is older than the release it runs, so an update restarts the services ' +
    'and refreshes nothing root owns: the units, the hook and the sudoers rules stay as an earlier installer ' +
    `left them. One shell command puts it right, once — every update after it keeps it current:\n${helperRefreshCommand(cfg)}`
  );
}

/**
 * The last thing the helper or the installer said before it stopped, as one
 * line, or null when neither said anything this can read.
 *
 * BOTH STOP THE SAME WAY: `die` prints FAIL and the reason and exits 1 —
 * `FAIL …` in the helper, an indented `  FAIL …` in install.sh, whose reasons
 * run on over indented lines. A die is the last thing either prints, so the
 * last FAIL is the one that stopped the run. Read from stderr first, where die
 * writes; on a Mac the helper copies the installer's log to stdout
 * (run_installer), so stdout is read when stderr has none.
 *
 * @param {string} text
 * @returns {string|null}
 */
function lastFailure(text) {
  const lines = String(text || '').replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  let at = lines.length - 1;
  while (at >= 0 && !/^\s*FAIL\s/.test(lines[at])) at--;
  if (at < 0) return null;
  const said = [lines[at].replace(/^\s*FAIL\s+/, '')];
  // The paragraph the FAIL opens, and no further: a reason's first paragraph
  // is the reason, and what follows a blank line is how-to (install.sh's node
  // floor names a curl line there), which a phone does not need twice.
  for (let i = at + 1; i < lines.length && lines[i].trim(); i++) said.push(lines[i]);
  let line = said.join(' ').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  if (line.length > 600) line = `${line.slice(0, 599)}…`;
  return /[.!?…]$/.test(line) ? line : `${line}.`;
}

/**
 * WHY THE HEAL STOPPED, as a reason the record keeps and a sentence a phone
 * shows. A box showed "sudo exited 1 running the helper … Finish it on the
 * box: sudo fleetwright-migrate", and running that printed the installer's own
 * reason (every node 24+ on the box was the service user's to replace) and
 * stopped at the same place: the person opened a shell to learn what the box
 * already knew, and the command the phone named could not have helped yet.
 *
 * So the reason is read from what the run printed, and the command is named
 * for what it does then:
 *
 *   system-node  install.sh's refusal to run a node the service user can
 *                replace. The command finishes it once a system node is
 *                there, and stops at the same place before.
 *   stated       any other FAIL, said in its own words. The command finishes
 *                it once that is dealt with.
 *   sudo         sudo would not run the helper for this account. Run by a
 *                person, sudo can ask for a password, so the command helps.
 *   unknown      nothing printed says why, and this says so rather than
 *                guess (C-5). Running the command shows the reason.
 *
 * @param {{ status: number|null, signal?: string|null, stdout?: string|null, stderr?: string|null }} r
 * @returns {{ reason: 'system-node'|'stated'|'sudo'|'unknown', text: string }}
 */
function healStopped(r) {
  const notRefreshed = 'the units, hook and sudoers rules were not refreshed';
  const said = lastFailure(r.stderr ?? '') ?? lastFailure(r.stdout ?? '');
  if (said && /every node \d+\+ on this box is one .+ can replace/.test(said)) {
    return {
      reason: 'system-node',
      text:
        `${notRefreshed}, because the installer stopped: ${said} Once a system node is installed, ` +
        `sudo ${MIGRATE_BIN} finishes it without waiting for an update; until then it stops at the same place`,
    };
  }
  if (said) {
    return { reason: 'stated', text: `${notRefreshed}, because the heal stopped and said: ${said} Once that is fixed, sudo ${MIGRATE_BIN} finishes it` };
  }
  const refusal = String(r.stderr ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /^sudo: |is not allowed to execute|is not in the sudoers file/.test(l));
  if (refusal) {
    return {
      reason: 'sudo',
      text: `${notRefreshed}, because sudo would not run the helper for this account (${refusal}). Finish it on the box, where sudo can ask for a password: sudo ${MIGRATE_BIN}`,
    };
  }
  const ended = r.status === null || r.status === undefined
    ? `the helper was stopped before it finished${r.signal ? ` (${r.signal})` : ''}`
    : `sudo exited ${r.status} running the helper`;
  return { reason: 'unknown', text: `${ended}, and nothing it printed says why, so ${notRefreshed}. Run it on the box to see the reason: sudo ${MIGRATE_BIN}` };
}

/**
 * After a release has been applied unprivileged, have root refresh its half.
 *
 * applyRelease fetches, verifies, unpacks and swaps `current` as the service
 * user, and that is everything an update needs — except what root owns: the
 * units, the Claude hook, the sudoers rules and the migrate helper itself. Those
 * stayed as the last installer left them, so a box could be on the newest
 * release and running units from three releases ago, and the only cure was a
 * shell. The helper heals that now: on a box already on the manifest's version
 * it unpacks a verified copy and runs that release's installer with --repair.
 *
 * DEFERRED, NOT AWAITED, and the reason is the reply. The installer restarts
 * fleetwright — this process — so a verb that waited for it would never answer
 * the phone that asked. The reply goes out first; the heal starts after the
 * same delay a restart waits for the reply to leave. If the heal cannot run,
 * the process still restarts itself so the new code applies either way: the
 * heal is the better restart, never a reason to skip one.
 *
 * THE MARKER IS WRITTEN FIRST, before the helper runs, and this is the fix for
 * a fleet that showed a box as `main-88 · up to date` while the box itself
 * said "already on main-102". This path used to restart with a bare exit: when
 * the heal failed, the hub came back on the new release and NOBODY TOLD THE
 * SIDECAR — the restart marker that restart-watch.js exists to provide was
 * only ever written by restartSelf, which the scheduled heal skips. The
 * sidecar stayed on the old release, reporting the old version, and the
 * fleet read that as current.
 *
 * Before, not after, and the order is load-bearing. The marker means "a
 * complete new tree is on disk", which is already true here — applyRelease
 * has swapped `current`. Written now, a sibling the installer restarts starts
 * AFTER the marker and ignores it; a sibling the installer failed to restart
 * started before it and picks it up within a minute. Written after the
 * installer returned, every sibling it had just restarted would restart a
 * second time for nothing.
 *
 * @param {{ run?: typeof spawnSync, exists?: (p: string) => boolean,
 *   after?: (fn: () => void) => void, restart?: () => void,
 *   mark?: typeof requestRestart, record?: typeof recordUpdateOutcome,
 *   head?: string|null, actor?: string|null, stateDir?: string|null,
 *   logger?: { warn: Function, info: Function } }} [opts]
 * @returns {{ scheduled: boolean, text: string }}
 */
export function healAfterRelease({
  run = spawnSync,
  exists = existsSync,
  after = (fn) => setTimeout(fn, 1500),
  restart = () => process.exit(0),
  mark = requestRestart,
  record = recordUpdateOutcome,
  head = null,
  actor = null,
  stateDir = null,
  logger = console,
} = {}) {
  if (!exists(MIGRATE_BIN)) {
    // AND THE SIDECAR STAYS WHERE IT IS. On a packaged Linux box it runs
    // root's copy of a verified release (install.sh, refresh_sidecar_store),
    // which this process cannot write by design — so without the root step it
    // restarts onto the release it already had. Said, because "the services
    // restart on the new code" would be true of one of them.
    return {
      scheduled: false,
      text:
        `${MIGRATE_BIN} is not installed, so the units, hook and sudoers rules this release's installer ` +
        'writes were not refreshed, and a sidecar running root\u2019s copy of a release stays on that release. ' +
        'Re-run the installer once with --upgrade and every update after it will.',
    };
  }
  after(() => {
    // Told BEFORE anything else happens. Whatever the helper does next — runs,
    // fails, is refused by sudo — every service on this box now knows there is
    // a newer tree than the one it started from.
    mark({ head: head ?? undefined, actor: actor ?? undefined, stateDir: stateDir ?? undefined });
    const r = run('sudo', ['-n', MIGRATE_BIN], { encoding: 'utf8', timeout: 20 * 60_000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const tail = out.trim().split('\n').slice(-6).join('\n');
    // WRITTEN DOWN, NOT ONLY LOGGED. The reply that promised this repair left
    // before it ran, so whatever happens next is news the phone has not had:
    // update-outcome.js keeps it and /updates says it on the machine's page,
    // beside the restart that happens regardless. Each branch names the one
    // command that finishes what it could not.
    if (r.status === 0 && ranInstaller(out)) {
      // The installer restarted the services on its way out, this one
      // included — reaching here means it did not, so do it ourselves.
      logger.info('update: the release\u2019s installer ran with --repair; restarting to apply new code');
      record(stateDir, { repair: { ok: true, text: 'the release\u2019s installer ran with --repair' } });
    } else if (r.status === 0) {
      // EXIT 0 IS NOT THE INSTALLER HAVING RUN, and this used to be the branch
      // above. A box's helper printed "already on the packaged layout, running
      // main-103 — nothing to do" and exited 0, because it was the helper from
      // before the heal existed. This logged that the installer had run with
      // --repair, restarted the hub, and left the sidecar on the tree it
      // started from, saying so on every frame. Nothing refreshes that helper
      // except the installer, and the stale helper is the one thing on the box
      // that will not run the installer — so it is named here, with the one
      // command that ends it. The marker above still restarts the services.
      logger.warn(
        `update: ${MIGRATE_BIN} exited 0 without running the release\u2019s installer, so nothing root owns ` +
          'was refreshed. The helper on this box is older than the release. Refresh it once, from a verified ' +
          `release and never from the install dir, which this account can write: ${helperRefreshCommand()} ` +
          `\u2014 the services still restart from the marker.\n${tail}`,
      );
      record(stateDir, {
        repair: {
          ok: false,
          text: `the helper on this box is older than the release and did not run the installer, so nothing root owns was refreshed. Refresh it once: ${helperRefreshCommand()}`,
        },
      });
    } else {
      // WITH THE REASON, not only the exit code: healStopped reads it from
      // what the run printed, and names the command for what it does now.
      const why = healStopped(r);
      logger.warn(`update: could not refresh what the installer generates (sudo exited ${r.status}, ${why.reason}) — restarting anyway\n${tail}`);
      record(stateDir, { repair: { ok: false, text: why.text, reason: why.reason } });
    }
    restart();
  });
  return {
    scheduled: true,
    text:
      'In a moment the release\u2019s own installer runs with --repair, so the units, the hook and the ' +
      'sudoers rules follow the release, and the services restart on the new code. Sessions are left running.',
  };
}
