// The account an install line names, checked by the machine it lands on.
//
//   node --test test/install-run-as.test.js
//
// Add a machine can name the account a box runs as, and the line the phone
// shows carries it: `sudo FLEETWRIGHT_USER=<account> FLEETWRIGHT_ENROL_PIN=…`.
// The coordinator holds the name to an alphabet; only the machine can say
// whether there is such an account, whether it is root under another name,
// whether it has a home, and whether the box already runs as somebody else.
// install.sh's check_named_user asks those, and each refusal comes before
// anything is laid out. The uninstaller reads the same account back from the
// unit, so a box named from the phone uninstalls with no variable.
//
// The installer's own text, extracted and run under bash with the machine
// stubbed (id, the unit, the home, dseditgroup): not a re-implementation.
// The sentences are the box's, word for word, because a person reads them
// after pasting a line from their phone and has nothing else to go on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SH = read('install/install.sh');
const UNINSTALL = read('install/uninstall.sh');

/** One shell function, from its `name() {` line to its closing brace. @param {string} text @param {string} name */
function fn(text, name) {
  const at = text.indexOf(`\n${name}() {`);
  assert.ok(at >= 0, `${name}() is gone`);
  return text.slice(at + 1, text.indexOf('\n}\n', at) + 2);
}

// --- what the installer says -------------------------------------------------

const PATTERN = (/** @type {string} */ v) => `FLEETWRIGHT_USER="${v}" is not an account name this installer takes: letters, digits, . - and _, starting with a letter or _, at most 32. Nothing was installed.`;
const MISSING = (/** @type {string} */ v) => `there is no account named ${v} on this machine, and the box would run as it. Nothing was installed.\n       Make the account first, then run the line again, or run it without FLEETWRIGHT_USER to use your own.`;
const ROOT = (/** @type {string} */ v) => `${v} is root (uid 0), and the box would run every session as root. Nothing was installed.\n       Name an ordinary account in FLEETWRIGHT_USER, or leave it out.`;
const NO_HOME = (/** @type {string} */ v) => `${v} has no home directory, and the box keeps its sessions' work there. Give it one, or name another account. Nothing was installed.`;
const OTHER = (/** @type {string} */ existing, /** @type {string} */ v) => `this box already runs as ${existing}, and the line names ${v}. Nothing was installed.\n       To keep ${existing}, run the line without FLEETWRIGHT_USER=${v}, or make a new pairing code with the account blank.\n       To move the box to ${v} on purpose, run the installer with FLEETWRIGHT_USER=${v} and no pin (docs/deployment.md).`;
const ADMIN = (/** @type {string} */ v) => `${v} is an administrator on this Mac. A Mac other members use is better run as a standard account made for it.`;
const SIDECAR = (/** @type {string} */ v) => `${v} is the account this box's link to the fleet runs as, kept apart from sessions. Nothing was installed. Name another account, or leave FLEETWRIGHT_USER out.`;
const OK = (/** @type {string} */ v) => `runs as ${v}, as the install command names (FLEETWRIGHT_USER)`;

/**
 * check_named_user on a stubbed machine. KNOWN accounts exist (uid 0 for
 * `toor`); `nohome` has none; ADMINS are in a Mac's admin group; EXISTING is
 * the account the hub's unit names.
 *
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} env
 */
function named(t, env) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'runas-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'home'));
  const dsedit = path.join(dir, 'dseditgroup');
  // dseditgroup -o checkmember -m NAME admin
  writeFileSync(dsedit, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$RUNAS_DIR/dsedit.log"\ncase " $ADMINS " in *" $4 "*) exit 0 ;; esac\nexit 67\n');
  chmodSync(dsedit, 0o755);
  const body = fn(SH, 'check_named_user').replaceAll('/usr/sbin/dseditgroup', dsedit);
  const script = `
set -euo pipefail
ok()   { printf 'ok %s\\n' "$*"; }
warn() { printf 'warn %s\\n' "$*"; }
die()  { printf '%s' "$*" >&2; exit 1; }
id() {
  local uid=""
  if [ "$1" = -u ]; then shift; uid=1; fi
  case " $KNOWN " in *" $1 "*) ;; *) return 1 ;; esac
  [ -z "$uid" ] || { [ "$1" = toor ] && echo 0 || echo 501; }
}
user_home() { [ "$1" = nohome ] && printf '%s' "$RUNAS_DIR/gone" || printf '%s' "$RUNAS_DIR/home"; }
unit_user() { [ -n "\${EXISTING:-}" ] || return 1; printf '%s' "$EXISTING"; }
${body}
check_named_user
`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, RUNAS_DIR: dir, KNOWN: 'fleetbox toor nohome alice admin1 _svc a.b-c_d fleetwright-sidecar svc-link', PLATFORM: 'linux', ...env },
  });
  let dsLog = '';
  try { dsLog = readFileSync(path.join(dir, 'dsedit.log'), 'utf8'); } catch { /* not asked */ }
  return { status: r.status, out: r.stdout, err: r.stderr, dsLog };
}

