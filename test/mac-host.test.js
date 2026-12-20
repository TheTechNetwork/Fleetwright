// A Fleetwright box on a Mac, as far as it can be proved on Linux.
//
//   node --test test/mac-host.test.js
//
// The macOS contract (shared by the host, coordinator, iOS, Android and docs
// layers) has a Mac say what it is on /api/state and the health frame — the
// `platform` block, and `platform` as the reason it runs no sandbox — and has
// the installer's root half and the update watchdog run there. What only a Mac
// can prove is .github/workflows/mac-host.yml's: it installs with the phone's
// line, updates from the app and watches the watchdog revert, on an xcode-27
// runner. What is proved here is everything that does not need one: the block
// on both operating systems, the reason and the /sandbox refusal through the
// hub a Mac runs, the shape the sidecar holds the block to, the Darwin branch
// of the watchdog's uptime rule, and that the installer and `doctor` print
// the same pmset line.
//
// A MAC IS process.platform, swapped for the case and put back. The hub reads
// it where a Mac's answers differ, as it reads process.env for its supervisor,
// and no seam exists for a test to pass it instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { platformFacts, CONFIRM_BIN, CONFIRM_CLOCK } from '../src/core/platform.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { factsFrom } from '../src/fleet/host/sidecar.js';
import { dispatch } from '../src/adapters/commands.js';
import { systemUpdates } from '../src/core/upgrades.js';
import { PMSET_FIX, sleepMinutes } from '../src/core/mac-sleep.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** process.platform is `darwin` until the case ends. @param {import('node:test').TestContext} t */
function onAMac(t) {
  const was = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...was, value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', /** @type {PropertyDescriptor} */ (was)));
}

// --- the platform block ------------------------------------------------------

test('the platform block says what each operating system lets the fleet do, and only what is so', () => {
  const both = (/** @type {string} */ p) => new Set([CONFIRM_BIN[p === 'darwin' ? 'darwin' : 'linux'], CONFIRM_CLOCK[p === 'darwin' ? 'darwin' : 'linux']]);
  /** @type {Array<[string, string, Record<string, string>, Set<string>, number|undefined, object]>} */
  const cases = [
    ['a systemd box with its watchdog', 'linux', { INVOCATION_ID: 'x' }, both('linux'), undefined,
      { os: 'linux', service: 'systemd', selfRestart: true, autoRevert: true, sandbox: 'available', systemUpgrades: 'available', reboot: 'available' }],
    ['a Mac under the plists, with its watchdog', 'darwin', { FLEETWRIGHT_SUPERVISOR: 'launchd' }, both('darwin'), 600_000,
      { os: 'darwin', service: 'launchd', selfRestart: true, autoRevert: true, sandbox: 'unavailable', systemUpgrades: 'unavailable', reboot: 'unavailable' }],
    // A Mac installed before it had a watchdog: the script, and no clock.
    ['a Mac with the script and no LaunchDaemon', 'darwin', { FLEETWRIGHT_SUPERVISOR: 'launchd' }, new Set([CONFIRM_BIN.darwin]), undefined,
      { os: 'darwin', service: 'launchd', selfRestart: true, autoRevert: false, sandbox: 'unavailable', systemUpgrades: 'unavailable', reboot: 'unavailable' }],
    // A Linux clock is not a Mac's: each looks for its own.
    ['a Mac holding only a systemd timer', 'darwin', {}, both('linux'), undefined,
      { os: 'darwin', service: 'none', selfRestart: false, autoRevert: false, sandbox: 'unavailable', systemUpgrades: 'unavailable', reboot: 'unavailable' }],
    // FLEETWRIGHT_UPDATE_CONFIRM_MS=0: no trial is armed, so nothing is put back.
    ['commit-confirm off', 'linux', { INVOCATION_ID: 'x' }, both('linux'), 0,
      { os: 'linux', service: 'systemd', selfRestart: true, autoRevert: false, sandbox: 'available', systemUpgrades: 'available', reboot: 'available' }],
  ];
  for (const [what, platform, env, files, updateConfirmMs, want] of cases) {
    assert.deepEqual(platformFacts({ updateConfirmMs }, { platform, env, exists: (p) => files.has(p) }), want, what);
  }
});

