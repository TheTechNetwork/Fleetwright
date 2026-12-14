// An update that did not finish says so, and keeps saying so.
//
// THREE SILENT HALF-UPDATES, one record. The session image pull returned
// `ok: true` with the reason in prose, and boxes stayed on an old image while
// /update said they were current (update.js records the incident). The
// credential tidy did the same. The root repair on a packaged box runs AFTER
// the reply has left — the reply promises it — so when sudo refused it the only
// evidence was a journal line and the services restarted anyway.
//
// Now each step that did not do its work is INCOMPLETE as data: the reply leads
// with it, src/core/update-outcome.js keeps it, /updates reads it back on every
// Check and every health poll, and the sidecar's frame carries it so a
// machine's row can stop saying "up to date" over a step that did not happen.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, readFileSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordUpdateOutcome, readUpdateOutcome, unfinished, describeUnfinished, outcomePath } from '../src/core/update-outcome.js';
import { runUpdate } from '../src/core/update.js';
import { healAfterRelease, MIGRATE_BIN } from '../src/core/migrate.js';
import { dispatch } from '../src/adapters/commands.js';

const ROOT = new URL('..', import.meta.url).pathname;

test('the record merges step by step, and a fresh update starts it over', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'outcome-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(readUpdateOutcome(dir), null, 'no record is cannot tell, not finished');
  assert.equal(describeUnfinished(null), null);

  recordUpdateOutcome(dir, { image: null, credentials: null }, { fresh: true, at: 1_700_000_000_000 });
  recordUpdateOutcome(dir, { image: { ok: false, text: 'not refreshed: no route to host' } });
  recordUpdateOutcome(dir, { credentials: { ok: true, text: 'finished' } });
  const o = readUpdateOutcome(dir);
  assert.equal(o?.at, 1_700_000_000_000, 'the record keeps the moment the update began');
  assert.deepEqual(unfinished(o), [{ step: 'image', text: 'not refreshed: no route to host' }]);
  assert.equal(
    describeUnfinished(o),
    'The last update (2023-11-14 22:13 UTC) did not finish everything: the session image — not refreshed: no route to host.',
  );

  // The deferred repair lands later, from another call, and is merged in.
  recordUpdateOutcome(dir, { repair: { ok: false, text: 'sudo exited 1' } });
  assert.deepEqual(unfinished(readUpdateOutcome(dir)).map((u) => u.step), ['image', 'repair']);

  // The next update starts a fresh record: nothing from before outlives it.
  recordUpdateOutcome(dir, { image: { ok: true, text: 'finished' } }, { fresh: true });
  assert.deepEqual(unfinished(readUpdateOutcome(dir)), []);
  assert.equal(describeUnfinished(readUpdateOutcome(dir)), null);

  // An unreadable record is cannot tell; a missing state dir writes nothing.
  writeFileSync(outcomePath(dir), 'not json');
  assert.equal(readUpdateOutcome(dir), null);
  assert.equal(recordUpdateOutcome(null, { image: null }), null);
  assert.equal(readUpdateOutcome(undefined), null);
});

/** A checkout with a podman whose pull always fails. */
function checkoutWithBrokenRegistry(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'outcome-update-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const origin = path.join(root, 'origin');
  mkdirSync(origin);
  git(origin, ['init', '-q', '-b', 'main']);
  git(origin, ['config', 'user.email', 'test@example.com']);
  git(origin, ['config', 'user.name', 'Test']);
  writeFileSync(path.join(origin, 'README.md'), 'one\n');
  git(origin, ['add', '-A']);
  git(origin, ['commit', '-qm', 'first commit']);
  const clone = path.join(root, 'deploy');
  git(root, ['clone', '-q', origin, clone]);
  const bin = path.join(root, 'podman');
  writeFileSync(bin, ['#!/bin/sh', 'case "$1" in', '  image) echo "sha256:aaa" ;;', '  pull) echo "no route to host" >&2; exit 125 ;;', '  *) exit 0 ;;', 'esac'].join('\n'));
  chmodSync(bin, 0o755);
  const stateDir = path.join(root, 'state');
  return { cfg: /** @type {any} */ ({ installDir: clone, stateDir, sandbox: true, sandboxImage: 'ghcr.io/example/session:latest', podmanBin: bin }), stateDir };
}

test('an update whose image pull failed leads with it, and records it', async (t) => {
  const { cfg, stateDir } = checkoutWithBrokenRegistry(t);
  const r = await runUpdate(cfg);
  assert.equal(r.ok, true, 'the code is current; a registry outage does not fail the update');
  assert.deepEqual(r.incomplete?.map((i) => i.step), ['image']);
  // FIRST, not in paragraph three under "Already up to date".
  assert.match(r.message.split('\n')[0], /^Not everything finished: the session image not refreshed: no route to host/);
  const recorded = readUpdateOutcome(stateDir);
  assert.equal(recorded?.steps.image?.ok, false);
  assert.equal(recorded?.steps.credentials?.ok, true, 'a step that finished is recorded as finished');
});

