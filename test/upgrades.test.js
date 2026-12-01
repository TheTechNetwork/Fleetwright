// What is out of date on this box.
//
// The check path is what matters here: it runs on every health report, so it
// has to be cheap, and it must never throw a working host out of the fleet
// because git could not reach a remote.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  describeSystemUpdates,
  refreshPackageLists,
  runUpgrade,
  parseUpgradePlan,
  describeApplied,
  plannedUpgrades,
} from '../src/core/upgrades.js';

test('a box with nothing waiting says nothing at all', () => {
  // Null, not "0 updates available". This goes into a health report that
  // something else decides whether to surface, and a quiet box should be quiet
  // rather than reassuring.
  assert.equal(describeSystemUpdates({ supported: true, count: 0, security: 0, rebootRequired: false, packages: [] }), null);
  assert.equal(describeSystemUpdates({ supported: false, count: 0, security: 0, rebootRequired: false, packages: [] }), null);
});

test('a summary leads with the count and calls out security and reboots', () => {
  assert.equal(
    describeSystemUpdates({ supported: true, count: 12, security: 3, rebootRequired: true, packages: [] }),
    '12 packages can be upgraded · 3 security · reboot pending',
  );
  assert.equal(
    describeSystemUpdates({ supported: true, count: 1, security: 0, rebootRequired: false, packages: [] }),
    '1 package can be upgraded',
  );
  // A reboot with nothing to install is still worth saying: it means an
  // upgrade already happened and the box is running the old kernel.
  assert.equal(
    describeSystemUpdates({ supported: true, count: 0, security: 0, rebootRequired: true, packages: [] }),
    'reboot pending',
  );
});

test('the upgrade plan is read straight off apt-get -s, with version transitions', () => {
  // Real `apt-get -s upgrade` shape: an [old] for a package already installed,
  // none for a fresh dependency the upgrade pulls in, and noise lines around
  // the Inst lines that must be ignored.
  const stdout = [
    'Reading package lists...',
    'Building dependency tree...',
    'The following packages will be upgraded:',
    '  curl libssl3',
    'Inst curl [8.5.0-1] (8.6.0-2 Debian:13/stable [amd64])',
    'Inst libssl3 (3.2.0-1 Debian:13/stable [amd64])',
    'Conf curl (8.6.0-2 Debian:13/stable [amd64])',
  ].join('\n');
  const plan = parseUpgradePlan(stdout);
  assert.deepEqual(plan, [
    { name: 'curl', from: '8.5.0-1', to: '8.6.0-2' },
    { name: 'libssl3', from: null, to: '3.2.0-1' },
  ]);
  // Empty and garbage are the plan being absent, not a crash.
  assert.deepEqual(parseUpgradePlan(''), []);
  assert.deepEqual(parseUpgradePlan('nothing here\nInst\nInstant coffee'), []);
});

test('the apply reply names what moved, and falls back to the count when it cannot', () => {
  // The thing the box used to withhold: "Upgraded 2 packages" said nothing
  // about WHICH, and applying an update without saying what it changed is the
  // C-5 rule broken on the box's own updater.
  const plan = [
    { name: 'curl', from: '8.5.0-1', to: '8.6.0-2' },
    { name: 'libssl3', from: null, to: '3.2.0-1' },
  ];
  assert.equal(describeApplied(2, plan), 'Upgraded 2 packages: curl 8.5.0-1 → 8.6.0-2, libssl3 3.2.0-1.');
  assert.equal(describeApplied(1, [{ name: 'bash', from: '5.2', to: '5.3' }]), 'Upgraded 1 package: bash 5.2 → 5.3.');
  // No plan (a simulate we could not read) leads with the count rather than
  // inventing names — cannot-tell, not a false empty.
  assert.equal(describeApplied(3, []), 'Upgraded 3 packages.');
});