/** A hub as a Mac's runs it, on loopback, with the token it would have. @param {import('node:test').TestContext} t */
async function macHub(t) {
  onAMac(t);
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'machub-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({
    stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: 'a-mac', workdir: path.join(stateDir, 'work'),
    maxSessions: 5, loginEnabled: true,
    // What install.sh leaves a Mac with: no sandbox. And set on as well, below,
    // because the answer must not depend on it: there is nothing to turn on.
    sandbox: false, sandboxUserns: 'nomap', sandboxCredentialsFile: '',
    sandboxImage: 'ghcr.io/example/fleetwright-session:latest', sandboxImagePinned: false,
    releaseChannel: '', rulesFile: path.join(stateDir, 'CLAUDE.md'), updateConfirmMs: 600_000,
  });
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const token = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions, login, token });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  return {
    cfg,
    state: async () => (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json(),
  };
}

test('a Mac says `platform`, not `off`, and carries its platform block to the health frame', async (t) => {
  // `off` is answered by the fleet with "turn its sandbox on", which a Mac
  // cannot: podman there is a Linux VM with no Xcode in it. `platform` has no
  // fix, and the rest of the reasons are about a sandbox that does not exist.
  const h = await macHub(t);
  for (const sandbox of [false, true]) {
    h.cfg.sandbox = sandbox;
    const state = await h.state();
    assert.equal(state.sandboxed, false, `sandbox ${sandbox}`);
    assert.equal(state.sandboxedWhy, 'platform', `sandbox ${sandbox}`);
    assert.deepEqual(state.sandboxedAlso, [], `sandbox ${sandbox}`);
    assert.equal(state.platform.os, 'darwin');
    assert.equal(state.platform.sandbox, 'unavailable');
    assert.equal(state.platform.systemUpgrades, 'unavailable');
    assert.equal(state.platform.reboot, 'unavailable');
    // And through the sidecar, which is what the coordinator stores.
    const facts = factsFrom(state);
    assert.equal(facts.sandboxedWhy, 'platform');
    assert.deepEqual(facts.platform, state.platform);
  }
});

test('the sidecar holds the platform block to the contract: a bad field is dropped, never defaulted', () => {
  // The coordinator does the same on arrival; this is so a box never sends
  // what it would drop. Absent, from an older hub, is null: cannot tell.
  assert.equal(factsFrom({}).platform, null);
  assert.equal(factsFrom({ platform: 'darwin' }).platform, null);
  assert.equal(factsFrom({ platform: { os: 'windows', reboot: 'maybe' } }).platform, null, 'nothing valid left');
  assert.deepEqual(
    factsFrom({ platform: { os: 'darwin', service: 'launchd', selfRestart: 'yes', autoRevert: false, sandbox: 'unavailable', extra: 1 } }).platform,
    { os: 'darwin', service: 'launchd', autoRevert: false, sandbox: 'unavailable' },
  );
});

test('/sandbox on a Mac answers that there is no image to choose, and changes nothing when told to', async (t) => {
  // The coordinator still sends the verb to a Mac and the fleet's tools offer
  // it; a Mac runs no session container, so a choice of image would be
  // reported as made and change nothing.
  onAMac(t);
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'macsandbox-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, sandboxImage: 'ghcr.io/example/fleetwright-session:latest', sandboxImagePinned: false });
  const asked = await dispatch({ cfg }, '/sandbox');
  assert.equal(asked.ok, true);
  assert.match(asked.text, /Sessions on this Mac run without a container, so there is no session image to choose/);
  const told = await dispatch({ cfg }, '/sandbox browser');
  assert.equal(told.ok, false);
  assert.match(told.text, /Nothing was changed/);
  assert.equal(told.sandbox, undefined);
  assert.equal(existsSync(path.join(stateDir, 'sandbox-variant')), false, 'nothing was written');
});

// --- what cannot be told ------------------------------------------------------

test('a box whose package manager cannot be read says it cannot tell whether a reboot is pending', (t) => {
  // It said `false` — "no reboot pending" — on every box it could not read: a
  // Mac, a box without apt, an apt that failed. With no apt to run (on a Mac
  // there is none at all), the answer is null.
  const was = process.env.PATH;
  process.env.PATH = path.join(os.tmpdir(), 'no-such-directory');
  t.after(() => { process.env.PATH = was; });
  const s = systemUpdates();
  assert.equal(s.supported, false);
  assert.equal(s.rebootRequired, null);
});

// --- the watchdog's uptime rule on a Mac ---------------------------------------

