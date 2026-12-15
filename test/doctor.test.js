// `doctor` as a repair tool, and the one thing it must never do.
//
// It used to answer one question — can this box run a SESSION — while every
// afternoon lost on this project went to a different one: can this box run
// ITSELF. A dangling `current`, a release tree the service user cannot write, a
// unit systemd has given up on: all invisible from here, all diagnosed on the
// box by somebody with a shell, which is the thing the product exists to avoid
// needing.
//
// OFFER, NEVER FORCE. Updating is the one remedy that changes what the box
// RUNS, and it is the one that is genuinely a decision — a machine mid-session
// has a reason to wait. So it is printed with its command and never applied,
// including under --repair, and that is asserted rather than intended.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, chmodSync, existsSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const ROOT = new URL('..', import.meta.url).pathname;

/** A box with a release laid out, and a manifest offering a newer one. */
async function box({ available = null, unit = null } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), 'doctor-'));
  const base = path.join(work, 'opt', 'fleetwright');
  const rel = path.join(base, 'releases', 'v1.0.0');
  mkdirSync(path.join(rel, 'lib'), { recursive: true });
  mkdirSync(path.join(rel, 'install'), { recursive: true });
  writeFileSync(path.join(rel, 'package.json'), JSON.stringify({ version: 'v1.0.0' }));
  writeFileSync(path.join(rel, 'lib', 'fleetwright.mjs'), '');
  symlinkSync(rel, path.join(base, 'current'));

  // SERVED OVER HTTP, not file://. Node's fetch does not open file: URLs, so a
  // manifest on disk answers "could not check for a release" — which is a
  // perfectly good answer and not the one under test. The migration tests get
  // away with file:// because the helper there is shell and uses curl.
  let manifest = '';
  let server = null;
  if (available) {
    const body = JSON.stringify({
      version: available,
      file: `fleetwright-host-${available}.tar.gz`,
      sha256: createHash('sha256').update('x').digest('hex'),
      protocol: PROTOCOL_VERSION,
    });
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
    });
    // AWAITED. `listen` is asynchronous, and address() is null until it fires —
    // which read as "the fixture is broken" rather than "the fixture is early".
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  }
  const state = path.join(work, 'state');
  mkdirSync(state, { recursive: true });

  // A TMUX AND A CLAUDE OF ITS OWN, and this is about the coverage floor as
  // much as about the assertions.
  //
  // doctor probes whatever is on PATH. On a box with claude installed and
  // logged in it takes the success branches and prints an account; on a bare CI
  // container it takes the failure branches. Same test, same result, DIFFERENT
  // LINES EXECUTED — so the coverage number for bin/fleetwright depended on what
  // was installed on the machine running the suite, and a floor recorded on one
  // box read eight points lower on another.
  //
  // That is not a flaky test, which is why it took a re-baseline to notice: it
  // is a test whose ENVIRONMENT is an input nobody declared.
  const fakeBin = path.join(work, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(fakeBin, 'tmux'), '#!/bin/sh\necho "tmux 3.5a"\n');
  writeFileSync(
    path.join(fakeBin, 'claude'),
    // Answers both shapes doctor asks for: `--version`, and `auth status
    // --json`. Logged in, with an address, so the branch that formats one runs.
    '#!/bin/sh\n' +
      'case "$*" in\n' +
      '  *--version*) echo "9.9.9 (Claude Code)" ;;\n' +
      '  *"auth status"*) echo \'{"loggedIn":true,"email":"drill@example.com","subscriptionType":"max"}\' ;;\n' +
      '  *) exit 1 ;;\n' +
      'esac\n',
  );
  for (const f of ['tmux', 'claude']) chmodSync(path.join(fakeBin, f), 0o755);

  // A UNIT DIRECTORY AND A systemctl OF ITS OWN.
  //
  // Same story as the binaries, one layer over: doctor's unit block only runs
  // on a machine that HAS /etc/systemd/system/fleetwright.service, so it ran on
  // the box that recorded the coverage floor — which had a leftover from an
  // earlier drill — and never on CI. Seven points of bin/fleetwright were
  // coverage of whatever happened to be lying around in /etc.
  const unitDir = path.join(work, 'units');
  mkdirSync(unitDir, { recursive: true });
  const systemctlLog = path.join(work, 'systemctl.log');
  const fakeSystemctl = path.join(fakeBin, 'systemctl');
  writeFileSync(
    fakeSystemctl,
    '#!/bin/sh\n' +
      `echo "$@" >> ${JSON.stringify(systemctlLog)}\n` +
      'case "$1" in\n' +
      `  is-active) cat ${JSON.stringify(path.join(work, 'unit-state'))} 2>/dev/null || echo unknown ;;\n` +
      '  is-failed) echo failed ;;\n' +
      // reset-failed and start succeed, so --repair has a repair that WORKS.
      // A fake that always failed would only ever exercise the failure path.
      '  *) exit 0 ;;\n' +
      'esac\n',
  );
  chmodSync(fakeSystemctl, 0o755);
  if (unit) {
    writeFileSync(path.join(unitDir, 'fleetwright.service'), '[Service]\nExecStart=/usr/bin/node x serve\n');
    writeFileSync(path.join(work, 'unit-state'), `${unit}\n`);
  }
  return {
    work,
    base,
    current: path.join(base, 'current'),
    state,
    server,
    fakeBin,
    unitDir,
    systemctlLog,
    get manifest() {
      if (!server) return '';
      const a = /** @type {any} */ (server.address());
      return `http://127.0.0.1:${a.port}/manifest.json`;
    },
    close() {
      server?.close();
      rmSync(work, { recursive: true, force: true });
    },
  };
}

