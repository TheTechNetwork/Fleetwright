// What is out of date on this box, and — if you have said so explicitly — how
// to fix it.
//
// Two separate questions that get confused because they both say "update":
//
//   the APP    a git checkout that can be fast-forwarded (see update.js)
//   the BOX    distribution packages, security fixes, a pending reboot
//
// This file answers the second and reports on the first, so a phone or a chat
// message can say "3 security updates and a reboot pending" without anybody
// logging in to look.
//
// READING IS FREE, ACTING IS NOT. Everything in the check path runs as the
// service user with no privilege at all: `apt list --upgradable` needs none,
// and neither does reading /var/run/reboot-required. Actually applying updates
// needs root, which this service deliberately does not have — see runUpgrade.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

import { log } from '../log.js';
import { unitName } from '../fleet/legacy-paths.js';
import { APT_PACKAGE, APT_REPAIR } from './apt-release.js';
import { grantCommand } from './grants.js';
import { APT_CHANNEL_UNIT } from './channel.js';

const CHECK_TIMEOUT_MS = 20_000;

/** @param {string[]} argv */
function run(argv, timeout = CHECK_TIMEOUT_MS) {
  // DEBIAN_FRONTEND for debconf, which reads it from the environment and has no
  // other way to be told. sudo's env_reset would drop it, so the sudoers rule
  // carries `Defaults!/usr/bin/apt-get env_keep += "DEBIAN_FRONTEND"` — scoped
  // to that one command, because what happens when a PERSON runs apt on this
  // box is their machine's business and not ours to change.
  //
  // Harmless on every other command run here: apt-get and dpkg-query read it,
  // nothing else looks.
  //
  // LC_ALL=C because every answer here is parsed: "[upgradable from: …]" and
  // the simulate's Inst and Remv lines are apt's English, and the held plan's
  // id is computed from them twice, here and by root in
  // install/fleetwright-upgrade-held, which sets the same. A box set to
  // another language must not read as one with nothing waiting.
  const r = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8',
    timeout,
    env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', LC_ALL: 'C' },
  });
  return { status: r.status ?? 1, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

/**
 * The two forms of the upgrade command, and why there are two.
 *
 * `APT_SAFE` is what should run: noninteractive, and answering conffile prompts
 * conservatively so a package that ships a changed config cannot stall an
 * upgrade nobody is watching. `APT_PLAIN` is what a box installed before that
 * rule is permitted to run — sudo matches the whole command line, so the extra
 * options are a refusal on an old rule rather than an unknown flag.
 *
 * Kept beside each other because the fallback only makes sense as a pair: the
 * day nothing is left on the old rule, both go.
 */
/**
 * THE UNITS, which are what a box installed from here on is granted.
 *
 * `sudo -n systemctl start <unit>` is the whole privilege: the unit is owned
 * by root, its ExecStart carries the apt-get flags, and `start` takes no
 * argument anybody could widen. install/fleetwright-upgrade.service says why
 * this shape and not a sudoers line naming apt-get — in one sentence, the
 * hub's own mount namespace, which sudo does not escape and an upgrade
 * cannot live inside.
 *
 * The apt-get forms below are what a box on the OLD grant is still permitted
 * to run, tried when the unit start is refused. sudo matches the whole
 * command line, so a refusal is a clean signal and not a mystery.
 */
export const UPGRADE_UNIT = 'fleetwright-upgrade.service';
export const APT_UPDATE_UNIT = 'fleetwright-apt-update.service';
/**
 * The third unit: the fleetwright package alone, for a box apt owns. The
 * system unit holds the package for its run, so the two doors move disjoint
 * sets — "Apply update" is this one and "Apply system upgrade" is the other,
 * and neither drags the other's packages along. Started with --no-block,
 * because the package's postinst restarts the hub that started it.
 */
export const PACKAGE_UPGRADE_UNIT = 'fleetwright-package-upgrade.service';
/**
 * The fourth: the packages `apt-get upgrade` keeps back, by a plan a person
 * was shown. It takes no argument either. What it upgrades is read from a
 * request the hub writes in its own state directory (HELD_REQUEST), and root
 * checks every line of it against what apt says itself before anything moves
 * (install/fleetwright-upgrade-held), so the request can only ever choose
 * among packages that are held back, under the plan the person agreed to.
 */
export const HELD_UPGRADE_UNIT = 'fleetwright-upgrade-held.service';
/** The request's name in the state directory: the plan id, then one package per line. */
export const HELD_REQUEST = 'upgrade-held';
/**
 * The most packages one request names, here and in the root script. A box
 * with more held back than this is told so rather than offered a plan root
 * would refuse.
 */
export const HELD_MAX = 50;
/** What a package name may be on the request, here and in the root script. */
export const HELD_NAME_RE = /^[a-z0-9][a-z0-9+.-]{0,99}(:[a-z0-9]+)?$/;
const SYSTEMCTL = '/usr/bin/systemctl';
const REFUSED_RE = /not allowed to execute|sorry, user|a password is required/i;

const APT_PLAIN = Object.freeze(['/usr/bin/apt-get', '-y', 'upgrade']);
const APT_SAFE = Object.freeze([
  '/usr/bin/apt-get',
  '-y',
  '-o',
  'Dpkg::Options::=--force-confold',
  '-o',
  'Dpkg::Options::=--force-confdef',
  'upgrade',
]);

/**
 * The part of a failed apt run that says WHY.
 *
 * This was `(r.stderr || r.stdout).split('\n').slice(-4)`, and both halves of
 * that were wrong in the same direction — they discarded the answer.
 *
 * STDERR OR STDOUT, NOT EITHER. apt writes its progress and dpkg's own error
 * detail to stdout and debconf's complaints to stderr. Choosing stderr when it
 * is non-empty means the stream carrying the cause is never read, and debconf
 * makes stderr non-empty on virtually every unattended run:
 *
 *   debconf: unable to initialize frontend: Teletype
 *   debconf: (This frontend requires a controlling tty.)
 *   debconf: falling back to frontend: Noninteractive
 *   E: Sub-process /usr/bin/dpkg returned an error code (1)
 *
 * That is what reached somebody's phone. Every line of it is noise except the
 * last, which says only that dpkg failed — and the four-line window was
 * entirely filled by the noise, so the package that actually broke was never
 * shown. "Run it on the box to see the whole output" then sends them to a shell
 * for something the coordinator already had.
 *
 * THE DEBCONF LINES ARE DROPPED, not because warnings should be hidden, but
 * because these three are not about this run: debconf says it cannot use a
 * teletype, and then says it fell back successfully. Keeping them costs the
 * space the real error needs.
 *
 * @param {{ stdout: string, stderr: string }} r
 */
export function upgradeFailureDetail(r) {
  const noise = /^debconf: (unable to initialize frontend|\(This frontend requires|falling back to frontend)/;
  const lines = `${r.stdout}\n${r.stderr}`
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l && !noise.test(l));
  // Twelve rather than four. dpkg names the package on one line and explains on
  // the next few, and apt appends its own summary after that — a four-line tail
  // reliably catches the summary and misses the cause.
  const tail = lines.slice(-12);
  return tail.length ? tail.join('\n') : 'apt said nothing about why.';
}

/**
 * Packages this box could upgrade, and whether it is waiting for a reboot.
 *
 * apt only. A box running something else gets `supported: false` rather than a
 * wrong answer — guessing at a package manager is how you end up reporting
 * "0 updates" on a machine that has never checked.
 *
 * `rebootRequired` IS NULL WHERE IT CANNOT BE TOLD. It was `false` on every
 * box this could not read — a Mac, a box with no apt, an apt that failed — and
 * `false` is a claim: "no reboot is pending". Nothing here looked. Null is the
 * health frame's word for cannot tell, and the phones show a pending reboot
 * only on `true`, so the honest answer costs nothing they draw (C-5).
 *
 * @returns {{ supported: boolean, count: number, security: number, rebootRequired: boolean|null, packages: string[], listsAgeHours?: number|null, reason?: string }}
 */
export function systemUpdates() {
  const none = { supported: false, count: 0, security: 0, rebootRequired: null, packages: [] };
  if (!existsSync('/usr/bin/apt')) return { ...none, reason: 'not an apt system' };

  const r = run(['apt', 'list', '--upgradable']);
  if (r.status !== 0) return { ...none, reason: r.stderr.split('\n')[0] || 'apt failed' };

  return {
    supported: true,
    ...parseUpgradable(r.stdout),
    rebootRequired: existsSync('/var/run/reboot-required'),
    listsAgeHours: packageListAgeHours(),
  };
}

/**
 * `apt list --upgradable`, read. PURE, so it is tested without apt.
 *
 * THE FLEETWRIGHT PACKAGE IS NOT AN OPERATING-SYSTEM UPDATE. On a box apt
 * owns it sits in this list like any other, and counting it here made the
 * same release show up twice on a phone — "1 package can be upgraded" above
 * "fleetwright 0.4.0 is waiting" — with the OS button installing it. It is
 * reported by the release check and installed by its own unit; this list is
 * everything else, which is what the system unit now upgrades. On a box
 * without the package the line is never there and nothing changes.
 *
 * @param {string} stdout
 * @returns {{ count: number, security: number, packages: string[] }}
 */
export function parseUpgradable(stdout) {
  const lines = String(stdout || '')
    .split('\n')
    .filter((l) => l.includes('/') && !l.startsWith('Listing'))
    .map((l) => l.trim())
    .filter((l) => l.split('/')[0] !== APT_PACKAGE);
  return {
    count: lines.length,
    security: lines.filter((l) => /-security/i.test(l)).length,
    // Names only. The full apt line is version noise that no notification has
    // room for.
    packages: lines.map((l) => l.split('/')[0]).slice(0, 20),
  };
}

/**
 * `apt list --upgradable`, each line as a package and its two versions.
 * PURE. The fleetwright package is left out for the reason parseUpgradable
 * gives.
 *
 *   rpd-applications/stable 1.31 arm64 [upgradable from: 1.18]
 *
 * @param {string} stdout
 * @returns {Array<{ name: string, from: string, to: string }>}
 */
export function upgradableEntries(stdout) {
  /** @type {Array<{ name: string, from: string, to: string }>} */
  const out = [];
  for (const raw of String(stdout || '').split('\n')) {
    const m = /^([^\s/]+)\/\S+\s+(\S+)\s+\S+\s+\[upgradable from: ([^\]\s]+)\]/.exec(raw.trim());
    if (m && m[1] !== APT_PACKAGE) out.push({ name: m[1], from: m[3], to: m[2] });
  }
  return out;
}