/**
 * The watchdog run as Darwin runs it, on Linux: `uname` says Darwin, `sysctl`
 * prints kern.boottime in the Mac's own shape, and `mv` takes BSD's -h (do not
 * follow a link to a directory) by handing GNU's -T the same rename. Only
 * those three are stood in for; the script, the rename and the files are real.
 *
 * @param {import('node:test').TestContext} t @param {number} bootedSecondsAgo
 */
function macWatchdog(t, bootedSecondsAgo, wokeSecondsAgo = null) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'macwd-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const v of ['main-1', 'main-2']) mkdirSync(path.join(base, 'releases', v), { recursive: true });
  symlinkSync(path.join(base, 'releases', 'main-2'), path.join(base, 'current'));
  const stateDir = path.join(base, 'state');
  mkdirSync(stateDir);
  const bin = path.join(base, 'bin');
  mkdirSync(bin);
  const boot = Math.floor(Date.now() / 1000) - bootedSecondsAgo;
  const tool = (/** @type {string} */ name, /** @type {string} */ body) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  tool('uname', 'echo Darwin');
  const wake = wokeSecondsAgo === null ? 0 : Math.floor(Date.now() / 1000) - wokeSecondsAgo;
  tool('sysctl', [
    `[ "$*" = "-n kern.boottime" ] && { echo "{ sec = ${boot}, usec = 52384 } Tue Dec  2 04:33:20 2026"; exit 0; }`,
    `[ "$*" = "-n kern.waketime" ] && { echo "{ sec = ${wake}, usec = 0 } Tue Dec  2 05:00:00 2026"; exit 0; }`,
    'exit 1',
  ].join('\n'));
  tool('mv', `[ "$1" = -hf ] || { echo "not BSD's spelling: $1" >&2; exit 64; }\nshift\nexec /bin/mv -Tf "$@"`);
  // Armed ten minutes ago with a five-minute window, and only the hub's half
  // of the health ever arrived: past the deadline on the clock.
  const trial = path.join(stateDir, 'update-confirm');
  writeFileSync(trial, `FROM=main-1\nTO=main-2\nWINDOW_MS=300000\nARMED_AT=${Date.now() - 600_000}\n`);
  const old = new Date(Date.now() - 5000);
  utimesSync(trial, old, old);
  writeFileSync(path.join(stateDir, 'confirm-hub.ok'), '');
  const r = spawnSync('sh', [path.join(ROOT, 'install', 'fleetwright-confirm')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FLEET_BASE: base, FLEETWRIGHT_STATE_DIR: stateDir },
  });
  assert.equal(r.status, 0, r.stderr);
  return { current: path.basename(readlinkSync(path.join(base, 'current'))), marker: path.join(stateDir, 'restart-marker.json'), trial };
}

test('on a Mac the watchdog takes its uptime from kern.boottime, and waits a whole window after a boot', (t) => {
  // There is no /proc on a Mac; read there, the uptime was 0 and no update
  // could ever be reverted. Read on this Linux box, it would be this box's
  // uptime and the revert would fire however recently the "Mac" booted.
  // Booted a minute ago, inside a five-minute window: left on trial.
  const fresh = macWatchdog(t, 60);
  assert.equal(fresh.current, 'main-2', 'a Mac back from a restart is given its window');
  assert.ok(existsSync(fresh.trial), 'and the trial stays open');

  // Booted an hour ago but asleep until a minute ago: kern.boottime counts the
  // sleep, so on it alone this was reverted on the first tick after waking,
  // before the hub had reconnected. Measured from the wake, it waits.
  const woke = macWatchdog(t, 3600, 60);
  assert.equal(woke.current, 'main-2', 'a Mac back from sleep is given its window');
  assert.ok(existsSync(woke.trial));

  // Up an hour, past the window and the deadline: put back, through BSD's mv.
  const up = macWatchdog(t, 3600);
  assert.equal(up.current, 'main-1', 'current points back at the release before');
  assert.equal(JSON.parse(readFileSync(up.marker, 'utf8')).actor, 'auto-rollback');
  assert.equal(existsSync(up.trial), false);
});

// --- sleep -------------------------------------------------------------------