test('the heal records the repair the reply already promised', () => {
  /** @type {any[]} */
  const recorded = [];
  const record = (/** @type {any} */ dir, /** @type {any} */ steps) => { recorded.push({ dir, steps }); return null; };
  const quiet = { info() {}, warn() {} };
  const common = { exists: () => true, after: (/** @type {() => void} */ fn) => fn(), restart() {}, mark: () => true, logger: quiet, stateDir: '/var/lib/fw', record };

  healAfterRelease({ ...common, run: () => ({ status: 0, stdout: 'running the installer from the verified release, with --repair', stderr: '' }) });
  assert.equal(recorded.at(-1).steps.repair.ok, true);

  healAfterRelease({ ...common, run: () => ({ status: 0, stdout: 'already on the packaged layout, running main-103 — nothing to do', stderr: '' }) });
  assert.equal(recorded.at(-1).steps.repair.ok, false);
  assert.match(recorded.at(-1).steps.repair.text, /older than the release/);
  assert.match(recorded.at(-1).steps.repair.text, /Refresh it once: /, 'names the command that finishes it');

  healAfterRelease({ ...common, run: () => ({ status: 1, stdout: '', stderr: 'sudo: a password is required' }) });
  assert.equal(recorded.at(-1).steps.repair.ok, false);
  assert.ok(recorded.at(-1).steps.repair.text.includes(`sudo ${MIGRATE_BIN}`), 'the one command that finishes it, on the phone');
  assert.ok(recorded.every((r) => r.dir === '/var/lib/fw'));
});

/** What install.sh prints when it refuses a node the service user can replace: its own die, run. */
function installerNodeRefusal() {
  const sh = readFileSync(path.join(ROOT, 'install/install.sh'), 'utf8');
  const die = sh.match(/^die\(\) .*$/m)?.[0];
  const start = sh.indexOf('die "every node $NODE_FLOOR+');
  const end = sh.indexOf('heals."', start) + 'heals."'.length;
  assert.ok(die && start > 0 && end > start, 'install.sh no longer refuses a node the service user can replace in these words');
  const vars = 'NODE_FLOOR=24 RUN_USER=fleetwright NODE_BIN=/home/fleetwright/.nvm/versions/node/v24.21.0/bin/node';
  return spawnSync('bash', ['-c', `${die}\n${vars}\n${sh.slice(start, end)}`], { encoding: 'utf8' });
}

test('the heal says why it stopped, and names the command for what it would do', () => {
  // THE BOX THIS IS FOR, a Debian 13 LXC: the phone said "sudo exited 1 running
  // the helper … Finish it on the box: sudo fleetwright-migrate", and running
  // that printed the installer's own reason and stopped at the same place. The
  // reason was on the box the whole time, in what the heal had just read.
  const refusal = installerNodeRefusal();
  assert.equal(refusal.status, 1);
  /** @type {any[]} */
  const recorded = [];
  const record = (/** @type {any} */ _dir, /** @type {any} */ steps) => { recorded.push(steps.repair); return null; };
  const heal = (/** @type {any} */ r) => {
    healAfterRelease({ exists: () => true, after: (fn) => fn(), restart() {}, mark: () => true, logger: { info() {}, warn() {} }, record, run: () => r });
    return recorded.at(-1);
  };

  const node = heal({ status: 1, stdout: 'running the installer from the verified release, with --repair\n', stderr: refusal.stderr });
  assert.equal(node.reason, 'system-node');
  assert.ok(
    node.text.includes('every node 24+ on this box is one fleetwright can replace (/home/fleetwright/.nvm/versions/node/v24.21.0/bin/node), and this installer runs node as root, so this heal stops here. Install a system node 24 or newer'),
    `the installer's own words, on one line: ${node.text}`,
  );
  assert.doesNotMatch(node.text, /sudo exited/, 'an exit code is not a reason');
  // The command is named for what it does: it finishes the repair once there
  // is a system node, and stops at the same place before.
  assert.match(node.text, new RegExp(`Once a system node is installed, sudo ${MIGRATE_BIN} finishes it .*until then it stops at the same place$`));
  assert.equal(
    describeUnfinished({ at: Date.UTC(2026, 11, 11, 20, 59), steps: { repair: node } })?.startsWith(
      'The last update (2026-12-11 20:59 UTC) did not finish everything: the root repair \u2014 the units, hook and sudoers rules were not refreshed, because the installer stopped: every node 24+',
    ),
    true,
  );

  // Any other FAIL, in the words it was given: the helper's own die.
  const stated = heal({ status: 1, stdout: '', stderr: 'FAIL could not fetch the release manifest\n' });
  assert.equal(stated.reason, 'stated');
  assert.match(stated.text, new RegExp(`said: could not fetch the release manifest\\. Once that is fixed, sudo ${MIGRATE_BIN} finishes it$`));

  // Sudo refusing the service: a person at the box can give it a password.
  const sudo = heal({ status: 1, stdout: '', stderr: 'sudo: a password is required\n' });
  assert.equal(sudo.reason, 'sudo');
  assert.match(sudo.text, new RegExp(`\\(sudo: a password is required\\)\\. Finish it on the box, where sudo can ask for a password: sudo ${MIGRATE_BIN}$`));

  // Nothing that says why: said to be unknown, never guessed (C-5).
  const unknown = heal({ status: 1, stdout: 'fetching https://example/manifest.json\n', stderr: '' });
  assert.equal(unknown.reason, 'unknown');
  assert.match(unknown.text, new RegExp(`^sudo exited 1 running the helper, and nothing it printed says why, .* Run it on the box to see the reason: sudo ${MIGRATE_BIN}$`));
  // The twenty minutes ran out: no exit code to quote, and still no reason.
  const stopped = heal({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' });
  assert.equal(stopped.reason, 'unknown');
  assert.match(stopped.text, /^the helper was stopped before it finished \(SIGTERM\), and nothing it printed says why/);
});

/** A box laid out the way a release install leaves one. */
function packagedBox() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'outcome-updates-'));
  const dir = path.join(base, 'releases', 'v0.2.2');
  mkdirSync(path.join(dir, 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: 'v0.2.2' }));
  writeFileSync(path.join(dir, 'lib', 'fleetwright.mjs'), '');
  symlinkSync(dir, path.join(base, 'current'));
  return { base, installDir: path.join(base, 'current') };
}