/** A package name without its architecture, which `apt-get -s` adds and `apt list` does not. */
const bare = (/** @type {string} */ name) => name.replace(/:.*$/, '');

/**
 * WHAT `apt-get upgrade` KEEPS BACK, and the reason this exists.
 *
 * rpi-7550's phone said "1 package can be upgraded" (rpd-applications) and
 * Apply system upgrade never installed it. The count is `apt list
 * --upgradable`, which lists every package with a newer version; the apply is
 * `apt-get -y upgrade`, which never installs a package whose new version needs
 * another package installed or removed, and keeps it back instead. So the
 * screen claimed an update its own button could never apply (C-5).
 *
 * Held back is therefore: what the listing names, less what the upgrade's own
 * simulate would move, less what the operator holds with `apt-mark hold`. The
 * last is a choice somebody made about their machine, which nothing here
 * should offer to undo; apt-get would refuse it under -y in any case. PURE,
 * and the same rule install/fleetwright-upgrade-held applies as root.
 *
 * @param {Array<{ name: string, from: string, to: string }>} listed  upgradableEntries
 * @param {string} simulated  what `apt-get -s upgrade` printed
 * @param {string} holds  what `apt-mark showhold` printed
 */
export function heldBack(listed, simulated, holds) {
  const moves = new Set(parseUpgradePlan(simulated).map((p) => bare(p.name)));
  const pinned = new Set(String(holds || '').split('\n').map((l) => bare(l.trim())).filter(Boolean));
  return listed.filter((p) => !moves.has(bare(p.name)) && !pinned.has(bare(p.name)));
}

/**
 * What upgrading the held-back packages would do, read off
 * `apt-get -s install --only-upgrade <held…>`. PURE.
 *
 *   Remv rpd-wayland-extras [0.9]                  → remove
 *   Inst libwf-config2 (2.0-1 Raspbian:12 [arm64])  → install: no [from], a fresh package
 *   Inst rpd-applications [1.18] (1.31 RPi [arm64]) → upgrade, held or a dependency moving
 *
 * Split on whitespace, field by field, because that is how the root script's
 * awk reads the same lines, and the plan's id is computed from both and must
 * agree byte for byte. `Conf` lines are the same packages being configured
 * and say nothing new.
 *
 * @param {string} stdout
 * @returns {{ install: Array<{ name: string, to: string }>, upgrade: Array<{ name: string, from: string, to: string }>, remove: Array<{ name: string, from: string|null }> }}
 */
export function parseHeldPlan(stdout) {
  /** @type {Array<{ name: string, to: string }>} */
  const install = [];
  /** @type {Array<{ name: string, from: string, to: string }>} */
  const upgrade = [];
  /** @type {Array<{ name: string, from: string|null }>} */
  const remove = [];
  const version = (/** @type {string|undefined} */ f) => String(f ?? '').replace(/^\(/, '').replace(/\)$/, '');
  const old = (/** @type {string} */ f) => f.replace(/^\[/, '').replace(/\]$/, '');
  for (const raw of String(stdout || '').split('\n')) {
    const f = raw.trim().split(/\s+/);
    if (f[0] === 'Inst' && f.length >= 3) {
      if (f[2].startsWith('[')) upgrade.push({ name: f[1], from: old(f[2]), to: version(f[3]) });
      else install.push({ name: f[1], to: version(f[2]) });
    } else if (f[0] === 'Remv' && f.length >= 2) {
      remove.push({ name: f[1], from: f[2]?.startsWith('[') ? old(f[2]) : null });
    }
  }
  return { install, upgrade, remove };
}

/**
 * The plan's id: what a phone sends back to say "this plan, as I was shown
 * it", and what root recomputes before it runs anything.
 *
 * The plan written one line per package (`install <name> <to>`, `remove
 * <name> <from|->`, `upgrade <name> <from> <to>`), sorted in plain byte order
 * as `LC_ALL=C sort` sorts, each line ended with a newline; the first sixteen
 * hex digits of its sha256. install/fleetwright-upgrade-held writes the same
 * text with awk and sort and hashes it with sha256sum, and
 * test/upgrade-held.test.js runs both on one fixture, because an id that
 * differed by a byte would refuse every upgrade a person confirmed.
 *
 * @param {ReturnType<typeof parseHeldPlan>} plan
 */
export function heldPlanId(plan) {
  const lines = [
    ...plan.install.map((p) => `install ${p.name} ${p.to}`),
    ...plan.remove.map((p) => `remove ${p.name} ${p.from ?? '-'}`),
    ...plan.upgrade.map((p) => `upgrade ${p.name} ${p.from} ${p.to}`),
  ].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return createHash('sha256').update(lines.map((l) => `${l}\n`).join('')).digest('hex').slice(0, 16);
}

/**
 * The packages `apt-get upgrade` keeps back on this box, and the plan for
 * upgrading them.
 *
 * `held` is `[]` for none and NULL FOR CANNOT TELL, never the one for the
 * other: a listing or a simulate that failed is not a box with nothing held
 * back. `plan` is null when nothing is held or when what upgrading them would
 * take could not be read, and a phone offers the upgrade only with a plan to
 * show (C-2). All of it unprivileged: listing and simulating need no root.
 *
 * @param {{ hasApt?: () => boolean, exec?: (argv: string[]) => { status: number, stdout: string } }} [io]
 *   stand in for the box's apt, as plannedUpgrades' do
 * @returns {{ held: Array<{ name: string, from: string, to: string }>|null, plan: ({ id: string } & ReturnType<typeof parseHeldPlan>)|null }}
 */
export function heldUpdates({ hasApt = () => existsSync('/usr/bin/apt'), exec = run } = {}) {
  const unknown = { held: null, plan: null };
  if (!hasApt()) return unknown;
  const listed = exec(['apt', 'list', '--upgradable']);
  if (listed.status !== 0) return unknown;
  const entries = upgradableEntries(listed.stdout);
  if (!entries.length) return { held: [], plan: null };
  const simulated = exec(['apt-get', '-s', 'upgrade']);
  const holds = exec(['apt-mark', 'showhold']);
  if (simulated.status !== 0 || holds.status !== 0) return unknown;
  const held = heldBack(entries, simulated.stdout, holds.stdout);
  // NO PLAN ROOT WOULD REFUSE. The request carries the names, and the root
  // script takes fifty at most, each of apt's own shape; a plan for more, or
  // for a name of another shape, could only be shown and never run.
  if (!held.length || held.length > HELD_MAX || !held.every((h) => HELD_NAME_RE.test(h.name))) return { held, plan: null };
  const planned = exec(['apt-get', '-s', 'install', '--only-upgrade', ...held.map((h) => h.name)]);
  if (planned.status !== 0) return { held, plan: null };
  const plan = parseHeldPlan(planned.stdout);
  return { held, plan: { id: heldPlanId(plan), ...plan } };
}