test('the plan is cannot-tell without apt, and the parsed plan with it', () => {
  // No apt-get: cannot-tell, never an empty plan dressed up as "nothing".
  assert.deepEqual(plannedUpgrades({ hasAptGet: () => false }), { supported: false, packages: [] });
  // A simulate that failed is also cannot-tell — the registry or lists were the
  // problem, not "nothing to do".
  assert.deepEqual(
    plannedUpgrades({ hasAptGet: () => true, exec: () => ({ status: 1, stdout: '' }) }),
    { supported: false, packages: [] },
  );
  // A simulate that ran is the plan itself.
  const got = plannedUpgrades({
    hasAptGet: () => true,
    exec: () => ({ status: 0, stdout: 'Inst curl [8.5.0-1] (8.6.0-2 Debian:13/stable [amd64])' }),
  });
  assert.deepEqual(got, { supported: true, packages: [{ name: 'curl', from: '8.5.0-1', to: '8.6.0-2' }] });
});

test('a long plan is capped so a chat line stays a chat line', () => {
  const plan = Array.from({ length: 15 }, (_, i) => ({ name: `pkg${i}`, from: '1', to: '2' }));
  const text = describeApplied(15, plan);
  assert.match(text, /^Upgraded 15 packages: /);
  assert.match(text, /…and 3 more\.$/, '12 shown, 3 folded away');
  assert.ok(!text.includes('pkg12'), 'the thirteenth is past the cap');
});

test('with upgrades off, the refusal is the instructions', () => {
  // A "not permitted" that does not say how to permit it is a dead end, and
  // this one is a scoped sudoers line most people would accept if they could
  // see it.
  const r = runUpgrade(/** @type {any} */ ({ systemUpgrade: false, runUser: 'agent' }));
  assert.equal(r.ok, false);
  assert.match(r.text, /agent ALL=\(root\) NOPASSWD: \/usr\/bin\/systemctl start fleetwright-upgrade\.service, \/usr\/bin\/systemctl start fleetwright-apt-update\.service, \/usr\/bin\/systemctl start --no-block fleetwright-package-upgrade\.service, \/usr\/bin\/systemctl start fleetwright-upgrade-held\.service, \/usr\/bin\/systemctl start fleetwright-apt-channel@stable\.service, \/usr\/bin\/systemctl start fleetwright-apt-channel@rolling\.service/);
  assert.match(r.text, /FLEETWRIGHT_SYSTEM_UPGRADE=1/);
  assert.match(r.text, /cannot install, remove or run anything else/);
  assert.match(r.text, /apt-get update/, 'the refresh is in the grant, because this box never does it itself');
  assert.match(r.text, /install -m 0644 install\/fleetwright-upgrade\.service/, 'a grant to start a unit that is not installed permits nothing');
});

test('stale package lists are reported, because "no updates" would be a lie', () => {
  // The box this was written for does not refresh its lists on its own: a
  // minimal Debian only does that once unattended-upgrades has written the
  // periodic config. So `apt list --upgradable` answers against whatever was
  // current on install day and reports nothing while the machine falls months
  // behind — which is worse than reporting nothing at all.
  const quiet = { supported: true, count: 0, security: 0, rebootRequired: false, packages: [] };
  assert.equal(describeSystemUpdates({ ...quiet, listsAgeHours: 3 }), null, 'fresh and empty stays quiet');
  assert.equal(describeSystemUpdates({ ...quiet, listsAgeHours: 24 * 30 }), 'package lists 30d old');
  assert.equal(
    describeSystemUpdates({ ...quiet, count: 4, security: 1, listsAgeHours: 24 * 9 }),
    '4 packages can be upgraded · 1 security · package lists 9d old',
  );
});