test('/updates says what the last update left undone, first and as data', async (t) => {
  const box = packagedBox();
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  const cfg = { installDir: box.installDir, stateDir: box.base, hostname: 'h', releaseManifest: '' };

  const before = await dispatch(/** @type {any} */ ({ cfg }), '/updates');
  assert.equal(before.waiting.incomplete, null, 'no record is nothing to say');
  assert.match(before.text, /^Fleetwright: /);

  recordUpdateOutcome(box.base, { image: { ok: false, text: 'not refreshed: no route to host' }, repair: { ok: false, text: 'sudo exited 1 running the helper' } }, { fresh: true });
  const r = await dispatch(/** @type {any} */ ({ cfg }), '/updates');
  assert.match(r.text.split('\n')[0], /^The last update .* did not finish everything: the session image — not refreshed: no route to host; the root repair — sudo exited 1 running the helper\.$/);
  assert.equal(r.waiting.incomplete, r.text.split('\n')[0]);

  recordUpdateOutcome(box.base, { image: { ok: true, text: 'finished' }, repair: { ok: true, text: 'ran' } }, { fresh: true });
  const after = await dispatch(/** @type {any} */ ({ cfg }), '/updates');
  assert.equal(after.waiting.incomplete, null);
  assert.doesNotMatch(after.text, /did not finish/);
});

test('the sidecar carries the sentence into its frame, and both phones draw it', () => {
  const bin = readFileSync(path.join(ROOT, 'bin/fleetwright-sidecar'), 'utf8');
  assert.match(bin, /incomplete: typeof waiting\.incomplete === 'string' && waiting\.incomplete \? waiting\.incomplete : null/);
  const ios = readFileSync(path.join(ROOT, 'apps/ios/Fleetwright/Fleet.swift'), 'utf8');
  const kt = readFileSync(path.join(ROOT, 'apps/android/app/src/main/java/network/thetech/fleetwright/Fleet.kt'), 'utf8');
  assert.match(ios, /let incomplete: String\?/, 'iOS decodes updates.incomplete');
  assert.match(kt, /updateIncomplete = updates\?\.optString\("incomplete"\)/, 'Android decodes updates.incomplete');
  // DRAWN WHERE "UP TO DATE" IS: the row's one-line software summary says
  // "last update incomplete" rather than "up to date", and the machine's page
  // shows the sentence in the attention colour.
  const iosRow = readFileSync(path.join(ROOT, 'apps/ios/Fleetwright/FleetView.swift'), 'utf8');
  const ktRow = readFileSync(path.join(ROOT, 'apps/android/app/src/main/java/network/thetech/fleetwright/Screens.kt'), 'utf8');
  assert.match(iosRow, /last update incomplete/);
  assert.match(ktRow, /last update incomplete/);
  const iosPage = readFileSync(path.join(ROOT, 'apps/ios/Fleetwright/HostView.swift'), 'utf8');
  const ktPage = readFileSync(path.join(ROOT, 'apps/android/app/src/main/java/network/thetech/fleetwright/MachinesScreen.kt'), 'utf8');
  assert.match(iosPage, /updates\?\.incomplete/);
  assert.match(ktPage, /updateIncomplete/);
  // AND IT CAN BE COPIED, on both phones. The reason names a path (the node
  // the installer refused) and the command is typed on the box; a sentence
  // that could only be read had to be retyped, character by character.
  assert.match(iosPage, /Text\(incomplete\)[^}]*\.textSelection\(\.enabled\)/, 'iOS lets the sentence be selected');
  assert.match(ktPage, /updateIncomplete\?\.let \{ SelectionContainer \{ Hint\(it/, 'Android lets the sentence be selected');
});