/**
 * A list for a sentence: "a", "a and b", "a, b and c", "…and 4 more".
 *
 * @param {string[]} names @param {number} [cap]
 */
function inWords(names, cap = 12) {
  const shown = names.slice(0, cap);
  if (names.length > cap) return `${shown.join(', ')} and ${names.length - cap} more`;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/**
 * The sentence the `updates` reply says after the package names, or '' when
 * nothing is held back or that cannot be told (null says nothing at all,
 * never "none").
 *
 * "rpd-applications is held back: upgrading it also installs a, b and
 * removes c, so Apply system upgrade leaves it. Upgrade held packages does it
 * once you confirm." Removals are always said, as "removes nothing" when
 * there are none, because that is the half a person is deciding on.
 *
 * @param {ReturnType<typeof heldUpdates>['held']} held
 * @param {ReturnType<typeof heldUpdates>['plan']} plan
 * @param {{ canApply?: boolean }} [opts]  whether this box takes the upgrade from chat; without it the sentence offers nothing
 */
export function describeHeld(held, plan, { canApply = false } = {}) {
  if (!held?.length) return '';
  const one = held.length === 1;
  const it = one ? 'it' : 'them';
  const subject = `${inWords(held.map((h) => h.name))} ${one ? 'is' : 'are'} held back`;
  if (!plan) {
    return held.length > HELD_MAX
      ? `${subject}, more than the ${HELD_MAX} one upgrade from here takes, so Apply system upgrade leaves ${it} and this box cannot upgrade them from chat.`
      : `${subject}, and what upgrading ${it} would take could not be read, so Apply system upgrade leaves ${it}.`;
  }
  const names = new Set(held.map((h) => h.name));
  const lists = (/** @type {string[]} */ n) => (n.length > 12 ? `${n.slice(0, 12).join(', ')} and ${n.length - 12} more` : n.join(', '));
  const also = [];
  if (plan.install.length) also.push(`installs ${lists(plan.install.map((p) => p.name))}`);
  const moving = plan.upgrade.filter((p) => !names.has(p.name)).map((p) => p.name);
  if (moving.length) also.push(`upgrades ${lists(moving)}`);
  const removes = plan.remove.length ? `removes ${lists(plan.remove.map((p) => p.name))}` : 'removes nothing';
  const takes = also.length
    ? `upgrading ${it} also ${also.join(', ')} and ${removes}`
    : plan.remove.length
      ? `upgrading ${it} ${removes}`
      : `upgrading ${it} installs nothing else and removes nothing`;
  return `${subject}: ${takes}, so Apply system upgrade leaves ${it}.${canApply ? ' Upgrade held packages does it once you confirm.' : ''}`;
}

/**
 * The plan, in full, for a reply that refuses because it changed: what a
 * person would be agreeing to now.
 *
 * @param {NonNullable<ReturnType<typeof heldUpdates>['plan']>} plan
 */
export function describeHeldPlan(plan) {
  const parts = [];
  if (plan.upgrade.length) parts.push(`Upgrades ${plan.upgrade.map((p) => `${p.name} ${p.from} → ${p.to}`).join(', ')}.`);
  if (plan.install.length) parts.push(`Installs ${plan.install.map((p) => `${p.name} ${p.to}`).join(', ')}.`);
  parts.push(plan.remove.length ? `Removes ${plan.remove.map((p) => p.name).join(', ')}.` : 'Removes nothing.');
  return parts.join(' ');
}

/**
 * Roughly how long since the package lists were fetched.
 *
 * This matters more than it looks. A minimal Debian does not refresh them on
 * its own — apt-daily.timer only does so when unattended-upgrades has written
 * the periodic config, which a fresh install has not. So `apt list
 * --upgradable` on such a box answers against whatever was current the day it
 * was installed, and reports nothing forever while the machine falls months
 * behind. Reporting "0 updates" there is worse than reporting nothing.
 *
 * Approximate on purpose: the lists directory is touched when anything is
 * written, which is what "we asked recently" means here.
 *
 * @returns {number|null}
 */
function packageListAgeHours() {
  for (const p of ['/var/lib/apt/periodic/update-success-stamp', '/var/lib/apt/lists']) {
    try {
      return Math.round((Date.now() - statSync(p).mtimeMs) / 3_600_000);
    } catch {
      /* try the next one */
    }
  }
  return null;
}

/**
 * Refresh the package lists, if this box has been given permission to.
 *
 * `apt-get update` fetches metadata and changes nothing else, which is why it
 * shares the sudoers rule with the upgrade rather than needing a decision of
 * its own. Rate-limited hard: the lists do not change minute to minute, and
 * this runs off a health report.
 *
 * @param {{ systemUpgrade?: boolean }} cfg
 * @param {{ now?: () => number, minAgeHours?: number, force?: boolean, exec?: typeof run, listsAge?: () => number|null }} [opts]  `force`
 *   skips the age gate, for a check a person asked for; `exec`
 *   stands in for spawning, so a test can script sudo's answers; `listsAge` stands
 *   in for reading /var/lib/apt, for the same reason
 */
export function refreshPackageLists(cfg, { now = () => Date.now(), minAgeHours = 6, force = false, exec = run, listsAge = packageListAgeHours } = {}) {
  if (!cfg.systemUpgrade) return { ok: false, reason: 'not permitted' };
  // FORCED IS A PERSON PRESSING CHECK. The six-hour gate is right for the
  // sidecar's fifteen-minute poll and wrong for a thumb on a button: a release
  // published an hour after this box last fetched its lists was invisible to
  // Check for the rest of the afternoon, and the answer, "0.4.0 is the newest
  // in apt, as of the last time this box fetched its package lists", was true
  // and useless. Somebody asking now gets apt asked now. A minute between
  // forced fetches is enough to stop a double tap running apt-get twice.
  if (force) {
    if (now() - lastRefreshAttempt < FORCED_REFRESH_GAP_MS) return { ok: false, reason: 'tried recently' };
  } else {
    // Injectable for the same reason `now` and `exec` are: this reads the box's
    // real /var/lib/apt, and a unit test that consults it passes or fails on
    // whether somebody ran apt-get update on the box in the last six hours.
    const age = listsAge();
    if (age !== null && age < minAgeHours) return { ok: false, reason: 'recent enough' };
    if (now() - lastRefreshAttempt < minAgeHours * 3_600_000) return { ok: false, reason: 'tried recently' };
  }

  lastRefreshAttempt = now();
  // The unit first; the apt-get line only for a box whose grant predates it.
  let r = exec(['sudo', '-n', SYSTEMCTL, 'start', unitName(APT_UPDATE_UNIT)], 120_000);
  if (r.status !== 0 && REFUSED_RE.test(`${r.stderr}${r.stdout}`)) {
    r = exec(['sudo', '-n', '/usr/bin/apt-get', 'update'], 120_000);
  }
  if (r.status !== 0) {
    log.warn(`upgrade: could not refresh package lists: ${(r.stderr || r.stdout).split('\n')[0]}`);
    return { ok: false, reason: 'failed' };
  }
  log.info('upgrade: refreshed package lists');
  return { ok: true };
}

let lastRefreshAttempt = 0;
const FORCED_REFRESH_GAP_MS = 60_000;

/**
 * A sentence, or null when there is nothing worth saying.
 *
 * Null rather than "0 updates available" on purpose: this goes into a health
 * report that something else decides whether to surface, and a box with
 * nothing to say should be silent rather than reassuring.
 *
 * @param {ReturnType<typeof systemUpdates>} s
 */
export function describeSystemUpdates(s) {
  const age = typeof s.listsAgeHours === 'number' ? s.listsAgeHours : null;
  const stale = age !== null && age > 48;
  if (!s.supported || (!s.count && !s.rebootRequired && !stale)) return null;
  const parts = [];
  if (s.count) parts.push(`${s.count} package${s.count === 1 ? '' : 's'} can be upgraded`);
  if (s.security) parts.push(`${s.security} security`);
  if (s.rebootRequired) parts.push('reboot pending');
  // Said out loud rather than folded into the count, because a stale list makes
  // the count a lie in the reassuring direction — and on a box that never
  // refreshes on its own, that is the normal state rather than the exception.
  if (stale && age !== null) parts.push(`package lists ${Math.round(age / 24)}d old`);
  return parts.join(' · ');
}

/**
 * Which packages, by name, for a reply that has room for them.
 *
 * The count is what a row shows; the names are what somebody asks for next,
 * because "1 package can be upgraded" answers nothing about whether it is the
 * kernel or a timezone file. Capped, and the cap says so: a box with forty
 * waiting is not served by forty names in a chat message, and "…and 28 more"
 * is the honest shape of the cut.
 *
 * Empty when there is nothing to name, so a caller can leave the line out.
 *
 * @param {ReturnType<typeof systemUpdates>} s
 * @param {number} [max]
 */
export function describePackages(s, max = 12) {
  if (!s.count || !s.packages.length) return '';
  const shown = s.packages.slice(0, max).join(', ');
  const rest = s.count - Math.min(s.packages.length, max);
  return rest > 0 ? `${shown}, …and ${rest} more` : shown;
}

/**
 * The version transitions in an `apt-get -s upgrade` plan.
 *
 * PURE, so the parsing is tested without apt on the box. `apt-get --simulate`
 * prints one `Inst` line per package it would touch, and each names the version
 * on the box and the one it would move to:
 *
 *   Inst curl [8.5.0-1] (8.6.0-2 Debian:13/stable [amd64])
 *   Inst libssl3 (3.2.0-1 Debian:13/stable [amd64])   ← a fresh dep has no [old]
 *
 * Read straight off the tool that does the work rather than reassembled from
 * `apt list`, so "which packages, and to what" is the plan itself and not a
 * guess about it.
 *
 * @param {string} stdout
 * @returns {Array<{ name: string, from: string|null, to: string }>}
 */
export function parseUpgradePlan(stdout) {
  /** @type {Array<{ name: string, from: string|null, to: string }>} */
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    const m = /^Inst (\S+) (?:\[([^\]]+)\] )?\(([^ )]+)/.exec(line.trim());
    if (m) out.push({ name: m[1], from: m[2] ?? null, to: m[3] });
  }
  return out;
}