test('the installer and doctor print the same pmset line, and doctor reads pmset’s own words', () => {
  // Decision 6: neither changes how a Mac sleeps, and both say how. Two
  // copies of one command drift; this holds them to one.
  const sh = readFileSync(path.join(ROOT, 'install', 'install.sh'), 'utf8');
  assert.ok(sh.includes(`printf '      ${PMSET_FIX}\\n'`), `install.sh does not print ${PMSET_FIX}`);
  assert.doesNotMatch(sh, /^\s*pmset -[ac]/m, 'the installer changes power settings');
  // `pmset -g` on an Apple Silicon Mac mini, settings in use.
  const said = [
    'System-wide power settings:',
    'Currently in use:',
    ' standby              0',
    ' Sleep On Power Button 1',
    ' hibernatefile        /var/vm/sleepimage',
    ' powernap             1',
    ' disksleep            10',
    ' sleep                1 (sleep prevented by sharingd)',
    ' displaysleep         10',
  ].join('\n');
  assert.equal(sleepMinutes(said), 1);
  assert.equal(sleepMinutes(said.replace(' sleep                1 (sleep prevented by sharingd)', ' sleep                0')), 0);
  assert.equal(sleepMinutes('pmset: command not found'), null);
});

// --- root never runs what the service user put on its PATH -----------------

/**
 * A directory of stand-ins for tools a Mac does not have, or that root must
 * never find on the caller's PATH, each of which writes its name to `ran`
 * when it is executed. The test then asks whether any ran.
 *
 * @param {import('node:test').TestContext} t
 */
function plantedTools(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'planted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o755);
  const ran = path.join(dir, 'ran');
  writeFileSync(ran, '');
  chmodSync(ran, 0o666);
  for (const name of ['uname', 'runuser', 'getent', 'loginctl', 'tmux', 'curl', 'sudo', 'sha256sum', 'tar', 'bash', 'launchctl', 'node', 'pmset']) {
    // uname answers Darwin, as a planted one would to steer the branch.
    writeFileSync(path.join(dir, name), `#!/bin/sh\necho ${name} >> "${ran}"\n${name === 'uname' ? 'echo Darwin' : 'exit 1'}\n`);
    chmodSync(path.join(dir, name), 0o755);
  }
  return { dir, ran: () => readFileSync(ran, 'utf8').split('\n').filter(Boolean) };
}

const isRoot = process.getuid?.() === 0;
const nobodyId = spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' });
const canBeNobody = isRoot && nobodyId.status === 0 && existsSync('/usr/bin/sudo') && existsSync('/usr/bin/shasum');

