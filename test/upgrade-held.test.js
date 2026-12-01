// Held-back packages: said, and upgraded once a person has seen what that takes.
//
//   node --test test/upgrade-held.test.js
//
// rpi-7550's phone said "1 package can be upgraded" (rpd-applications), and
// Apply system upgrade never installed it. The count is `apt list
// --upgradable`; the apply is `apt-get -y upgrade`, which keeps back a package
// whose new version needs another package installed or removed. So the box
// now says which packages Apply leaves and exactly what upgrading them would
// install, upgrade and remove, and upgrades them by that plan's id, checked
// once by the hub and again by root (install/fleetwright-upgrade-held).
//
// Everything apt here is a stand-in: one directory of fake `apt`, `apt-get`
// and `apt-mark` first on PATH, answering from the fixtures below, and an
// `apt-get` that only records what it was asked to run. The hub's reading and
// the root script both spawn those same binaries, which is what lets one test
// hold the two plan ids to each other. Nothing here runs sudo or a real apt.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

import { heldUpdates, describeHeld, runHeldUpgrade, runUpgrade, HELD_UPGRADE_UNIT } from '../src/core/upgrades.js';
import { dispatch, parse } from '../src/adapters/commands.js';
import { Sidecar, toCommandLine } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { startStubHub } from './helpers/stub-hub.js';

const here = (/** @type {string} */ p) => new URL(`../${p}`, import.meta.url).pathname;
const SCRIPT = here('install/fleetwright-upgrade-held');
const UNIT = here('install/fleetwright-upgrade-held.service');
const has = (/** @type {string} */ bin) => spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).status === 0;

// WHAT A PI SAYS, as LC_ALL=C apt prints it. curl moves with the ordinary
// upgrade; fleetwright has its own door; lxplug-network is held by the
// operator with apt-mark; rpd-applications is the one apt keeps back.
const LISTING = [
  'Listing...',
  'curl/stable-security 8.6.0-2 arm64 [upgradable from: 8.5.0-1]',
  'fleetwright/stable 0.4.0 arm64 [upgradable from: 0.3.2]',
  'lxplug-network/stable 0.9 arm64 [upgradable from: 0.8]',
  'rpd-applications/stable 1.31 arm64 [upgradable from: 1.18]',
  '',
].join('\n');
const SIMULATED_UPGRADE = [
  'NOTE: This is only a simulation!',
  '      apt-get needs root privileges for real execution.',
  'Reading package lists...',
  'Building dependency tree...',
  'Calculating upgrade...',
  'The following packages have been kept back:',
  '  lxplug-network rpd-applications',
  'The following packages will be upgraded:',
  '  curl fleetwright',
  '2 upgraded, 0 newly installed, 0 to remove and 2 not upgraded.',
  'Inst curl [8.5.0-1] (8.6.0-2 Debian-Security:12/stable-security [arm64])',
  'Inst fleetwright [0.3.2] (0.4.0 Fleetwright:stable [arm64])',
  'Conf curl (8.6.0-2 Debian-Security:12/stable-security [arm64])',
  'Conf fleetwright (0.4.0 Fleetwright:stable [arm64])',
  '',
].join('\n');
const HOLDS = 'lxplug-network\n';
// The plan for rpd-applications: a removal with a version and one without, two
// fresh dependencies, a dependency moving, and the held package itself.
const SIMULATED_HELD = [
  'NOTE: This is only a simulation!',
  'Reading package lists...',
  'The following packages will be REMOVED:',
  '  rpd-legacy-shim rpd-wayland-extras',
  'The following NEW packages will be installed:',
  '  libwf-config2 wf-panel-pi',
  'The following packages will be upgraded:',
  '  rpd-applications rpd-common',
  '2 upgraded, 2 newly installed, 2 to remove and 0 not upgraded.',
  'Remv rpd-wayland-extras [0.9]',
  'Remv rpd-legacy-shim',
  'Inst libwf-config2 (2.0-1 Raspbian:12/stable [arm64])',
  'Inst wf-panel-pi (0.98 Raspberry Pi Foundation:stable [arm64])',
  'Inst rpd-common [1.18] (1.31 Raspberry Pi Foundation:stable [arm64]) []',
  'Inst rpd-applications [1.18] (1.31 Raspberry Pi Foundation:stable [arm64])',
  'Conf libwf-config2 (2.0-1 Raspbian:12/stable [arm64])',
  'Conf rpd-applications (1.31 Raspberry Pi Foundation:stable [arm64])',
  '',
].join('\n');