/**
 * What an upgrade would actually change, without changing anything.
 *
 * `-s` / `--simulate` needs no privilege and touches nothing: it is the same
 * read the check path already does, one level more detailed. Captured BEFORE the
 * apply so the reply can say which packages moved, not just how many.
 *
 * `supported: false` is cannot-tell (no apt, or the simulate failed), never an
 * empty plan asserted as "nothing" — the C-5 rule, the same one systemUpdates
 * follows.
 *
 * The guard and the exec are injectable so the branches are testable on a box
 * without apt; production calls it with no arguments and gets the real ones.
 *
 * @param {{ hasAptGet?: () => boolean, exec?: (argv: string[]) => { status: number, stdout: string } }} [io]
 * @returns {{ supported: boolean, packages: Array<{ name: string, from: string|null, to: string }> }}
 */
export function plannedUpgrades({ hasAptGet = () => existsSync('/usr/bin/apt-get'), exec = run } = {}) {
  if (!hasAptGet()) return { supported: false, packages: [] };
  const r = exec(['apt-get', '-s', 'upgrade']);
  if (r.status !== 0) return { supported: false, packages: [] };
  // The simulate cannot see the hold the unit will put on the package, so it
  // lists it; the unit will not move it, and the reply must not claim it did.
  return { supported: true, packages: parseUpgradePlan(r.stdout).filter((pk) => pk.name !== APT_PACKAGE) };
}

/**
 * "Upgraded 3 packages: curl 8.5.0-1 → 8.6.0-2, openssl 3.1 → 3.2, …and 1 more"
 *
 * PURE, given the real count applied and the plan captured beforehand. Leads
 * with the count (the one number that is certainly true) and names as many as a
 * chat line has room for; a plan we could not read falls back to the bare count
 * rather than inventing names.
 *
 * @param {number} applied
 * @param {Array<{ name: string, from: string|null, to: string }>} plan
 */
export function describeApplied(applied, plan) {
  const head = `Upgraded ${applied} package${applied === 1 ? '' : 's'}`;
  if (!plan.length) return `${head}.`;
  const cap = 12;
  const shown = plan
    .slice(0, cap)
    .map((p) => (p.from ? `${p.name} ${p.from} → ${p.to}` : `${p.name} ${p.to}`));
  const more = plan.length > cap ? `, …and ${plan.length - cap} more` : '';
  return `${head}: ${shown.join(', ')}${more}.`;
}

/**
 * What an operator has to do for this box to apply packages from chat: the
 * refusal both apply paths give, so the two cannot drift apart.
 *
 * @param {import('../config.js').Config} cfg
 */
function upgradesOff(cfg) {
  return (
        'System upgrades are off.\n\n' +
        'This service runs unprivileged on purpose, so applying packages needs a rule that says ' +
        'so out loud, and only somebody with a shell on the box can give it. There:\n\n' +
        `  ${grantCommand('upgrades', 'on')}\n\n` +
        'which installs the units, writes the rule, records FLEETWRIGHT_SYSTEM_UPGRADE=1 in /etc/fleetwright.env ' +
        'and restarts the service (sessions keep running). On a box installed from apt, sudo dpkg-reconfigure fleetwright ' +
        'asks the same question. By hand, it is:\n\n' +
        // THE SAME RULE THE INSTALLER WRITES, and it has to be — somebody who
        // pastes this and somebody who re-runs the installer must end up with
        // the same permissions, or one of them gets an upgrade that stalls on
        // a conffile prompt and the other does not.
        //
        // The backslashes are not decoration: `:` and `=` are sudoers
        // metacharacters, separating the host, runas and command sections, and
        // visudo rejects the line without them.
        // THE UNITS FIRST: a grant to start a unit that is not installed
        // permits nothing. Both live in install/ and take no arguments.
        '  sudo install -m 0644 install/fleetwright-upgrade.service install/fleetwright-apt-update.service install/fleetwright-package-upgrade.service install/fleetwright-upgrade-held.service install/fleetwright-apt-channel@.service /etc/systemd/system/\n' +
        '  sudo install -m 0755 install/fleetwright-apt-channel install/fleetwright-upgrade-held /usr/local/sbin/\n' +
        '  sudo systemctl daemon-reload\n' +
        '  sudo tee /etc/sudoers.d/fleetwright-upgrade >/dev/null <<\'EOF\'\n' +
        `  ${cfg.runUser} ALL=(root) NOPASSWD: /usr/bin/systemctl start ${UPGRADE_UNIT}, /usr/bin/systemctl start ${APT_UPDATE_UNIT}, /usr/bin/systemctl start --no-block ${PACKAGE_UPGRADE_UNIT}, /usr/bin/systemctl start ${HELD_UPGRADE_UNIT}, /usr/bin/systemctl start ${APT_CHANNEL_UNIT}stable.service, /usr/bin/systemctl start ${APT_CHANNEL_UNIT}rolling.service\n` +
        '  EOF\n' +
        '  sudo chmod 0440 /etc/sudoers.d/fleetwright-upgrade\n\n' +
        'then set FLEETWRIGHT_SYSTEM_UPGRADE=1 in /etc/fleetwright.env and restart.\n' +
        `Scoped to starting those units — one runs \`apt-get -y upgrade\` with the fleetwright package held and conffile prompts answered, ` +
        'one `apt-get update`, one `apt-get install --only-upgrade fleetwright`, one upgrades the packages `apt-get upgrade` keeps back, ' +
        'by a plan a person confirmed and root checks again, and two move an apt box between the stable and rolling ' +
        'suites — it cannot install, remove or run anything else.'
  );
}

/**
 * Install the fleetwright package that apt has waiting, and nothing else.
 *
 * THE OTHER DOOR. "Apply update" on a box apt owns used to point at the
 * system upgrade, which takes every package waiting to move this one; now it
 * starts the package unit, whose ExecStart names fleetwright and no
 * argument the hub could widen. --no-block, and the reply comes back at
 * once: the package's postinst restarts this very process, so waiting on the
 * unit would be waiting on our own restart. The health frame reports the
 * new version when the services are back, which the apps already draw.
 *
 * The same grant gates it. A box whose sudoers predates this unit is refused
 * by sudo, which is a clean signal: the remedy is the installer's --repair,
 * and the package's own install runs it, from a checked copy root owns, as it
 * installs the update (apt-release.js, APT_REPAIR, says why not install.sh).
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ actor?: string|null, version?: string|null, exec?: typeof run }} [opts]
 */