test('the update helper on a Mac runs nothing from the caller’s PATH, uname first', { skip: !canBeNobody && 'needs root, /usr/bin/sudo, shasum and a nobody account' }, (t) => {
  // FOUND BY A SECURITY REVIEW, AND REPRODUCED: sudo on a Mac keeps the
  // caller's PATH, the caller is the service user, and the helper's first
  // command, `uname`, was looked up on it — as root. Then `command -v runuser`
  // (a Mac has none) on the same PATH, to unpack as the base's owner. The
  // Darwin branch is forced the way sudo's env_reset cannot be told to
  // (FLEETWRIGHT_HELPER_PLATFORM); the planted tools are first on PATH, and the
  // run goes as far as unpacking as that owner, which is where runuser was
  // looked for. It stops at BSD's `mv -h`, which Linux's mv does not have.
  const planted = plantedTools(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'machelper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o755);
  const stage = path.join(root, 'stage', 'fleetwright-host-v2');
  mkdirSync(path.join(stage, 'install'), { recursive: true });
  writeFileSync(path.join(stage, 'package.json'), '{"version":"v2"}');
  writeFileSync(path.join(stage, 'install', 'install.sh'), '#!/bin/bash\necho "installer ran $*"\n');
  chmodSync(path.join(stage, 'install', 'install.sh'), 0o755);
  const dist = path.join(root, 'dist');
  mkdirSync(dist);
  spawnSync('tar', ['-czf', path.join(dist, 'r.tar.gz'), '-C', path.dirname(stage), 'fleetwright-host-v2']);
  const sha = spawnSync('shasum', ['-a', '256', path.join(dist, 'r.tar.gz')], { encoding: 'utf8' }).stdout.split(' ')[0];
  writeFileSync(path.join(dist, 'manifest.json'), `{\n  "version": "v2",\n  "file": "r.tar.gz",\n  "sha256": "${sha}"\n}\n`);
  const manifestFile = path.join(root, 'release-manifest');
  writeFileSync(manifestFile, `file://${dist}/manifest.json\n`);
  chmodSync(manifestFile, 0o644);
  // A checkout, as the helper's bring-forward wants one, and a base that is
  // the service user's (nobody's), so the unpack runs as them.
  mkdirSync(path.join(root, 'checkout', '.git'), { recursive: true });
  const base = path.join(root, 'base');
  mkdirSync(base);
  spawnSync('chown', ['nobody', base]);
  const envFile = path.join(root, 'env');
  writeFileSync(envFile, `FLEETWRIGHT_INSTALL_DIR=${root}/checkout\nFLEETWRIGHT_STATE_DIR=${root}/state\n`);
  const r = spawnSync('sh', [path.join(ROOT, 'install', 'fleetwright-migrate')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${planted.dir}:${process.env.PATH}`,
      FLEETWRIGHT_HELPER_PLATFORM: 'darwin',
      FLEETWRIGHT_ENV_FILE: envFile,
      FLEETWRIGHT_RELEASE_MANIFEST_FILE: manifestFile,
      FLEETWRIGHT_BASE: base,
      FLEETWRIGHT_UNIT_DIR: path.join(root, 'units'),
    },
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.deepEqual(planted.ran(), [], `root ran the caller's tools:\n${out}`);
  assert.match(out, /sha256 ok/, out);
  assert.match(out, /could not lay v2 out .* as nobody/, 'it reached the unpack as the base’s owner');
});

test('the installer on a Mac finds a home, tmux and node by Apple’s paths, never a bare name on the caller’s PATH', (t) => {
  // The installer's own root-run names, as functions it defines: getent is
  // glibc's and a Mac has none, so a `getent` found there was put there;
  // tmux and node are Homebrew's, the account's to replace, reached by path
  // and run through root_may_run.
  const planted = plantedTools(t);
  const sh = path.join(ROOT, 'install', 'install.sh');
  const r = spawnSync('/bin/bash', ['-c', `
fn() { awk -v name="$1" '$0 ~ "^"name"\\\\(\\\\) \\\\{" {p=1} p {print} p && /^}/ {exit}' "$FW_INSTALL_SH"; }
eval "$(fn user_home)"; eval "$(fn tmux_bin)"
PLATFORM=macos
user_home nobody >/dev/null
tmux_bin >/dev/null || true
`], { encoding: 'utf8', env: { ...process.env, FW_INSTALL_SH: sh, PATH: `${planted.dir}:${process.env.PATH}` } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(planted.ran(), [], 'a Mac’s installer ran a tool off the caller’s PATH');

  // And the lines that are not functions: PATH is Apple's four directories
  // before the first command on a Mac, with nothing of the caller's after
  // them, and the Linux-only tools are asked only on Linux.
  const text = readFileSync(sh, 'utf8');
  const top = text.slice(0, text.indexOf('set -euo pipefail'));
  assert.match(top, /\[ "\$\(\/usr\/bin\/uname -s 2>\/dev\/null\)" = Darwin \]; then\n  PATH=\/usr\/bin:\/bin:\/usr\/sbin:\/sbin\n/);
  assert.doesNotMatch(text, /^\s*(?:export )?PATH="[^"\n]*:\$PATH"/m, 'root’s PATH keeps the caller’s on the end');
  assert.match(text, /if \[ "\$PLATFORM" = linux \] && command -v loginctl/);
});

test('the install line on a Mac checks and unpacks the release with Apple’s tools, never the caller’s', (t) => {
  // bootstrap.sh is root's one way in on a Mac (the box tells people to re-run
  // the line), and sudo there keeps the person's PATH, Homebrew's first. A
  // `sha256sum` found on it (a Mac has none) ran as root and chose the hash;
  // `curl`, `tar` and `bash` after it the same. The Darwin branch is forced
  // with FLEETWRIGHT_BOOTSTRAP_PLATFORM; the planted tools are first on PATH.
  const planted = plantedTools(t);
  const root = mkdtempSync(path.join(os.tmpdir(), 'macboot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage', 'fleetwright-host-v7');
  mkdirSync(path.join(stage, 'install'), { recursive: true });
  writeFileSync(path.join(stage, 'install', 'install.sh'), '#!/bin/bash\necho "the release installer ran $*"\n');
  chmodSync(path.join(stage, 'install', 'install.sh'), 0o755);
  const dist = path.join(root, 'dist');
  mkdirSync(dist);
  spawnSync('/bin/tar', ['-czf', path.join(dist, 'r.tar.gz'), '-C', path.dirname(stage), 'fleetwright-host-v7']);
  const sha = spawnSync('/usr/bin/shasum', ['-a', '256', path.join(dist, 'r.tar.gz')], { encoding: 'utf8' }).stdout.split(' ')[0];
  writeFileSync(path.join(dist, 'manifest.json'), `{\n  "version": "v7",\n  "file": "r.tar.gz",\n  "sha256": "${sha}"\n}\n`);
  const r = spawnSync('/bin/sh', [path.join(ROOT, 'install', 'bootstrap.sh')], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${planted.dir}:${process.env.PATH}`,
      FLEETWRIGHT_BOOTSTRAP_PLATFORM: 'darwin',
      FLEETWRIGHT_MANIFEST: `file://${dist}/manifest.json`,
      FLEETWRIGHT_BASE: path.join(root, 'base'),
      FLEETWRIGHT_DIR: path.join(root, 'no-checkout'),
    },
  });
  const out = `${r.stdout}${r.stderr}`;
  assert.deepEqual(planted.ran(), [], `root ran the caller's tools:\n${out}`);
  assert.match(out, /v7, sha256 ok/, out);
  assert.match(out, /the release installer ran/, out);
});

test('a Mac’s plist takes only plain path characters, so nothing in a value is markup or sed', () => {
  // `<` and `&` are markup in a plist root loads; `|` ends the sed expression
  // that writes it, `\\` and a newline bend it, and BSD sed's `w file` has
  // root write a file. The values come partly from the service user's shell.
  const sh = readFileSync(path.join(ROOT, 'install', 'install.sh'), 'utf8');
  const fn = sh.slice(sh.indexOf('install_unit() {'), sh.indexOf('\n}\n', sh.indexOf('install_unit() {')));
  const guard = /case "\$v" in \*\[!A-Za-z0-9\._\/:\+@-\]\*\)/;
  assert.match(fn, guard, 'install_unit no longer holds a Mac’s values to a character set');
  assert.ok(fn.search(guard) < fn.indexOf('sed -e "s|__USER__|'), 'the check comes after the sed that writes the plist');
  // The installer's own pattern, read out of install_unit and out of
  // user_which, so a character dropped from either is caught here.
  const sets = [fn, sh.slice(sh.indexOf('user_which() {'), sh.indexOf('\n}\n', sh.indexOf('user_which() {')))]
    .map((text) => (/case "\$(?:v|found)" in (\*\[![^\]]*\]\*)\)/.exec(text) ?? [])[1]);
  assert.ok(sets.every(Boolean), 'a character set moved');
  const allowed = (/** @type {string} */ v) =>
    sets.every((set) => spawnSync('bash', ['-c', `case "$1" in ${set}) exit 1 ;; esac`, 'sh', v]).status === 0);
  assert.ok(allowed('/Users/eli/.nvm/versions/node/v24.10.0/bin:/opt/homebrew/bin:/usr/bin'));
  // An underscore is a Mac short name's (john_doe) and a service account's
  // (_fleetwright): refusing it would stop an ordinary install.
  for (const good of ['john_doe', '/Users/john_doe/.local/bin', '_fleetwright']) assert.ok(allowed(good), good);
  for (const bad of ['/x<y', '/a&b', '/a|w /etc/sudoers.d/x', '/a\\b', '/a\nb', '/Users/John Smith/bin']) {
    assert.equal(allowed(bad), false, JSON.stringify(bad));
  }
});

test('the uninstaller on a Mac pins root’s PATH and HOME before its first command', (t) => {
  // A Mac keeps no root-owned copy of the release, so uninstall.sh runs as
  // root out of `current`, under sudo's kept PATH. Its own preamble is run
  // here — the whole file would uninstall this machine — with the Darwin
  // branch forced and planted tools first on the caller's PATH, and then the
  // names the rest of the script runs, each of which must be Apple's.
  const planted = plantedTools(t);
  const un = readFileSync(path.join(ROOT, 'install', 'uninstall.sh'), 'utf8');
  const preamble = un.slice(0, un.indexOf('set -euo pipefail\n'));
  assert.ok(preamble.length > 0, 'the preamble moved');
  const r = spawnSync('/bin/bash', ['-c', `${preamble}
printf 'HOME=%s\\n' "$HOME"
for c in uname launchctl node pmset curl tar sudo sha256sum getent loginctl; do "$c" --version >/dev/null 2>&1 || true; done`], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${planted.dir}:${process.env.PATH}`, HOME: '/home/somebody', FLEETWRIGHT_UNINSTALL_PLATFORM: 'darwin' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(planted.ran(), [], 'root ran a tool off the caller’s PATH');
  assert.match(r.stdout, /^HOME=\/var\/root$/m);
});