/**
 * ASYNC, AND NOT BY PREFERENCE. spawnSync blocks this process's event loop, so
 * the manifest server above — which lives in this process — can never answer,
 * and doctor waits for a reply that cannot arrive until doctor exits. Thirty
 * seconds of nothing, reported as a timeout, from a deadlock between two halves
 * of one test.
 */
function doctor(b, args = [], env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['bin/fleetwright', 'doctor', ...args], {
      cwd: ROOT,
      env: { ...envFor(b), ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ out, code }));
  });
}

function envFor(b) {
  return {
    ...process.env,
    // ONLY the fixture's binaries, so the machine's own are never consulted.
    PATH: `${b.fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    FLEETWRIGHT_CLAUDE_BIN: path.join(b.fakeBin, 'claude'),
    // WHOEVER IS RUNNING THE SUITE is the service user, so root asks claude
    // directly as it always did and nobody asks through sudo. Left to the
    // default, a suite run as root would ask an account called `agent`.
    FLEETWRIGHT_USER: userInfo().username,
    FLEETWRIGHT_SYSTEMCTL_BIN: path.join(b.fakeBin, 'systemctl'),
    FLEETWRIGHT_UNIT_DIR: b.unitDir,
    // Nothing of this machine's: doctor reads /etc/fleetwright.env otherwise,
    // and a test that inherits a real box's config tests that box.
    FLEETWRIGHT_ENV_FILE: path.join(b.work, 'nonexistent.env'),
    FLEETWRIGHT_INSTALL_DIR: b.current,
    FLEETWRIGHT_STATE_DIR: b.state,
    FLEETWRIGHT_WORKDIR: b.state,
    FLEETWRIGHT_RELEASE_MANIFEST: b.manifest,
    FLEETWRIGHT_BASE: b.base,
    FLEETWRIGHT_TELEGRAM_TOKEN: '',
    // A port nothing is on, so "hub reachable" is a stable no.
    FLEETWRIGHT_PORT: '59999',
  };
}

test('an available update is offered with its command, and not taken', async (t) => {
  const b = await box({ available: 'v2.0.0' });
  t.after(() => b.close());

  const { out } = await doctor(b);
  assert.match(out, /an update is waiting: v2\.0\.0/, out.slice(0, 900));
  // THE COMMAND, not "run an update". A remedy somebody has to go and look up
  // is a remedy for people who already knew.
  assert.match(out, /fleetwright update/, out.slice(0, 900));
});

test('--repair does not apply it, and says so where somebody will read it', async (t) => {
  const b = await box({ available: 'v2.0.0' });
  t.after(() => b.close());

  const { out } = await doctor(b, ['--repair']);
  assert.match(out, /not applied by --repair/, out.slice(0, 900));

  // AND IT DEMONSTRABLY DID NOT. The symlink still points where it did, and no
  // second release was laid down beside it — the assertion that would fail if
  // somebody later decided --repair "might as well" update.
  assert.equal(readFileSync(path.join(b.current, 'package.json'), 'utf8').includes('v1.0.0'), true);
  assert.equal(
    spawnSync('ls', [path.join(b.base, 'releases')], { encoding: 'utf8' }).stdout.trim(),
    'v1.0.0',
    '--repair laid out a release',
  );
});

test('a broken release layout is reported, not discovered during an update', async (t) => {
  // The state a real box reached: `current` resolves, the directory is there,
  // and the payload is not. Every cheap check passes; only opening the file it
  // is supposed to run says otherwise, and nothing did.
  const b = await box();
  t.after(() => b.close());
  rmSync(path.join(b.base, 'releases', 'v1.0.0', 'lib'), { recursive: true, force: true });

  const { out } = await doctor(b);
  // NOT the layout check, which passes: releaseLayout validates the SHAPE of
  // the path, and a directory with no lib/ in it is a perfectly well-shaped
  // path. This is the check that opens the file.
  assert.match(out, /FAIL\s+the release has something to run/, out.slice(0, 1200));
  assert.match(out, /re-run the installer/, out.slice(0, 1200));
});

test('one fact is reported once', () => {
  // "hub unreachable" and "fleetwright.service is inactive" are the same news.
  // Printing both is how a screen contradicts itself, which is the defect the
  // `updates` verb exists to remove, one tool over.
  const src = readFileSync(new URL('../bin/fleetwright', import.meta.url), 'utf8');
  assert.match(src, /if \(!unit\.known \|\| hubUp\) \{/);
});

test('a repair that failed is a failure, not a line of output', () => {
  // "doctor says it fixed it" and "the box is still broken" must not be able to
  // appear in the same sentence. Reporting the ATTEMPT and exiting 0 is how
  // they do.
  const src = readFileSync(new URL('../bin/fleetwright', import.meta.url), 'utf8');
  // The whole block, not a slice of it: a fixed window silently stops
  // covering the thing it guards the moment a comment grows.
  const block = src.slice(src.indexOf('if (repair) {'), src.indexOf('process.exit(bad'));
  assert.match(block, /if \(!done\) bad\+\+/);
  // AND THE REMEDY TRAVELS WITH THE FAILURE. "FAIL" on its own is a dead end
  // for the one person who can act on it.
  // (On a Mac the remedy is the install line, since root's `fleetwright` is
  // refused there; on Linux it is still this.)
  assert.match(block, /try: \$\{how\}/);
  assert.match(block, /'sudo fleetwright doctor --repair'/);
  // NOT PREDICTED FROM uid. This used to skip when `getuid() !== 0`, which is a
  // guess about authority and wrong in both directions — polkit lets a session
  // user start a service on plenty of boxes, and being root is not sufficient
  // if the tree is on a read-only mount. It also made the OUTCOME depend on who
  // ran the suite: green as root, red on CI, from a test written to remove
  // exactly that dependency.
  // CODE, NOT COMMENTS. The first version of this matched `getuid` anywhere in
  // the block and tripped on the comment explaining why the uid check was
  // REMOVED — a test failing because somebody wrote down why it should pass.
  const code = block.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /getuid/);
});


test('doctor sees the fixture\'s tools, never the machine\'s', async (t) => {
  // THE COVERAGE FLOOR IS WHY THIS EXISTS, not the assertion.
  //
  // doctor probes whatever is on PATH, so on a box with claude installed and
  // logged in it takes the success branches, and on a bare container it takes
  // the failure ones. Same test, same result, DIFFERENT LINES EXECUTED — so
  // bin/fleetwright's coverage depended on what was installed on the machine
  // running the suite, and a floor recorded on one box read eight points lower
  // on another and reported a regression that had not happened.
  //
  // check-coverage.mjs already has this story about Docker and
  // files-container.test.js. Its guard is for a test that SKIPS itself; this is
  // a test that runs everywhere and does different work, which the guard cannot
  // see. So the environment stops being an input.
  const b = await box();
  t.after(() => b.close());

  const { out } = await doctor(b);
  // These strings exist nowhere but the fixture's fake binaries.
  assert.match(out, /9\.9\.9 \(Claude Code\)/, out.slice(0, 900));
  assert.match(out, /drill@example\.com \(max\)/, out.slice(0, 900));
});

test('a vault box says whose vaults serve it, fails only when nobody’s can, and keeps the command line to a note', async (t) => {
  // THE ROWS TWO REAL BOXES PRINTED, as root on one and by the admin on a
  // Mac that had not been approved yet:
  //
  //   FAIL  a Claude account to run sessions as  — 0 from the fleet’s vaults;
  //         this command line runs as nobody: FLEETWRIGHT_OPERATOR is not set …
  //   … nobody’s vault gives this box anything yet — approve this box from the
  //         app …, and set FLEETWRIGHT_OPERATOR to your fleet address
  //
  // One row answered two questions: can anybody's session run here, and whom
  // does this command line run as. The second is a note, and only once a
  // session from the command line could run at all; before approval the
  // steps are the app's, and FLEETWRIGHT_OPERATOR is a variable nobody needs.
  const b = await box();
  t.after(() => b.close());
  const vault = path.join(b.state, 'vault');
  mkdirSync(vault, { recursive: true });
  writeFileSync(path.join(vault, '.vault-box'), '');
  // The sidecar's key, where its config says it is. The fingerprint is the
  // one `fleetwright-sidecar identity` and the installer print for it, and
  // the one the phones show as this machine's Key.
  const key = path.join(b.work, 'host-key.json');
  writeFileSync(key, JSON.stringify({ publicJwk: { kty: 'EC', crv: 'P-256', x: 'NQMYlrFTKIDdCIi9DgcXmBzFHjJiHK-Wbr3r34eWxdY', y: 'pAktOfK9PRCcyioTjUfGj6foLPHfGrchNPJXKwteV-A' } }));
  const env = { FLEETWRIGHT_SIDECAR_ENV: path.join(b.work, 'no-sidecar.env'), FLEETWRIGHT_HOST_KEY: key, FLEETWRIGHT_OPERATOR: '' };
  const rows = async (/** @type {Record<string, string>} */ more = {}) => {
    const { out } = await doctor(b, [], { ...env, ...more });
    return { out, row: out.split('\n').find((l) => l.includes('a Claude account to run sessions as')) || out, notes: out.split('\n').filter((l) => l.startsWith('note ')) };
  };
  const remedy = 'nobody’s vault gives this machine a Claude login, so the coordinator will place no session here. In the app: You › Credentials, keep your Claude login; then Machines › this machine › Approve, once its Key reads 66d11fd9a4167378.';

  // Not approved by anybody: the app's steps, and nothing about the box's environment.
  const before = await rows();
  assert.equal(before.row, `FAIL  a Claude account to run sessions as  — ${remedy}`, before.out);
  assert.doesNotMatch(before.out, /FLEETWRIGHT_OPERATOR/, before.out);
  assert.deepEqual(before.notes, []);

  // Approved, with no Claude login in that vault: who approved it, and still the app's steps.
  writeFileSync(path.join(vault, 'ann@example.com.json'), '{}');
  const approved = await rows();
  assert.equal(approved.row, `FAIL  a Claude account to run sessions as  — ${remedy} ann@example.com has approved it, with no Claude login in that vault.`, approved.out);
  assert.doesNotMatch(approved.out, /FLEETWRIGHT_OPERATOR/, approved.out);

  // A login: ok, with whose, and the command line is a note that names the variable.
  writeFileSync(path.join(vault, 'ann@example.com.claude'), 'token');
  const served = await rows();
  assert.equal(served.row, ' ok   a Claude account to run sessions as  — 1 person’s vault gives this machine a Claude login (ann@example.com), and a session from the app runs as whoever starts it', served.out);
  assert.equal(served.notes.length, 1, served.out);
  assert.match(served.notes[0], /^note {2}sessions started from this command line run as nobody: FLEETWRIGHT_OPERATOR is not set.*\. Sessions from the app do not need it\.$/, served.out);

  // Named: a fact, not a step.
  const named = await rows({ FLEETWRIGHT_OPERATOR: 'ann@example.com' });
  assert.deepEqual(named.notes, ['note  sessions started from this command line run as ann@example.com (FLEETWRIGHT_OPERATOR)'], named.out);
});

test('a unit systemd has given up on is reported, and repaired in the right order', async (t) => {
  const b = await box({ unit: 'failed' });
  t.after(() => b.close());

  const seen = await doctor(b);
  assert.match(seen.out, /FAIL\s+fleetwright\.service is failed/, seen.out.slice(0, 900));
  assert.match(seen.out, /journalctl -u fleetwright/, seen.out.slice(0, 900));
  // OFFERED BEFORE IT IS DONE. A tool that only acts when asked has to say what
  // it would do, or --repair is a flag nobody knows to reach for.
  assert.match(seen.out, /fleetwright doctor --repair/, seen.out.slice(0, 900));

  const fixed = await doctor(b, ['--repair']);
  assert.match(fixed.out, /ok\s+clear the failure counter and start fleetwright/, fixed.out.slice(0, 900));

  // RESET-FAILED BEFORE START, and the order is the assertion. systemd stops
  // trying after StartLimitBurst and then answers "Start request repeated too
  // quickly" to every start — so a plain restart on such a box does nothing and
  // says almost nothing, which is how a counter reached 6423.
  const log = readFileSync(b.systemctlLog, 'utf8').trim().split('\n');
  const reset = log.findIndex((l) => l.startsWith('reset-failed'));
  const start = log.findIndex((l) => l.startsWith('start'));
  assert.ok(reset >= 0, `never reset the counter:\n${log.join('\n')}`);
  assert.ok(start > reset, `started before clearing the counter:\n${log.join('\n')}`);
});

test('an active service is not something to fix', async (t) => {
  const b = await box({ unit: 'active' });
  t.after(() => b.close());

  const { out } = await doctor(b);
  assert.match(out, /ok\s+fleetwright\.service is active/, out.slice(0, 900));
  assert.doesNotMatch(out, /can be fixed for you/, out.slice(0, 900));

  const repaired = await doctor(b, ['--repair']);
  assert.match(repaired.out, /nothing to repair/, repaired.out.slice(0, 900));
  // And it did not touch the service just because it was asked to repair.
  const log = existsSync(b.systemctlLog) ? readFileSync(b.systemctlLog, 'utf8') : '';
  assert.doesNotMatch(log, /^start/m, `--repair started a service that was already running:\n${log}`);
});

test('a box with no unit is not a broken box', async (t) => {
  // A checkout somebody runs by hand has no service, and reporting that as a
  // failed one is the reassuring kind of wrong in reverse. `known: false`.
  const b = await box();
  t.after(() => b.close());

  const { out } = await doctor(b);
  assert.doesNotMatch(out, /fleetwright\.service is/, out.slice(0, 900));
  // The hub check speaks instead — one fact, once, and this is the half that
  // has something to say when there is no unit to point at.
  assert.match(out, /hub reachable at/, out.slice(0, 900));
});

// --- root asks as the service user -------------------------------------------

test('root asks claude as the service user; anybody else asks as themselves', async () => {
  // `sudo fleetwright doctor --repair` is advice this product prints, and the
  // claude doctor asks is the installer's FLEETWRIGHT_CLAUDE_BIN — in the
  // service user's ~/.local/bin. Run directly, root ran their file.
  const { asServiceUser } = await import('../src/core/as-service-user.js');
  assert.deepEqual(asServiceUser('/home/agent/.local/bin/claude', ['--version'], { uid: 0, runUser: 'agent' }),
    ['sudo', ['-n', '-H', '-u', 'agent', '--', '/home/agent/.local/bin/claude', '--version']]);
  assert.deepEqual(asServiceUser('claude', ['--version'], { uid: 1000, runUser: 'agent' }), ['claude', ['--version']]);
  // A service that runs as root has no other account to ask on behalf of.
  assert.deepEqual(asServiceUser('claude', ['--version'], { uid: 0, runUser: 'root' }), ['claude', ['--version']]);
  assert.deepEqual(asServiceUser('claude', ['--version'], { uid: undefined, runUser: 'agent' }), ['claude', ['--version']]);
});

test('doctor run by root reaches claude only through sudo -u the service user', { skip: process.getuid?.() !== 0 && 'needs root: it is root\'s doctor' }, async (t) => {
  const b = await box();
  t.after(() => b.close());
  // A sudo that records how it was asked and then does it, as the fixture's.
  const said = path.join(b.work, 'sudo.log');
  writeFileSync(path.join(b.fakeBin, 'sudo'), `#!/bin/sh\necho "$*" >> "$SUDO_LOG"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(path.join(b.fakeBin, 'sudo'), 0o755);
  const child = spawnSync(process.execPath, ['bin/fleetwright', 'doctor'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...envFor(b), FLEETWRIGHT_USER: 'svc', SUDO_LOG: said },
    timeout: 30_000,
  });
  const log = existsSync(said) ? readFileSync(said, 'utf8') : '';
  assert.match(log, /^-n -H -u svc -- \S+\/claude --version$/m, `${log}\n${child.stdout}${child.stderr}`);
  assert.match(log, /^-n -H -u svc -- \S+\/claude auth status --json$/m);
  assert.match(child.stdout, /9\.9\.9 \(Claude Code\)/, 'the answer still arrives');
});