export function runPackageUpgrade(cfg, { actor = null, version = null, exec = run } = {}) {
  if (!cfg.systemUpgrade) return { ok: false, text: upgradesOff(cfg) };
  const what = `${APT_PACKAGE}${version ? ` ${version}` : ''}`;
  log.warn(`upgrade: installing ${what} from apt${actor ? ` for ${actor}` : ''}`);
  const r = exec(['sudo', '-n', SYSTEMCTL, 'start', '--no-block', unitName(PACKAGE_UPGRADE_UNIT)], 30_000);
  if (r.status !== 0 && REFUSED_RE.test(`${r.stderr}${r.stdout}`)) {
    return {
      ok: false,
      text:
        `This box's sudoers rule predates the package unit, so it cannot install ${what} from here yet.\n` +
        `On the box: sudo apt-get install ${APT_PACKAGE} installs it and puts the rule in place, from a checked copy of the release only root can write.`,
    };
  }
  if (r.status !== 0) {
    return { ok: false, text: `could not start ${PACKAGE_UPGRADE_UNIT}:\n${upgradeFailureDetail(r)}` };
  }
  return {
    ok: true,
    text:
      `Installing ${what} from apt. The services restart themselves when it lands — sessions keep running — ` +
      'and this box reports the new version within a minute.',
  };
}

/**
 * HOW ROOT PUTS BACK WHAT THE INSTALLER GENERATES on this box, said so that
 * root is never pointed at a file the service user could have rewritten: not
 * install.sh in the checkout or under the install root, both of which the
 * installer gives to the service user (apt-release.js, APT_REPAIR). On an apt
 * box, the package installed again; on packaged releases, the root-owned
 * helper outside the tree, which repairs from the release it verifies
 * (install/fleetwright-migrate, THE HEAL); on a checkout there is nothing
 * root-owned to run, and the sentence says what to run it from.
 *
 * @param {{ releaseSource?: string, releaseManifest?: string }} cfg
 */
export function repairCommand(cfg) {
  if (cfg?.releaseSource === 'apt') return APT_REPAIR;
  if (cfg?.releaseManifest) return 'sudo /usr/local/sbin/fleetwright-migrate';
  return 'the installer with --repair, run from a copy only root can write and not from the checkout, which the service user can';
}

/**
 * Apply system updates.
 *
 * The installer offers to set this up, and the grant is narrow enough to be
 * worth taking: sudoers matches the FULL ARGV, so the rule permits
 * `apt-get -y upgrade` and nothing else — not install, not remove, not a
 * shell, not apt-get with other arguments. That is a very different thing from
 * putting the service user in the sudo group.
 *
 * It is still off unless somebody said yes, because a service that can change
 * the operating system should be a decision somebody made rather than a
 * default they inherited. The message below is what an operator sees if it is
 * off and they want it on.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ actor?: string|null, exec?: typeof run, updates?: typeof systemUpdates }} [opts]
 *   `exec` and `updates` stand in for spawning and for `apt list`, so a test
 *   can script what sudo and apt answer without either on the box
 */
export function runUpgrade(cfg, { actor = null, exec = run, updates = systemUpdates } = {}) {
  if (!cfg.systemUpgrade) return { ok: false, text: upgradesOff(cfg) };

  const before = updates();
  if (before.supported && !before.count) {
    return { ok: true, text: 'Nothing to upgrade.' + (before.rebootRequired ? ' A reboot is still pending.' : '') };
  }
  // WHICH PACKAGES, captured before the apply changes the answer. A simulate is
  // unprivileged and touches nothing, so this is a read on the way to the write
  // — the apply reply then names what moved instead of a bare count.
  const plan = plannedUpgrades();

  log.warn(`upgrade: applying system updates${actor ? ` for ${actor}` : ''}`);
  // -n: never prompt for a password. If the sudoers rule is missing this fails
  // in a second with a clear message rather than hanging on a prompt nobody can
  // answer.
  //
  // NONINTERACTIVE, AND CONFFILE PROMPTS ANSWERED. Without these a package that
  // ships a changed config file stops to ask which version to keep, on a box
  // with no terminal — debconf falls back to Noninteractive, dpkg gets no
  // answer, and the upgrade fails. That is what the debconf lines in a failure
  // report are really telling you.
  //
  //   --force-confold  keep the config already on the box
  //   --force-confdef  take the maintainer's answer where there is no local change
  //
  // Both are the conservative choice: an upgrade run by a machine must not
  // replace a file somebody edited.
  //
  // TRIED, THEN FALLEN BACK, because sudo matches the WHOLE command line. A box
  // whose /etc/sudoers.d/fleetwright-upgrade predates this rule permits only the
  // bare form, so the safe one is refused — and refusing to upgrade at all
  // would be worse than upgrading the way it always has. Re-running the
  // installer is what moves a box onto the new rule.
  // THE UNIT, THEN THE TWO OLD GRANTS, in the order a box could have been
  // installed. `systemctl start` on a oneshot waits for it and fails when it
  // fails; the output is in the journal under the unit's name, which the
  // installer lets the service user read (it joins systemd-journal for
  // /logs). A refusal from sudo means the grant predates the unit — the
  // remedy is `install.sh --repair`, and until then the old line still works.
  const startedAt = Date.now();
  let r = exec(['sudo', '-n', SYSTEMCTL, 'start', unitName(UPGRADE_UNIT)], 15 * 60_000);
  if (r.status !== 0 && REFUSED_RE.test(`${r.stderr}${r.stdout}`)) {
    log.warn(`upgrade: this box's sudoers rule predates the upgrade unit. Fix it without a full reinstall: ${repairCommand(cfg)}`);
    r = exec(['sudo', '-n', ...APT_SAFE], 15 * 60_000);
    if (r.status !== 0 && REFUSED_RE.test(`${r.stderr}${r.stdout}`)) {
      r = exec(['sudo', '-n', ...APT_PLAIN], 15 * 60_000);
    }
  } else if (r.status !== 0) {
    // What apt said, from the journal: `systemctl start` reports only that
    // the job failed, and the dpkg line is what adviseOnFailure reads.
    const since = `-${Math.ceil((Date.now() - startedAt) / 1000) + 5}s`;
    const said = exec(['journalctl', '-u', unitName(UPGRADE_UNIT), '--since', since, '--no-pager', '-o', 'cat'], 10_000);
    if (said.status === 0 && said.stdout.trim()) r = { ...r, stderr: `${said.stdout.trim()}\n${r.stderr}`.trim() };
  }
  if (r.status !== 0) {
    const detail = upgradeFailureDetail(r);
    return {
      ok: false,
      // cfg IS THREADED THROUGH, so the advice can ask systemd rather than
      // print the command that would. Without it the read-only branch falls
      // back to a plain `systemctl` on PATH, which is right on an ordinary box
      // and wrong on one that set FLEETWRIGHT_SYSTEMCTL_BIN — and being wrong
      // there is silent.
      text: `apt-get upgrade failed:\n${detail}\n\n${adviseOnFailure(detail, '/proc/self/mountinfo', cfg)}`,
    };
  }

  const after = updates();
  const applied = Math.max(0, before.count - after.count);
  return {
    ok: true,
    text:
      describeApplied(applied, plan.packages) +
      (after.rebootRequired ? '\n\nA REBOOT IS PENDING. Nothing here will do that for you — sessions are running.' : ''),
  };
}

/**
 * Upgrade the packages `apt-get upgrade` keeps back, by the plan a person was
 * shown, and only while it is still that plan.
 *
 * WHY A PLAN AND NOT A BUTTON. Upgrading a held-back package is exactly the
 * case apt declines to decide alone: its new version installs something, or
 * removes something, and removing is the half that can take a machine's
 * desktop or its network with it. So the box says what it would do
 * (`updates`, waiting.system.heldPlan), the phone shows that, and the person's
 * yes comes back as the plan's id. Recomputed here and refused if it differs,
 * with the plan as it is now beside the refusal so a phone can ask again with
 * what is true; recomputed AGAIN by root, from apt, before anything moves
 * (install/fleetwright-upgrade-held), because nothing the hub writes is taken
 * on its word.
 *
 * The request is a file in the state directory, the id and then one name per
 * line, mode 0600 and the service user's own: the unit takes no argument, so
 * there is nothing on the sudo line to widen, and the root script refuses a
 * file that is a symlink, is not the service user's, or names anything apt
 * does not itself say is held back.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} id  the plan id the person confirmed
 * @param {{ actor?: string|null, exec?: typeof run, held?: typeof heldUpdates, rebootRequired?: () => boolean }} [opts]
 *   `exec` stands in for spawning, apt's reads included, and `held` for the
 *   whole read, so a test can script both without either on the box
 * @returns {{ ok: boolean, text: string, heldPlan?: ReturnType<typeof heldUpdates>['plan'] }}
 */