/**
 * Stand-in apt first on PATH, answering from `fixtures`, and a state
 * directory. The fake apt-get answers `-s upgrade` and `-s install` from the
 * fixtures and records any other argv in `ran`, one line per call.
 *
 * @param {import('node:test').TestContext} t
 * @param {Partial<{ listing: string, upgrade: string, holds: string, held: string }>} [fixtures]
 */
function aptStandIns(t, fixtures = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'held-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  mkdirSync(bin);
  mkdirSync(state, { mode: 0o700 });
  const f = { listing: LISTING, upgrade: SIMULATED_UPGRADE, holds: HOLDS, held: SIMULATED_HELD, ...fixtures };
  for (const [k, v] of Object.entries(f)) writeFileSync(path.join(dir, k), v);
  const ran = path.join(dir, 'ran');
  const stub = (/** @type {string} */ name, /** @type {string} */ body) => {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  };
  stub('apt', `[ "$1 $2" = "list --upgradable" ] && exec cat '${dir}/listing'; exit 100`);
  stub('apt-mark', `[ "$1" = showhold ] && exec cat '${dir}/holds'; exit 100`);
  stub('apt-get', [
    `if [ "$1 $2" = "-s upgrade" ]; then exec cat '${dir}/upgrade'; fi`,
    `if [ "$1 $2 $3" = "-s install --only-upgrade" ]; then exec cat '${dir}/held'; fi`,
    `printf '%s\\n' "$*" >> '${ran}'`,
  ].join('\n'));
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    state,
    request: path.join(state, 'upgrade-held'),
    /** What the stand-in apt-get was asked to run for real. */
    ran: () => (existsSync(ran) ? readFileSync(ran, 'utf8').split('\n').filter(Boolean) : []),
    /** The root script, as the unit runs it, with this state directory and user. */
    root: (/** @type {Record<string, string>} */ env = {}) =>
      spawnSync('bash', [SCRIPT], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, FLEETWRIGHT_STATE_DIR: state, FLEETWRIGHT_USER: userInfo().username, ...env },
      }),
  };
}

/** The hub's read, through the same stand-ins the root script runs. */
const read = () => heldUpdates({ hasApt: () => true });

test('held back is what the listing names, less what the upgrade moves, the operator holds, and fleetwright', (t) => {
  aptStandIns(t);
  const now = read();
  assert.deepEqual(now.held, [{ name: 'rpd-applications', from: '1.18', to: '1.31' }]);
  assert.deepEqual(now.plan && { ...now.plan, id: '' }, {
    id: '',
    install: [{ name: 'libwf-config2', to: '2.0-1' }, { name: 'wf-panel-pi', to: '0.98' }],
    upgrade: [{ name: 'rpd-common', from: '1.18', to: '1.31' }, { name: 'rpd-applications', from: '1.18', to: '1.31' }],
    remove: [{ name: 'rpd-wayland-extras', from: '0.9' }, { name: 'rpd-legacy-shim', from: null }],
  });
  assert.match(String(now.plan?.id), /^[0-9a-f]{16}$/);
  // The sentence the `updates` reply says after the names: removals always
  // said, and the offer only on a box that takes upgrades from chat.
  assert.equal(
    describeHeld(now.held, now.plan, { canApply: true }),
    'rpd-applications is held back: upgrading it also installs libwf-config2, wf-panel-pi, upgrades rpd-common and ' +
      'removes rpd-wayland-extras, rpd-legacy-shim, so Apply system upgrade leaves it. Upgrade held packages does it once you confirm.',
  );
  assert.equal(
    describeHeld(now.held, { id: '0000000000000000', install: [{ name: 'a', to: '1' }], upgrade: now.plan?.upgrade ?? [], remove: [] }),
    'rpd-applications is held back: upgrading it also installs a, upgrades rpd-common and removes nothing, so Apply system upgrade leaves it.',
  );
});