test('a named account is refused, before anything is laid out, for each thing only the machine can tell', (t) => {
  /** @type {Array<[string, Record<string, string>, string]>} */
  const refused = [
    // The alphabet, which the coordinator holds the name to as well: a
    // dash or a digit first is an option or a uid to sudo and id.
    ['33 characters', { FLEETWRIGHT_USER: `a${'b'.repeat(32)}` }, PATTERN(`a${'b'.repeat(32)}`)],
    ['a leading dash', { FLEETWRIGHT_USER: '-x' }, PATTERN('-x')],
    ['a leading dot', { FLEETWRIGHT_USER: '.x' }, PATTERN('.x')],
    ['a leading digit', { FLEETWRIGHT_USER: '1abc' }, PATTERN('1abc')],
    ['a space', { FLEETWRIGHT_USER: 'fleet box' }, PATTERN('fleet box')],
    ['a quote', { FLEETWRIGHT_USER: "a'b" }, PATTERN("a'b")],
    ['a semicolon', { FLEETWRIGHT_USER: 'a;b' }, PATTERN('a;b')],
    ['a newline', { FLEETWRIGHT_USER: 'a\nb' }, PATTERN('a\nb')],
    ['a letter outside ASCII', { FLEETWRIGHT_USER: 'é', LC_ALL: 'C.UTF-8' }, PATTERN('é')],
    // The machine's own questions.
    ['no such account', { FLEETWRIGHT_USER: 'ghost' }, MISSING('ghost')],
    ['uid 0 under another name', { FLEETWRIGHT_USER: 'toor' }, ROOT('toor')],
    ['an account with no home', { FLEETWRIGHT_USER: 'nohome' }, NO_HOME('nohome')],
    // On Linux the sidecar has an account of its own so sessions cannot read
    // the box's key (#270); sessions run as it would undo that.
    ['the sidecar’s account, on Linux', { FLEETWRIGHT_USER: 'fleetwright-sidecar' }, SIDECAR('fleetwright-sidecar')],
    ['the sidecar’s account by another name, on Linux', { FLEETWRIGHT_USER: 'svc-link', FLEETWRIGHT_SIDECAR_USER: 'svc-link' }, SIDECAR('svc-link')],
    // A pairing code is a new member's line: on a box that already runs as
    // somebody else it would re-point the units, so it is refused.
    ['a pin on a box that runs as another account', { FLEETWRIGHT_USER: 'fleetbox', FLEETWRIGHT_ENROL_PIN: '123456', EXISTING: 'alice' }, OTHER('alice', 'fleetbox')],
  ];
  for (const [what, env, sentence] of refused) {
    const r = named(t, env);
    assert.equal(r.status, 1, `${what}: ${r.out}${r.err}`);
    assert.equal(r.err, sentence, what);
    assert.doesNotMatch(r.out, /^ok /m, `${what} was also passed`);
  }
});