export function runHeldUpgrade(cfg, id, { actor = null, exec = run, held = () => heldUpdates({ exec }), rebootRequired = () => existsSync('/var/run/reboot-required') } = {}) {
  if (!cfg.systemUpgrade) return { ok: false, text: upgradesOff(cfg) };
  const now = held();
  if (now.held === null) {
    return { ok: false, text: 'This box could not tell which packages are held back just now, so nothing was upgraded. Check again in a moment.', heldPlan: null };
  }
  if (!now.held.length) return { ok: true, text: 'Nothing is held back.', heldPlan: null };
  if (!now.plan) {
    return {
      ok: false,
      text: `${describeHeld(now.held, null)} Nothing was upgraded.`,
      heldPlan: null,
    };
  }
  // THE PLAN MOVED between the phone being shown it and the person saying
  // yes: a package list refreshed, a dependency moved. What they agreed to is
  // not what would happen, so nothing happens, and the plan as it is now goes
  // back with the refusal for them to decide on again.
  if (now.plan.id !== id) {
    return {
      ok: false,
      text: `What upgrading the held-back packages would do has changed since it was shown, so nothing was upgraded. Now: ${describeHeldPlan(now.plan)}`,
      heldPlan: now.plan,
    };
  }

  const request = path.join(cfg.stateDir, HELD_REQUEST);
  try {
    // A NEW FILE, NOT A REWRITE. writeFileSync keeps the mode of a file that
    // is already there, and follows a symlink that is; removing first means
    // this is always a fresh 0600 file that is ours.
    rmSync(request, { force: true });
    writeFileSync(request, `${id}\n${now.held.map((h) => `${h.name}\n`).join('')}`, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    return { ok: false, text: `Could not write the request for root in ${cfg.stateDir}: ${/** @type {Error} */ (e).message}` };
  }

  log.warn(`upgrade: upgrading held-back packages (${now.held.map((h) => h.name).join(', ')}) by plan ${id}${actor ? ` for ${actor}` : ''}`);
  const startedAt = Date.now();
  let r = exec(['sudo', '-n', SYSTEMCTL, 'start', unitName(HELD_UPGRADE_UNIT)], 15 * 60_000);
  // Root removes the request whatever happened; a start sudo refused never
  // reached root, so it is ours to remove.
  rmSync(request, { force: true });
  if (r.status !== 0 && REFUSED_RE.test(`${r.stderr}${r.stdout}`)) {
    // NO OLD LINE TO FALL BACK TO, unlike the system upgrade: there never
    // was a grant for this, so a refusal is a rule from before the unit.
    return {
      ok: false,
      text:
        'This box\'s sudoers rule predates the unit that upgrades held-back packages, so it cannot upgrade them from here yet.\n' +
        `On the box: ${repairCommand(cfg)}`,
    };
  }
  if (r.status !== 0) {
    // What apt, or root's own refusal, said: the journal, as runUpgrade reads it.
    const since = `-${Math.ceil((Date.now() - startedAt) / 1000) + 5}s`;
    const said = exec(['journalctl', '-u', unitName(HELD_UPGRADE_UNIT), '--since', since, '--no-pager', '-o', 'cat'], 10_000);
    if (said.status === 0 && said.stdout.trim()) r = { ...r, stderr: `${said.stdout.trim()}\n${r.stderr}`.trim() };
    const detail = upgradeFailureDetail(r);
    return { ok: false, text: `Upgrading the held-back packages failed:\n${detail}\n\n${adviseOnFailure(detail, '/proc/self/mountinfo', cfg)}` };
  }
  const plan = now.plan;
  return {
    ok: true,
    text:
      describeApplied(plan.upgrade.length, plan.upgrade) +
      (plan.install.length ? ` Installed ${plan.install.map((p) => `${p.name} ${p.to}`).join(', ')}.` : '') +
      (plan.remove.length ? ` Removed ${plan.remove.map((p) => p.name).join(', ')}.` : '') +
      (rebootRequired() ? '\n\nA REBOOT IS PENDING. Nothing here will do that for you — sessions are running.' : ''),
  };
}

/**
 * The path dpkg could not write, out of what it said.
 *
 * dpkg names it twice and both are useful:
 *
 *   unable to create '/usr/bin/locale-check.dpkg-new' (while processing './usr/bin/locale-check')
 *
 * The first is the real target. `.dpkg-new` is dpkg's temporary name for the
 * file it is about to rename into place, and the DIRECTORY is what has to be
 * writable — so the suffix comes off and the parent is what gets measured.
 *
 * Returns null when nothing recognisable is there, and the caller falls back to
 * /etc, which is the path this failure has hit most often.
 *
 * @param {string} detail
 * @returns {string|null}
 */
export function pathFromDpkg(detail) {
  const m = /unable to (?:create|remove(?: newly-extracted version of)?) '([^']+)'/.exec(String(detail || ''));
  if (!m) return null;
  const file = m[1].replace(/\.dpkg-(?:new|tmp|dist)$/, '');
  if (!file.startsWith('/')) return null;
  // The DIRECTORY, because that is what a read-only mount makes unwritable —
  // and the file itself may not exist yet, which is the whole error.
  const at = file.lastIndexOf('/');
  return at > 0 ? file.slice(0, at) : '/';
}

/**
 * Whether a path is read-only IN THIS PROCESS'S MOUNT NAMESPACE.
 *
 * The whole point is that this is asked by the process that will run dpkg,
 * rather than reasoned about from a unit file somewhere else. A mount namespace
 * is exactly the thing a unit file is one step removed from: the file says what
 * was asked for, and this says what the kernel did — and they disagree whenever
 * a drop-in, an older unit on disk, or a `systemctl edit` is in the way.
 *
 * /proc/self/mountinfo, per mount:
 *
 *   36 25 0:31 / /etc ro,relatime shared:16 - tmpfs tmpfs ro
 *   ^id ^parent ^dev ^root ^MOUNTPOINT ^OPTIONS
 *
 * THE LONGEST MATCHING MOUNTPOINT WINS, and the LAST such line wins after that.
 * /etc usually has no mount of its own and inherits `/`; when ProtectSystem is
 * in play it gets one stacked on top, and a stack is resolved by taking the
 * final entry rather than the first. Reading the first is how this would report
 * the underlying read-write disk and miss the read-only layer over it.
 *
 * @param {string} [target] the path to ask about. NOT hardcoded to /etc, and
 *   that was a real bug: `ProtectSystem=full` fails on /etc, and once that was
 *   loosened to `true` the very next dpkg run failed on /usr/bin/locale-check —
 *   whereupon this measured /etc, found it writable, and reported that
 *   ProtectSystem was not the cause while ProtectSystem was the cause. Measure
 *   the path that actually failed
 * @param {string} [path] the mountinfo to read, so a test can supply one
 * @returns {{ readOnly: boolean|null, where: string, evidence: string }}
 */
export function mountFor(target = '/etc', path = '/proc/self/mountinfo') {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    return { readOnly: null, where: target, evidence: `could not read ${path}: ${/** @type {Error} */ (e).message}` };
  }
  /** @type {{ point: string, opts: string, fstype: string, source: string }|null} */
  let best = null;
  for (const line of raw.split('\n')) {
    // The optional fields between the mountpoint and the `-` separator vary in
    // number, which is why the separator exists and why this splits on it
    // rather than counting to a fixed index.
    const [before, after] = line.split(' - ');
    if (!after) continue;
    const f = before.split(' ');
    if (f.length < 6) continue;
    const point = f[4];
    const opts = f[5];
    if (point !== '/' && point !== target && !target.startsWith(`${point}/`)) continue;
    // `>=` and not `>`: a later line at the SAME depth is stacked on top of the
    // earlier one, and the top of the stack is what a write actually meets.
    if (best && best.point.length > point.length) continue;
    const a = after.split(' ');
    best = { point, opts, fstype: a[0] || '?', source: a[1] || '?' };
  }
  if (!best) return { readOnly: null, where: target, evidence: `no mount in this namespace covers ${target}` };
  // The option list is the authority, and `ro` is a whole word in it — a
  // substring test would match `errors=remount-ro` on a read-write mount.
  const readOnly = best.opts.split(',').includes('ro');
  return {
    readOnly,
    where: best.point === target ? target : `${target}, via ${best.point}`,
    evidence: `${best.source} on ${best.point}, ${best.fstype}, ${readOnly ? 'ro' : 'rw'}`,
  };
}