test('refreshing is refused rather than attempted when it is not permitted', () => {
  // sudo -n would fail in a second anyway, but a refusal that says why beats a
  // log line about a password prompt nobody can answer.
  const r = refreshPackageLists(/** @type {any} */ ({ systemUpgrade: false }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not permitted');
});

test('the advice matches the failure, or says nothing clever', async () => {
  // REPORTED FROM A BOX WHOSE ROOT IS READ-ONLY:
  //
  //   unable to create '/etc/debian_version.dpkg-new': Read-only file system
  //
  // and the answer offered was "On the box: sudo apt-get -y upgrade" plus a
  // note about systemctl status. Running that command there fails identically,
  // and no service failed to start — so somebody is sent to a machine to type
  // two things that cannot help.
  //
  // A CONFIDENT REMEDY FOR A DIAGNOSIS NOBODY MADE costs more than no remedy:
  // it spends a trip to the box, and it teaches people the advice is
  // decoration.
  const { adviseOnFailure } = await import('../src/core/upgrades.js');

  //
  // AND I GOT THIS WRONG ONCE ALREADY, which is why the assertion is what it
  // is. The first version blamed the image and said nothing typed on the box
  // would help — told to somebody whose filesystem was perfectly writable.
  //
  // It is fleetwright.service's own `ProtectSystem=full`, which makes /etc
  // read-only for the service AND every child of it. `sudo` does not escape a
  // mount namespace, so the sanctioned apt-get inherited it. The box was fine;
  // we were the read-only part.
  // AND THEN IT WAS WRONG A SECOND TIME, which is why it now MEASURES.
  //
  // That fix and this advice shipped in the SAME release, so every box the
  // message could reach already had ReadWritePaths=/etc — and one of them
  // re-ran the installer, as instructed, and failed identically. Twice this
  // function produced a confident remedy for a diagnosis nobody made.
  //
  // The process running dpkg is the process whose namespace dpkg inherits, so
  // it reads its own mounts instead of reasoning about a unit file. A unit file
  // says what was ASKED FOR; mountinfo says what the kernel DID.
  //
  // THE FIXTURES ARE THE POINT OF THIS ASSERTION. Measuring the machine running
  // the suite would make this test agree with whatever that box has mounted,
  // and the two answers below are the two it has to tell apart.
  const said = "unable to create '/etc/debian_version.dpkg-new': Read-only file system";
  const fixture = (lines) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'advice-'));
    const file = path.join(dir, 'mountinfo');
    writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  };
  const RW = '25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw';

  // A SYSTEMD FIXTURE TOO, for the same reason as the mountinfo one: the
  // read-only branch now ASKS systemd which of the three reasons it is, so
  // asserting against the machine running the suite would make this test agree
  // with whatever units that box happens to have. test/unit-protection.test.js
  // covers the three answers; this one only needs the shape.
  const systemd = (lines) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'systemctl-'));
    const bin = path.join(dir, 'systemctl');
    writeFileSync(bin, `#!/bin/sh\n${lines.map((l) => `echo ${JSON.stringify(l)}`).join('\n')}\n`, { mode: 0o755 });
    return { systemctlBin: bin };
  };
  const OLD_UNIT = systemd([
    'ProtectSystem=full', 'ReadWritePaths=', 'DropInPaths=',
    'FragmentPath=/etc/systemd/system/fleetwright.service', 'NeedDaemonReload=no',
  ]);
  const CURRENT = systemd([
    'ProtectSystem=no', 'ReadWritePaths=', 'DropInPaths=',
    'FragmentPath=/etc/systemd/system/fleetwright.service', 'NeedDaemonReload=no',
  ]);

  // OURS: a read-only layer stacked over a perfectly good disk.
  const ours = adviseOnFailure(said, fixture([RW, '36 25 8:1 /etc /etc ro,relatime - ext4 /dev/sda1 ro']), OLD_UNIT);
  assert.match(ours, /READ-ONLY/, 'it does not say what it measured');
  assert.match(ours, /sudo does not/i);
  assert.match(ours, /no setting of it that lets an upgrade work/, 'it does not say how to fix it');
  assert.doesNotMatch(ours, /update the image/i, 'it blames the image again');

  // NOT OURS: /etc is writable in this namespace, so ProtectSystem did not do
  // it and the installer will not fix it. This is the answer the shipped
  // version could not express, and the one a person is standing in when they
  // say "it still fails".
  const notOurs = adviseOnFailure(said, fixture([RW]), CURRENT);
  assert.match(notOurs, /READ-WRITE/);
  assert.match(notOurs, /re-running the installer will not change anything/);
  assert.match(notOurs, /findmnt/, 'it does not say where to look instead');

  // CANNOT TELL is its own answer, and rounding it to either of the two above
  // is how both earlier versions went wrong.
  const unmeasurable = adviseOnFailure(said, '/definitely/not/here', OLD_UNIT);
  assert.match(unmeasurable, /could not read its own mounts/);
  assert.match(unmeasurable, /findmnt/);
  assert.match(unmeasurable, /ReadWritePaths/);

  // Each of the rest has a different fix, which is the whole reason to tell
  // them apart.
  assert.match(adviseOnFailure('E: dpkg was interrupted, you must manually run'), /dpkg --configure -a/);
  assert.match(adviseOnFailure('E: Could not get lock /var/lib/dpkg/lock-frontend'), /try again in a few minutes/);
  assert.match(adviseOnFailure('No space left on device'), /apt-get clean/);
  assert.match(adviseOnFailure('Temporary failure resolving deb.debian.org'), /network or DNS/);
  assert.match(adviseOnFailure('a password is required'), /sudoers/);

  // AND THE GENERIC SENTENCE SURVIVES, for the case where it is honest: nothing
  // recognised the failure, so name the command and stop guessing.
  const unknown = adviseOnFailure('E: something nobody has seen before');
  assert.match(unknown, /sudo apt-get -y upgrade/);
  assert.match(unknown, /systemctl status/);
});