test('a simulate that failed is cannot tell, never "nothing held back"', (t) => {
  const box = aptStandIns(t);
  writeFileSync(path.join(path.dirname(box.state), 'bin', 'apt-mark'), '#!/bin/sh\nexit 100\n');
  assert.deepEqual(read(), { held: null, plan: null });
  assert.equal(describeHeld(null, null, { canApply: true }), '', 'cannot tell says nothing, not "none"');
});

test('the root script accepts the id the hub computed, and runs install --only-upgrade of those names and nothing else', (t) => {
  const box = aptStandIns(t);
  const now = read();
  writeFileSync(box.request, `${now.plan?.id}\nrpd-applications\n`, { mode: 0o600 });
  const r = box.root();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(box.ran(), ['-y -o Dpkg::Options::=--force-confold -o Dpkg::Options::=--force-confdef install --only-upgrade rpd-applications']);
  assert.equal(existsSync(box.request), false, 'a request is used once');
});

test('the root script refuses another id, a symlink, somebody else’s file and a name apt is not holding back', (t) => {
  const box = aptStandIns(t);
  const id = String(read().plan?.id);
  const decoy = path.join(path.dirname(box.state), 'decoy');
  /** @type {Array<[string, () => void, Record<string, string>, RegExp]>} */
  const cases = [
    ['another id', () => writeFileSync(box.request, `${id.replace(/^./, id[0] === '0' ? '1' : '0')}\nrpd-applications\n`), {}, /has changed since it was shown/],
    ['a symlink', () => { writeFileSync(decoy, `${id}\nrpd-applications\n`); symlinkSync(decoy, box.request); }, {}, /is a symlink/],
    ['somebody else’s', () => writeFileSync(box.request, `${id}\nrpd-applications\n`), { FLEETWRIGHT_USER: 'nobody-else' }, /does not belong to nobody-else/],
    // Upgradable, but by the ordinary upgrade: not held back.
    ['a package the upgrade moves', () => writeFileSync(box.request, `${id}\ncurl\n`), {}, /curl is not a package apt is holding back here/],
    // Held by the operator, which is their decision about their machine.
    ['a package the operator holds', () => writeFileSync(box.request, `${id}\nlxplug-network\n`), {}, /lxplug-network is not a package apt is holding back here/],
    ['an option', () => writeFileSync(box.request, `${id}\n--purge\n`), {}, /not a package name/],
  ];
  for (const [what, lay, env, says] of cases) {
    rmSync(box.request, { force: true });
    lay();
    const r = box.root(env);
    assert.equal(r.status, 1, what);
    assert.match(r.stderr, says, what);
    assert.equal(r.stderr.trim().split('\n').length, 1, `${what}: one sentence, for the journal`);
    assert.deepEqual(box.ran(), [], `${what}: apt-get ran`);
    assert.equal(lstatSync(box.request, { throwIfNoEntry: false }), undefined, `${what}: the request outlived the run`);
  }
  assert.equal(readFileSync(decoy, 'utf8'), `${id}\nrpd-applications\n`, 'what a symlink pointed at was touched');
});