/**
 * What systemd actually loaded for this service, asked of systemd.
 *
 * THE LAST STEP THAT STILL NEEDED A SHELL. `etcMount` above proves /etc is
 * read-only in this namespace and therefore that it is ours; it cannot say
 * WHICH of the three reasons, so the message ended with two `systemctl show`
 * lines and a trip to the box. On a product whose premise is that nothing
 * should need SSH, "here is the command, go and type it" is the answer being
 * dodged — and it was asked for twice before this was written.
 *
 * `systemctl show` needs no privileges: it reads what the manager already has
 * loaded. So the process that noticed the problem is the process that can ask.
 *
 * `NeedDaemonReload` IS ONE OF THE THREE ANSWERS and is easy to leave out. It
 * is systemd comparing the unit on disk with the one it is running, so `yes`
 * means the file was fixed and the running service is still the old one — an
 * installer that wrote the unit and a service that never picked it up look
 * identical from every other angle.
 *
 * @param {import('../config.js').Config|{systemctlBin: string}} cfg
 * @param {string} [unit]
 * @returns {{ ok: boolean, protectSystem: string, readWritePaths: string, dropIns: string, fragment: string, needsReload: string, why: string }}
 */
export function unitProtection(cfg, unit = unitName('fleetwright')) {
  const blank = { ok: false, protectSystem: '', readWritePaths: '', dropIns: '', fragment: '', needsReload: '', why: '' };
  const props = ['ProtectSystem', 'ReadWritePaths', 'DropInPaths', 'FragmentPath', 'NeedDaemonReload'];
  let r;
  try {
    r = spawnSync(cfg.systemctlBin, ['show', unit, ...props.map((p) => `--property=${p}`)], {
      encoding: 'utf8',
      timeout: 10_000,
    });
  } catch (e) {
    return { ...blank, why: `could not run ${cfg.systemctlBin}: ${/** @type {Error} */ (e).message}` };
  }
  if (r.status !== 0) {
    // A box with no systemd at all is an ordinary answer here, not an error —
    // and `full`/`ReadWritePaths` mean nothing on one, so the caller has to be
    // able to tell that from "systemd said no".
    return { ...blank, why: String(r.stderr || r.stdout || `${cfg.systemctlBin} exited ${r.status}`).trim().slice(0, 200) };
  }
  /** @type {Record<string, string>} */
  const seen = {};
  for (const line of String(r.stdout || '').split('\n')) {
    // `split('=')` would cut a path containing one. The first `=` is the
    // separator and everything after it is the value, including nothing at all
    // — an unset property prints `ReadWritePaths=` and that empty string is the
    // answer, not a missing line.
    const at = line.indexOf('=');
    if (at > 0) seen[line.slice(0, at)] = line.slice(at + 1);
  }
  return {
    ok: true,
    protectSystem: seen.ProtectSystem ?? '',
    readWritePaths: seen.ReadWritePaths ?? '',
    dropIns: seen.DropInPaths ?? '',
    fragment: seen.FragmentPath ?? '',
    needsReload: seen.NeedDaemonReload ?? '',
    why: '',
  };
}

/**
 * The read-only-/etc case, once systemd has been asked which of the three it is.
 *
 * @param {{ ok: boolean, protectSystem: string, readWritePaths: string, dropIns: string, fragment: string, needsReload: string, why: string }} u
 */
function adviseOnProtectedEtc(u) {
  if (!u.ok) {
    return (
      `This service could not ask systemd why (${u.why || 'no reason given'}), so the two possibilities are:\n` +
      '  systemctl show fleetwright -p ProtectSystem -p ReadWritePaths -p DropInPaths -p NeedDaemonReload\n' +
      '    ReadWritePaths empty  → the unit predates the fix; re-running the installer writes it.\n' +
      '    ReadWritePaths=/etc   → a drop-in is overriding it, and DropInPaths names the file.'
    );
  }
  // SYSTEMD ANSWERS 0 FOR A UNIT IT HAS NEVER HEARD OF, with every property at
  // its default — so `ProtectSystem=no, ReadWritePaths=` comes back for a box
  // that has no such unit, and reading that as "the unit predates the fix"
  // would send somebody to re-run an installer over a service that is not what
  // is confining them. An empty FragmentPath is how systemd says "no such unit".
  if (!u.fragment) {
    return (
      'systemd has no unit called fleetwright loaded, so this service was not started by the unit\n' +
      'this advice is about — something else made /etc read-only for it. Worth checking what\n' +
      'actually launched it, and whether that carries ProtectSystem= or ReadOnlyPaths=.'
    );
  }
  // FIRST, BECAUSE IT INVALIDATES EVERYTHING BELOW IT. NeedDaemonReload is
  // systemd comparing the unit on disk with the one it is running, so `yes`
  // means every property above describes the OLD file — and a conclusion drawn
  // from ProtectSystem or ReadWritePaths would be a conclusion about a unit
  // that is no longer on disk. Checked after the `full` branch, a box whose
  // file had just been fixed would be told to re-run the installer it had
  // already run.
  if (u.needsReload === 'yes') {
    // THE ONE THAT LOOKS LIKE EVERY OTHER ONE. The file on disk is right and
    // the running service is the old one, so reading the unit would say the fix
    // is applied while the namespace says it is not.
    return (
      `systemd says the unit on disk has changed since this service started (NeedDaemonReload=yes),\n` +
      `so it is still running the OLD one — which is why the file looks correct and /etc is not.\n\n` +
      'On the box:\n' +
      '  sudo systemctl daemon-reload && sudo systemctl restart fleetwright'
    );
  }

  // ANY ProtectSystem AT ALL IS THE ANSWER, and narrowing this to `full` was
  // the third wrong version of it.
  //
  // The walk went: `full` blocked /etc; `full` + ReadWritePaths=/etc was loaded
  // by systemd and left /etc read-only anyway, measured on the box; `true`
  // blocked /usr/bin. Each fix addressed the path in the last error and
  // uncovered the next, because the sudoers grant is `apt-get -y upgrade` and
  // rewriting /usr, /etc and /boot is what that command IS.
  //
  // So the unit says `no`, and anything else is a unit that predates that.
  if (u.protectSystem && u.protectSystem !== 'no') {
    return (
      `systemd loaded this unit with ProtectSystem=${u.protectSystem}${u.readWritePaths ? ` and ReadWritePaths=${u.readWritePaths}` : ''}.\n` +
      'Every setting of that makes some of /usr, /boot and /etc read-only for this service and every\n' +
      'command it runs — and `apt-get -y upgrade`, which is the one thing this service is allowed to do\n' +
      'as root, rewrites exactly those. There is no setting of it that lets an upgrade work.\n\n' +
      `The unit uses ProtectSystem=no now. This box is on an older one${u.fragment ? ` (${u.fragment})` : ''}.\n` +
      'Re-running the installer writes it:\n' +
      '  curl -fsSL <your coordinator>/install | sudo /bin/sh'
    );
  }
  // EVERYTHING BELOW IS A CURRENT UNIT, and this branch had an older meaning
  // baked into it twice over.
  //
  // It used to conclude "predates the fix" from ReadWritePaths being ABSENT,
  // because the fixed unit was `full` + `ReadWritePaths=/etc`. #452 removed
  // that pair, so an absent ReadWritePaths is now what a CORRECT unit looks
  // like — and this branch went on reading it as the broken one. A box on the
  // current unit with a read-only /etc for any other reason was told to re-run
  // the installer, which is the exact wrong answer this whole function was
  // rewritten to stop giving, shipped inside the fix for it.
  //
  // So the conclusion is keyed on ProtectSystem, which is the thing that
  // actually decides it. `full` is handled above; anything else — `yes`,
  // `true`, `strict`, `no` — is a unit that is not making /etc read-only, so
  // something else did.
  if (u.dropIns) {
    return (
      `This unit is current (ProtectSystem=${u.protectSystem || 'unset'}), so it is not what made /etc\n` +
      'read-only — but systemd loaded drop-ins on top of it:\n' +
      `${u.dropIns.split(/\s+/).filter(Boolean).map((f) => `  ${f}`).join('\n')}\n` +
      'Look for ProtectSystem=, ReadOnlyPaths= or InaccessiblePaths= in those.'
    );
  }
  return (
    `This unit is current (ProtectSystem=${u.protectSystem || 'unset'}) with no drop-ins, so neither the\n` +
    'unit nor this service is what made /etc read-only. Somewhere else did:\n' +
    '  systemctl show fleetwright -p ReadOnlyPaths -p InaccessiblePaths -p TemporaryFileSystem\n' +
    '  findmnt -o TARGET,SOURCE,OPTIONS /etc      # a read-only mount over /etc\n' +
    '  dmesg | tail                               # a filesystem remounted read-only after an error\n\n' +
    'That last one is the case that matters: a disk that hit an I/O error goes read-only by itself, ' +
    'and it will keep failing until it is checked.'
  );
}