test('a named account that fits is taken and said; none named says nothing', (t) => {
  /** @type {Array<[string, Record<string, string>]>} */
  const taken = [
    ['an ordinary name', { FLEETWRIGHT_USER: 'fleetbox' }],
    ['an underscore first', { FLEETWRIGHT_USER: '_svc' }],
    ['dot, dash and underscore inside', { FLEETWRIGHT_USER: 'a.b-c_d' }],
    // A pin whose account is the one the box already runs as: the re-run of
    // a line a person kept.
    ['a pin, and the box already runs as it', { FLEETWRIGHT_USER: 'fleetbox', FLEETWRIGHT_ENROL_PIN: '123456', EXISTING: 'fleetbox' }],
    // A pin on a fresh box, with no unit to disagree with.
    ['a pin on a fresh box', { FLEETWRIGHT_USER: 'fleetbox', FLEETWRIGHT_ENROL_PIN: '123456' }],
    // No pin: the documented deliberate move (FLEETWRIGHT_USER wins over the
    // unit) still stands, as packaged-installer.test.js holds the order.
    ['no pin, on a box that runs as another account', { FLEETWRIGHT_USER: 'fleetbox', EXISTING: 'alice' }],
  ];
  for (const [what, env] of taken) {
    const r = named(t, env);
    assert.equal(r.status, 0, `${what}: ${r.err}`);
    assert.equal(r.out, `ok ${OK(env.FLEETWRIGHT_USER)}\n`, what);
  }
  // 32 is the most, and is taken.
  const longest = `a${'b'.repeat(31)}`;
  assert.equal(named(t, { FLEETWRIGHT_USER: longest, KNOWN: longest }).status, 0, '32 characters');

  // On a Mac the sidecar runs as the box's own account by design
  // (SIDECAR_USER is $RUN_USER there), so no named account is refused for
  // being the sidecar's: not one the installer happens to share with it, nor
  // the Linux account's name.
  for (const v of ['fleetbox', 'fleetwright-sidecar']) {
    const mac = named(t, { FLEETWRIGHT_USER: v, PLATFORM: 'macos', SUDO_USER: 'alice', FLEETWRIGHT_SIDECAR_USER: v === 'fleetbox' ? v : '' });
    assert.equal(mac.status, 0, `a Mac refused ${v}: ${mac.err}`);
    assert.equal(mac.out, `ok ${OK(v)}\n`);
  }

  const none = named(t, { FLEETWRIGHT_USER: '' });
  assert.deepEqual([none.status, none.out, none.err], [0, '', ''], 'with no account named, the check is silent');
});

test('an administrator named on a Mac is a warning, not a stop, and the one running the line is not warned', (t) => {
  const admin = named(t, { FLEETWRIGHT_USER: 'admin1', PLATFORM: 'macos', SUDO_USER: 'alice', ADMINS: 'admin1 alice' });
  assert.equal(admin.status, 0, admin.err);
  assert.equal(admin.out, `warn ${ADMIN('admin1')}\nok ${OK('admin1')}\n`);
  assert.equal(admin.dsLog, '-o checkmember -m admin1 admin\n', 'asked of the admin group, by name');

  // The administrator who ran the line, naming themselves: an administrator
  // by necessity on a Mac, and not news.
  const self = named(t, { FLEETWRIGHT_USER: 'alice', PLATFORM: 'macos', SUDO_USER: 'alice', ADMINS: 'alice' });
  assert.equal(self.out, `ok ${OK('alice')}\n`);
  // A standard account, which is the point of naming one.
  const standard = named(t, { FLEETWRIGHT_USER: 'fleetbox', PLATFORM: 'macos', SUDO_USER: 'alice', ADMINS: 'alice' });
  assert.equal(standard.out, `ok ${OK('fleetbox')}\n`);
  // Linux has no such group to ask.
  const linux = named(t, { FLEETWRIGHT_USER: 'admin1', SUDO_USER: 'alice', ADMINS: 'admin1' });
  assert.equal(linux.dsLog, '', 'dseditgroup asked on Linux');
});

test('the check runs once, after the account is decided and before anything acts on it', () => {
  // "Each a die before anything is laid out." The first thing that acts on
  // the named account is the move of agent-runs, a mv in its home; the
  // release is laid out after that. The check reads unit_user and
  // user_home, so it cannot come before they exist.
  const calls = [...SH.matchAll(/^\s*check_named_user\s*$/gm)];
  assert.equal(calls.length, 1, 'check_named_user is called other than once');
  const at = calls[0].index ?? -1;
  const after = (/** @type {string} */ marker) => {
    const i = SH.indexOf(marker);
    assert.ok(i >= 0, `${marker} is gone`);
    return i;
  };
  assert.ok(after('\nRUN_USER="${FLEETWRIGHT_USER:-') < at, 'checked before RUN_USER is decided');
  assert.ok(after('\nSIDECAR_USER="${FLEETWRIGHT_SIDECAR_USER:-fleetwright-sidecar}"') < at, 'checked before the sidecar’s account is decided');
  assert.ok(after('\nuser_home() {') < at, 'called before user_home is defined');
  assert.ok(at < after('\nUSER_HOME="$(user_home "$RUN_USER")"'), 'the named account’s home is used before it is checked');
  assert.ok(at < after('[ -d "$USER_HOME/agent-runs" ]'), 'agent-runs is moved in the named account’s home before it is checked');
  assert.ok(at < after('\nif [ "$PACKAGED" = 1 ]; then\n  RELEASE_VERSION='), 'the release is laid out before the account is checked');
});