test('the unit lets dpkg write the one directory it must', () => {
  // `ProtectSystem=full` makes /usr, /boot AND /etc read-only for the service
  // and every child of it. A mount namespace is not something `sudo` escapes,
  // so `/upgrade` could not have worked on any box with the old unit, for any
  // package carrying a conffile — which is most of them.
  //
  // The unit's own comment said "Nothing here writes to /etc". True of
  // fleetwright's code, false of the thing fleetwright exists to launch.
  //
  // AND THE FIRST FIX FOR IT DID NOT WORK, which is why the assertion changed.
  // `full` plus `ReadWritePaths=/etc` was measured on the box that reported it,
  // after installing: systemd loaded the unit, reported ReadWritePaths=/etc and
  // no drop-ins, and left /etc read-only in the namespace regardless.
  //
  // Asking for `full` AND carving /etc back out is a contradiction — protect
  // /etc, do not protect /etc — and which way a given systemd resolves it is a
  // detail of that version. `true` has no contradiction to resolve.
  //
  // AND `true` DID NOT WORK EITHER, which is the third round. It still protects
  // /usr, and the very next dpkg run failed on /usr/bin/locale-check. There is
  // no setting of ProtectSystem that lets an upgrade work: the sudoers grant is
  // `apt-get -y upgrade`, and rewriting /usr, /etc and /boot is what that
  // command IS.
  const unit = readFileSync(new URL('../install/fleetwright.service', import.meta.url), 'utf8');
  assert.match(unit, /^ProtectSystem=no$/m, 'a setting that forbids part of what apt does is back');
  assert.doesNotMatch(unit, /^ProtectSystem=(full|true|strict|yes)$/m);
  // AND THE WAY BACK IS WRITTEN DOWN. Giving up the hardening without naming
  // how to regain it is how it stays given up.
  assert.match(unit, /oneshot unit with no sandboxing/, 'the route back to hardening is not recorded');
  // NOTHING TO CARVE OUT ANY MORE. A ReadWritePaths=/etc beside `true` would be
  // a line that does nothing, left behind to look like it is helping.
  assert.doesNotMatch(unit, /^ReadWritePaths=\/etc$/m, 'a redundant line dressed up as a fix');

  // WHAT IS STILL PROTECTED, said out loud, because "we turned the hardening
  // down" needs to name what survived: /usr and /boot stay read-only, and /etc
  // goes back to ordinary file permissions — which already stop an
  // unprivileged service, and were doing the real work all along.
  assert.match(unit, /UNPRIVILEGED USER/);
  assert.match(unit, /UNPRIVILEGED USER/);
  assert.doesNotMatch(unit, /Nothing here writes to \/etc —/, 'the comment that was false is back');
});