/**
 * What to do about it, for the failures apt actually has.
 *
 * THIS USED TO SAY ONE THING FOR EVERYTHING:
 *
 *   On the box: sudo apt-get -y upgrade
 *   A package whose service failed to start usually explains itself in:
 *   systemctl status <name>
 *
 * which is good advice for exactly one failure and wrong for the rest. It was
 * reported against a box whose root filesystem is mounted read-only:
 *
 *   unable to create '/etc/debian_version.dpkg-new': Read-only file system
 *
 * Running the suggested command there fails identically, and `systemctl status`
 * has nothing to do with it — so a person is sent to a machine to type two
 * things that cannot help. A confident remedy for a diagnosis nobody made costs
 * more than no remedy: it spends somebody's trip to the box, and it teaches
 * them that the advice is decoration.
 *
 * Each of these has a different fix, which is the whole reason to tell them
 * apart. The generic sentence stays as the last case, where it is honest —
 * "here is the command, go and look" is a fine answer when nothing recognises
 * the failure.
 *
 * @param {string} detail what apt and dpkg said
 * @param {import('../config.js').Config|{systemctlBin: string}|null} [cfg] so the
 *   advice can ask systemd which of the three reasons it is, rather than print
 *   the command that would
 * @param {string} [mountInfo] where to measure the mounts, so a test can supply
 *   a fixture rather than asserting against whatever the machine running it
 *   happens to have mounted — which is how this test would silently change its
 *   mind depending on the box, and this file is about exactly that mistake
 */
export function adviseOnFailure(detail, mountInfo = '/proc/self/mountinfo', cfg = /** @type {any} */ (null)) {
  const said = String(detail || '');

  if (/password is required|not allowed/i.test(said)) {
    return 'That is the sudoers rule missing — see /upgrade with FLEETWRIGHT_SYSTEM_UPGRADE unset for the exact line.';
  }
  if (/read-only file system/i.test(said)) {
    // ALMOST ALWAYS OURS, AND I GOT THIS WRONG ONCE ALREADY. The first version
    // of this blamed the image and said nothing typed on the box would help —
    // told to somebody whose filesystem was perfectly writable.
    //
    // fleetwright.service used to set `ProtectSystem=full`, which makes /usr,
    // /boot AND /etc read-only for the service and every child of it. A mount
    // namespace is not something `sudo` escapes, so the sanctioned
    // `sudo -n apt-get` inherited it and dpkg could not write
    // /etc/debian_version. The upgrade now runs in its own oneshot unit
    // (install/fleetwright-upgrade.service) with no such protection, so a box
    // that still shows this is on the old grant and the old unit — a re-run
    // of the installer, not a new image. Naming the unit is what makes that
    // findable; "your filesystem is read-only" sent somebody to look at a
    // filesystem that was fine.
    //
    // AND THEN THAT WAS WRONG TOO, WHICH IS WHY THIS NOW MEASURES.
    //
    // The advice above shipped in #441, which is also the release that added
    // ReadWritePaths=/etc. So a box running #441 or later already had the fix
    // the message told it to go and get — and one of them re-ran the installer,
    // as instructed, and failed identically. Twice now this function has
    // produced a confident remedy for a diagnosis nobody made.
    //
    // The process reading this IS the process whose namespace dpkg inherited.
    // It does not have to reason about the unit file: it can look at its own
    // mounts. So it does, and what it says depends on what it found rather than
    // on what is usually true.
    // THE PATH THAT ACTUALLY FAILED, not the one this bug first appeared at.
    const failed = pathFromDpkg(said) || '/etc';
    const mount = mountFor(failed, mountInfo);
    if (mount.readOnly === true) {
      // AND THEN ASK SYSTEMD WHICH OF THE THREE, rather than printing the
      // command that would. The first version of this branch ended with two
      // `systemctl show` lines and a trip to the box, on a product whose whole
      // premise is that nothing should need one — and it was asked for twice
      // before anybody thought to have the service ask for itself.
      return (
        `Measured from this service just now: ${mount.where} is mounted READ-ONLY in this process's\n` +
        `mount namespace (${mount.evidence}). dpkg inherited that namespace, and sudo does not\n` +
        'escape one, so this is ours and not the disk.\n\n' +
        adviseOnProtectedEtc(unitProtection(cfg || /** @type {any} */ ({ systemctlBin: 'systemctl' })))
      );
    }
    if (mount.readOnly === false) {
      // THE CASE THE OLD MESSAGE COULD NOT EXPRESS, and the one a person is
      // standing in when they say "it still fails". Sending them to re-run the
      // installer again would spend a second trip to the box on a fix that has
      // already been applied.
      return (
        `Measured from this service just now: ${mount.where} is mounted READ-WRITE in this process's\n` +
        `mount namespace (${mount.evidence}), so ProtectSystem is NOT what stopped dpkg — and\n` +
        're-running the installer will not change anything.\n\n' +
        'Something else made that one path read-only. Worth looking at, in this order:\n' +
        '  findmnt -o TARGET,SOURCE,OPTIONS /etc      # a separate read-only mount over /etc\n' +
        '  systemctl show fleetwright -p ReadOnlyPaths -p DropInPaths\n' +
        '  dmesg | tail                               # a filesystem remounted read-only after an error\n\n' +
        'That last one is the case that matters: a disk that hit an I/O error goes read-only by itself, ' +
        'and it will keep failing until it is checked.'
      );
    }
    // COULD NOT TELL, said as itself. /proc/self/mountinfo is how this is
    // measured and a kernel that does not offer it leaves the question open —
    // which is a different answer from either of the two above, and rounding it
    // to the likely one is how the first two versions of this went wrong.
    return (
      'dpkg could not write to /etc. This service could not read its own mounts to say whether that\n' +
      `is ours (${mount.evidence}), so both are still open:\n\n` +
      '  systemctl show fleetwright -p ProtectSystem -p ReadWritePaths -p DropInPaths\n' +
      '    ProtectSystem=full with no ReadWritePaths=/etc is ours, and re-running the installer fixes it.\n' +
      '  findmnt -o TARGET,SOURCE,OPTIONS /etc\n' +
      '    a read-only mount there is the box, and re-running the installer will not help.'
    );
  }
  if (/dpkg was interrupted|dpkg --configure -a/i.test(said)) {
    return 'dpkg was interrupted and has to be finished before anything else installs:\n  sudo dpkg --configure -a';
  }
  if (/could not get lock|unable to (?:acquire|lock)/i.test(said)) {
    return (
      'Something else is holding apt — usually unattended-upgrades on a timer. ' +
      'It finishes on its own; try again in a few minutes rather than killing it, ' +
      'because a half-finished dpkg run is the failure above this one.'
    );
  }
  if (/no space left on device/i.test(said)) {
    return 'The disk is full. `sudo apt-get clean` frees the package cache, which is often enough to get moving again.';
  }
  if (/temporary failure resolving|could not resolve|failed to fetch|connection timed out/i.test(said)) {
    return 'This box could not reach its package mirror. That is a network or DNS fault rather than an apt one, and apt will work once it can.';
  }
  // NOTHING RECOGNISED IT, and this is the honest answer for that: the detail
  // above is the whole of what apt said, and this names the command rather than
  // sending somebody to "the box" to work out what to type.
  return (
    'On the box: sudo apt-get -y upgrade\n' +
    'A package whose service failed to start usually explains itself in: systemctl status <name>'
  );
}