// --- the uninstaller reads it back --------------------------------------------

test('the uninstaller finds the account in the unit or the plist, and FLEETWRIGHT_USER still wins', (t) => {
  // A box named from the phone runs as an account nobody typed at its
  // keyboard; whoever uninstalls is usually the administrator. Read from
  // SUDO_USER, the hook was looked for in the administrator's settings and
  // left in the account's.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'unrunas-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const units = path.join(dir, 'systemd');
  const daemons = path.join(dir, 'LaunchDaemons');
  mkdirSync(units);
  mkdirSync(daemons);
  const plistBuddy = path.join(dir, 'PlistBuddy');
  // PlistBuddy -c 'Print :UserName' FILE: the stub keeps the name as the file's text.
  writeFileSync(plistBuddy, '#!/bin/sh\n[ "$2" = "Print :UserName" ] || exit 2\ncat "$3"\n');
  chmodSync(plistBuddy, 0o755);
  const body = fn(UNINSTALL, 'unit_user')
    .replaceAll('/etc/systemd/system/', `${units}/`)
    .replaceAll('/Library/LaunchDaemons/', `${daemons}/`)
    .replaceAll('/usr/libexec/PlistBuddy', plistBuddy);
  const line = /^RUN_USER=.*$/m.exec(UNINSTALL)?.[0];
  assert.ok(line, 'the uninstaller no longer decides RUN_USER on one line');
  const resolve = (/** @type {Record<string, string>} */ env) => spawnSync('bash', ['-c', `set -euo pipefail\n${body}\n${line}\nprintf '%s' "$RUN_USER"`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, PLATFORM: 'linux', ...env },
  }).stdout;
  // Two accounts every Linux has.
  const [a, b] = ['root', spawnSync('id', ['-un', 'nobody'], { encoding: 'utf8' }).status === 0 ? 'nobody' : 'daemon'];
  const reset = () => { rmSync(units, { recursive: true }); mkdirSync(units); rmSync(daemons, { recursive: true }); mkdirSync(daemons); };

  assert.equal(resolve({ SUDO_USER: a }), a, 'no unit: whoever ran sudo');
  assert.equal(resolve({}), 'root', 'no unit and no sudo: root, as before');

  writeFileSync(path.join(units, 'fleetwright.service'), `[Service]\nUser=${b}\nExecStart=/x\n`);
  assert.equal(resolve({ SUDO_USER: a }), b, 'the unit’s User= before whoever ran sudo');
  assert.equal(resolve({ SUDO_USER: a, FLEETWRIGHT_USER: a }), a, 'FLEETWRIGHT_USER no longer wins');
  writeFileSync(path.join(units, 'fleetwright.service'), '[Service]\nUser=no-such-account-here\n');
  assert.equal(resolve({ SUDO_USER: a }), a, 'a unit naming a deleted account is no answer');

  // A box never moved off agent-hub.
  reset();
  writeFileSync(path.join(units, 'agent-hub.service'), `[Service]\nUser=${b}\n`);
  assert.equal(resolve({ SUDO_USER: a }), b, 'the agent-hub unit is not read');

  // A Mac, where the plist is the unit; and only on a Mac.
  reset();
  writeFileSync(path.join(daemons, 'network.thetech.fleetwright.plist'), b);
  assert.equal(resolve({ SUDO_USER: a, PLATFORM: 'macos' }), b, 'the plist’s UserName is not read on a Mac');
  assert.equal(resolve({ SUDO_USER: a }), a, 'a plist read on Linux');
});