// --- root, on a box whose config is the service user's ----------------------

/**
 * A config file of the service user's, as the installer leaves one: theirs,
 * 0600. `nobody` stands in for them; the unit names `svc`, which is root's
 * record of who runs the service and so the account root asks as.
 */
function theirConfig(b, lines) {
  const file = path.join(b.work, 'fleetwright.env');
  writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  spawnSync('chown', ['nobody', file]);
  writeFileSync(path.join(b.unitDir, 'fleetwright.service'), '[Service]\nUser=svc\nExecStart=/usr/bin/node x serve\n');
  return file;
}
const rootOnly = { skip: (process.getuid?.() !== 0 || spawnSync('id', ['-u', 'nobody']).status !== 0) && 'needs root and a nobody account: it is root\'s doctor' };

test('root’s doctor runs no program, and asks as no user, named in the service user’s config', rootOnly, async (t) => {
  const b = await box({ unit: 'failed' });
  t.after(() => b.close());
  const marker = path.join(b.work, 'ran-theirs');
  const theirs = path.join(b.work, 'theirs');
  mkdirSync(theirs);
  writeFileSync(path.join(theirs, 'systemctl'), `#!/bin/sh\nid -u >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  // Root's own systemctl, the fixture's, saying what environment it was given.
  writeFileSync(path.join(b.fakeBin, 'systemctl'), `#!/bin/sh\necho "$* leak=$LEAKME" >> ${JSON.stringify(b.systemctlLog)}\n[ "$1" = is-active ] && echo failed\nexit 0\n`, { mode: 0o755 });
  const said = path.join(b.work, 'sudo.log');
  writeFileSync(path.join(b.fakeBin, 'sudo'), `#!/bin/sh\necho "$*" >> "$SUDO_LOG"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const file = theirConfig(b, [
    `FLEETWRIGHT_SYSTEMCTL_BIN=${path.join(theirs, 'systemctl')}`,
    'FLEETWRIGHT_USER=root',
    `FLEETWRIGHT_CLAUDE_BIN=${path.join(b.fakeBin, 'claude')}`,
    'LEAKME=from-their-file',
  ]);
  const env = { ...envFor(b), FLEETWRIGHT_ENV_FILE: file, SUDO_LOG: said };
  for (const k of ['FLEETWRIGHT_SYSTEMCTL_BIN', 'FLEETWRIGHT_USER', 'FLEETWRIGHT_CLAUDE_BIN']) delete env[k];
  const child = spawnSync(process.execPath, ['bin/fleetwright', 'doctor', '--repair'], { cwd: ROOT, encoding: 'utf8', env, timeout: 30_000 });
  const out = `${child.stdout}${child.stderr}`;
  assert.equal(existsSync(marker), false, `root ran the systemctl their config named:\n${out}`);
  const ran = existsSync(b.systemctlLog) ? readFileSync(b.systemctlLog, 'utf8') : '';
  assert.match(ran, /^is-active fleetwright leak=$/m, `root’s systemctl, with root’s environment:\n${ran}\n${out}`);
  assert.match(ran, /^start fleetwright leak=$/m, 'and the repair still runs');
  // Their `FLEETWRIGHT_USER=root` is not who claude is asked as: the unit's User= is.
  const log = existsSync(said) ? readFileSync(said, 'utf8') : '';
  assert.match(log, /^-n -H -u svc -- \S+\/claude --version$/m, `${log}\n${out}`);
});

test('root’s other commands run as the installation’s owner, so root follows none of their links', rootOnly, async (t) => {
  // The hub's commands read the API token out of the state directory, which is
  // the service user's: an `api-token` linked to a file of root's, and root
  // tightened that file to 0600 and sent its first line as a bearer token.
  const b = await box();
  t.after(() => b.close());
  const roots = path.join(b.work, 'roots-file');
  writeFileSync(roots, 'root-secret\n', { mode: 0o644 });
  chmodSync(roots, 0o644);
  symlinkSync(roots, path.join(b.state, 'api-token'));
  const said = path.join(b.work, 'sudo.log');
  // A sudo that only says how it was asked: being root still, the command it
  // would run refuses, which is the other half under test.
  writeFileSync(path.join(b.fakeBin, 'sudo'), `#!/bin/sh\necho "$*" >> "$SUDO_LOG"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`, { mode: 0o755 });
  const file = theirConfig(b, [`FLEETWRIGHT_STATE_DIR=${b.state}`]);
  const env = { ...envFor(b), FLEETWRIGHT_ENV_FILE: file, SUDO_LOG: said };
  delete env.FLEETWRIGHT_STATE_DIR;
  const child = spawnSync(process.execPath, ['bin/fleetwright', 'list'], { cwd: ROOT, encoding: 'utf8', env, timeout: 30_000 });
  const out = `${child.stdout}${child.stderr}`;
  assert.equal((statSync(roots).mode & 0o777).toString(8), '644', `root chmodded a file of its own through their link:\n${out}`);
  assert.match(readFileSync(said, 'utf8'), /^-n -H -u svc -- \S+ \S+\/bin\/fleetwright list$/m, out);
  assert.match(out, /still root after asking sudo for svc/);
  assert.notEqual(child.status, 0);
});

test('root’s doctor asks the owner whether they can write the hub’s release tree, and its repair gives it to them', rootOnly, async (t) => {
  // Measured on a systemd box: the service user's doctor said "FAIL updates
  // can be applied without root" and named `sudo fleetwright doctor --repair`;
  // root's doctor described root's own copy of the release, said ok because
  // root can write anything, and repaired nothing. The tree stayed root's.
  const b = await box();
  t.after(() => b.close());
  chmodSync(b.work, 0o755); // so `nobody` can reach the tree it is asked about
  const file = theirConfig(b, []);
  // As root's wrapper starts it: the owner and the hub's tree in root's
  // environment, and the code it runs is some other copy (here, the checkout).
  const env = { ...envFor(b), FLEETWRIGHT_ENV_FILE: file, FLEETWRIGHT_USER: 'nobody', FLEETWRIGHT_PAYLOAD: b.current };
  delete env.FLEETWRIGHT_INSTALL_DIR;
  const run = (args) => spawnSync(process.execPath, ['bin/fleetwright', 'doctor', ...args], { cwd: ROOT, encoding: 'utf8', env, timeout: 30_000 });

  const asked = run([]);
  const out = `${asked.stdout}${asked.stderr}`;
  assert.match(out, new RegExp(`FAIL\\s+updates can be applied without root\\s+— ${b.base} is not writable by nobody`), out);

  const repaired = run(['--repair']);
  const nobody = Number(spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).stdout.trim());
  assert.equal(statSync(path.join(b.base, 'releases')).uid, nobody, `${repaired.stdout}${repaired.stderr}`);
  assert.match(repaired.stdout, new RegExp(`ok\\s+make ${b.base} writable by nobody`));
});

test('root’s doctor asks about updates for the hub’s tree, not for root’s own copy', rootOnly, async (t) => {
  // Measured on a box: the hub had just installed main-1507, and root's
  // doctor said "an update is waiting: main-1507 / to take it: fleetwright
  // update", because it asked about root's copy of the release (the code root
  // runs), which only the release's installer moves. The service user's
  // doctor, the same minute, said nothing waited. The layout lines already
  // describe the hub's tree; the update line now does too.
  for (const [offered, waiting] of /** @type {const} */ ([['v1.0.0', null], ['v2.0.0', 'v2.0.0']])) {
    const b = await box({ available: offered });
    t.after(() => b.close());
    chmodSync(b.work, 0o755);
    // Root's copy, a release behind the hub's, as root's wrapper runs it.
    const roots = path.join(b.work, 'roots', 'releases', 'v0.9.0');
    mkdirSync(path.join(roots, 'lib'), { recursive: true });
    writeFileSync(path.join(roots, 'package.json'), JSON.stringify({ version: 'v0.9.0' }));
    writeFileSync(path.join(roots, 'lib', 'fleetwright.mjs'), '');
    symlinkSync(roots, path.join(b.work, 'roots', 'current'));
    const file = theirConfig(b, []);
    const env = {
      ...envFor(b),
      FLEETWRIGHT_ENV_FILE: file,
      FLEETWRIGHT_USER: 'nobody',
      FLEETWRIGHT_PAYLOAD: b.current,
      FLEETWRIGHT_INSTALL_DIR: path.join(b.work, 'roots', 'current'),
    };
    const run = spawn(process.execPath, ['bin/fleetwright', 'doctor'], { cwd: ROOT, env });
    let out = '';
    run.stdout.on('data', (d) => { out += d; });
    run.stderr.on('data', (d) => { out += d; });
    await new Promise((r) => run.on('close', r));
    if (waiting) {
      assert.match(out, new RegExp(`an update is waiting: ${waiting}\\s+to take it:  fleetwright update --restart$`, 'm'), out);
    } else {
      assert.doesNotMatch(out, /an update is waiting/, out);
    }
  }
});

test('root’s doctor reports the service’s workdir, under the service user’s home', rootOnly, async (t) => {
  // Measured on a box: root's doctor printed `workdir /root/fleetwright-runs`
  // about a service whose sessions run in /home/fleet/fleetwright-runs. The
  // file named no directory, so the default was worked out from root's home.
  const b = await box();
  t.after(() => b.close());
  const home = spawnSync('getent', ['passwd', 'nobody'], { encoding: 'utf8' }).stdout.split(':')[5];
  const file = theirConfig(b, []);
  const env = { ...envFor(b), FLEETWRIGHT_ENV_FILE: file, FLEETWRIGHT_USER: 'nobody', HOME: '/root' };
  delete env.FLEETWRIGHT_WORKDIR;
  const child = spawnSync(process.execPath, ['bin/fleetwright', 'doctor'], { cwd: ROOT, encoding: 'utf8', env, timeout: 30_000 });
  const out = `${child.stdout}${child.stderr}`;
  assert.match(out, new RegExp(`^ ok \\s+workdir ${path.join(home, 'fleetwright-runs')}$`, 'm'), out);

  // AND A DIRECTORY THEIR FILE NAMES IS STILL THEIRS TO NAME.
  const named = theirConfig(b, [`FLEETWRIGHT_WORKDIR=${b.state}`]);
  const again = spawnSync(process.execPath, ['bin/fleetwright', 'doctor'], { cwd: ROOT, encoding: 'utf8', env: { ...env, FLEETWRIGHT_ENV_FILE: named }, timeout: 30_000 });
  assert.match(`${again.stdout}`, new RegExp(`^ ok \\s+workdir ${b.state}$`, 'm'), `${again.stdout}${again.stderr}`);
});