test('the unit is one systemd loads, and the script is one bash parses', (t) => {
  assert.equal(spawnSync('bash', ['-n', SCRIPT]).status, 0);
  const unit = readFileSync(UNIT, 'utf8');
  assert.match(unit, /^ExecStart=\/usr\/local\/sbin\/fleetwright-upgrade-held$/m);
  assert.match(unit, /^EnvironmentFile=-\/etc\/fleetwright\.env$/m);
  if (!has('systemd-analyze')) return t.skip('no systemd-analyze on this box');
  // verify resolves ExecStart, so it is pointed at a copy of the unit whose
  // program exists here; everything else is the unit as shipped.
  const dir = mkdtempSync(path.join(tmpdir(), 'held-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = path.join(dir, HELD_UPGRADE_UNIT);
  writeFileSync(copy, unit.replace('ExecStart=/usr/local/sbin/fleetwright-upgrade-held', `ExecStart=${SCRIPT}`));
  const r = spawnSync('systemd-analyze', ['verify', copy], { encoding: 'utf8' });
  assert.equal(r.status, 0, `systemd-analyze verify: ${r.stderr}${r.stdout}`);
});

/**
 * A stand-in for spawning sudo and journalctl: answers from a script, records
 * each argv, and keeps what the request said at the moment the unit started.
 * @param {Array<{ match: RegExp, status: number, stdout?: string, stderr?: string }>} script
 * @param {string} request
 */
function fakeExec(script, request) {
  /** @type {string[]} */
  const calls = [];
  /** @type {string|null} */
  let requested = null;
  const exec = (/** @type {string[]} */ argv) => {
    const line = argv.join(' ');
    calls.push(line);
    if (line.includes('systemctl start')) {
      requested = existsSync(request) ? `${(statSync(request).mode & 0o777).toString(8)} ${readFileSync(request, 'utf8')}` : null;
    }
    const hit = script.find((s) => s.match.test(line));
    return { status: hit?.status ?? 0, stdout: hit?.stdout ?? '', stderr: hit?.stderr ?? '' };
  };
  return { exec, calls, requested: () => requested };
}

test('/upgrade --held: the same id starts the unit with the request written, a changed one is refused with the plan as it is now', (t) => {
  const box = aptStandIns(t);
  const now = read();
  const cfg = /** @type {any} */ ({ systemUpgrade: true, runUser: 'agent', stateDir: box.state });
  const id = String(now.plan?.id);

  const ran = fakeExec([], box.request);
  const r = runHeldUpgrade(cfg, id, { exec: ran.exec, held: read, rebootRequired: () => false });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(ran.calls, [`sudo -n /usr/bin/systemctl start ${HELD_UPGRADE_UNIT}`]);
  assert.equal(ran.requested(), `600 ${id}\nrpd-applications\n`, 'the request root reads, as root reads it');
  assert.equal(
    r.text,
    'Upgraded 2 packages: rpd-common 1.18 → 1.31, rpd-applications 1.18 → 1.31. Installed libwf-config2 2.0-1, wf-panel-pi 0.98. ' +
      'Removed rpd-wayland-extras, rpd-legacy-shim.',
  );

  const stale = fakeExec([], box.request);
  const refused = runHeldUpgrade(cfg, '0123456789abcdef', { exec: stale.exec, held: read });
  assert.equal(refused.ok, false);
  assert.deepEqual(stale.calls, [], 'a plan nobody was shown was started');
  assert.deepEqual(refused.heldPlan, now.plan, 'the plan as it is now, for the phone to ask again with');
  assert.equal(
    refused.text,
    'What upgrading the held-back packages would do has changed since it was shown, so nothing was upgraded. Now: ' +
      'Upgrades rpd-common 1.18 → 1.31, rpd-applications 1.18 → 1.31. Installs libwf-config2 2.0-1, wf-panel-pi 0.98. ' +
      'Removes rpd-wayland-extras, rpd-legacy-shim.',
  );
  assert.equal(existsSync(box.request), false);
});

test('/upgrade --held on a rule from before the unit names the repair, and a failed unit says what root said', (t) => {
  const box = aptStandIns(t);
  const id = String(read().plan?.id);
  const cfg = /** @type {any} */ ({ systemUpgrade: true, runUser: 'agent', stateDir: box.state, releaseSource: 'apt' });
  const sudo = fakeExec([{ match: /systemctl start/, status: 1, stderr: `Sorry, user agent is not allowed to execute '/usr/bin/systemctl start ${HELD_UPGRADE_UNIT}' as root on rpi-7550.` }], box.request);
  const old = runHeldUpgrade(cfg, id, { exec: sudo.exec, held: read });
  assert.equal(old.ok, false);
  assert.match(old.text, /sudoers rule predates the unit that upgrades held-back packages/);
  assert.match(old.text, /\nOn the box: sudo apt-get install --reinstall fleetwright$/, 'the box’s own repair, which lays the unit and the rule');
  assert.equal(sudo.calls.length, 1, 'there is no older line to fall back to');
  assert.equal(existsSync(box.request), false, 'a request sudo never handed to root is the hub’s to remove');

  const failed = fakeExec([
    { match: /systemctl start/, status: 1, stderr: `Job for ${HELD_UPGRADE_UNIT} failed because the control process exited with error code.` },
    { match: /^journalctl/, status: 0, stdout: 'fleetwright-upgrade-held: what upgrading them would do has changed since it was shown, so nothing was upgraded. Check again to see it as it is now.' },
  ], box.request);
  const r = runHeldUpgrade(cfg, id, { exec: failed.exec, held: read });
  assert.equal(r.ok, false);
  assert.match(r.text, /has changed since it was shown/, 'root’s own refusal, read back from the journal');
  assert.match(String(failed.calls[1]), new RegExp(`^journalctl -u ${HELD_UPGRADE_UNIT} --since -\\d+s`));
});

test('/upgrade --held is off without the grant, alone, and only with a plan id', async () => {
  const off = /** @type {any} */ ({ systemUpgrade: false, runUser: 'agent' });
  const r = await dispatch(/** @type {any} */ ({ cfg: off }), '/upgrade --held 3f9c2a7d10b4e865');
  assert.equal(r.ok, false);
  // The same instructions the other apply gives, naming the new unit too.
  assert.equal(r.text, runUpgrade(off).text);
  assert.match(r.text, new RegExp(`systemctl start ${HELD_UPGRADE_UNIT}`));
  assert.match(r.text, /install\/fleetwright-upgrade-held /);

  const on = /** @type {any} */ ({ systemUpgrade: true, runUser: 'agent' });
  const both = await dispatch(/** @type {any} */ ({ cfg: on }), '/upgrade --apply --held 3f9c2a7d10b4e865');
  assert.equal(both.ok, false);
  assert.match(both.text, /two different upgrades/);
  for (const line of ['/upgrade --held', '/upgrade --held rpd-applications']) {
    const bad = await dispatch(/** @type {any} */ ({ cfg: on }), line);
    assert.equal(bad.ok, false, line);
    assert.match(bad.text, /needs the plan id/, line);
  }
});

test('the sidecar builds /upgrade --held <id>, and carries the plan beside a refusal back to the coordinator', async (t) => {
  const line = toCommandLine({ verb: 'upgrade', params: { held: '3f9c2a7d10b4e865' } });
  assert.equal(line, '/upgrade --held 3f9c2a7d10b4e865');
  const parsed = parse(line);
  assert.ok(parsed.flags.has('held'));
  assert.deepEqual(parsed.args, ['3f9c2a7d10b4e865']);

  // What the phones read to ask again: `heldPlan` at the top of the reply.
  const plan = { id: 'aaaaaaaaaaaaaaaa', install: [], upgrade: [{ name: 'rpd-applications', from: '1.18', to: '1.32' }], remove: [] };
  const stub = await startStubHub({
    onCommand: (/** @type {string} */ l) => (l.startsWith('/upgrade --held') ? { ok: false, text: 'changed', heldPlan: plan } : { ok: true, text: 'ok' }),
  });
  t.after(() => stub.close());
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example', onMessage() {}, send() {}, start: async () => true, stop: async () => true }),
    hostId: 'rpi-7550',
    healthIntervalMs: 0,
    watch: false,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const r = await sidecar.handle({
    v: PROTOCOL_VERSION, kind: 'intent', id: 'idem-held-0001', verb: 'upgrade', params: { held: '3f9c2a7d10b4e865' }, actor: 'ops@example.com', issuedAt: Date.now(),
  });
  assert.equal(r.ok, false);
  assert.equal(r.text, 'changed');
  assert.deepEqual(r.heldPlan, plan);
  assert.deepEqual(stub.commands, ['/upgrade --held 3f9c2a7d10b4e865']);
});
