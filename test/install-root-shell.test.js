// The line run from root's own shell, on a box with no other account.
//
//   node --test test/install-root-shell.test.js
//
// A fresh Debian 13 LXC has root and nobody else. The line, run there, printed
// `user   : root` and carried on: the hub, every session and every member's
// credential as root, and a box that reports itself unsandboxed and refuses
// members. The owner's decision is that the installer makes an account and
// runs the box as it, on Linux: `fleetwright`, or the one FLEETWRIGHT_USER
// names, with a home and a shell and no password. A box that already runs, as
// root or anybody, keeps its account; a Mac keeps its refusal.
//
// The installer's own text, from the hub's unit through the home it resolves,
// run under bash with the machine stubbed: accounts, useradd and the unit.
// The sentence is the box's, word for word.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');
const MADE = 'ok made the account fleetwright to run this box as';

/** From the hub's unit to the home the run user resolves to. */
function region() {
  const from = SH.indexOf('\nunit_user() {');
  const to = SH.indexOf('USER_HOME="$(user_home "$RUN_USER")"', from);
  assert.ok(from > 0 && to > from, 'a landmark moved');
  return SH.slice(from + 1, to);
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ env?: Record<string, string>, args?: string[], accounts?: string[], unit?: string }} o
 */
function resolve(t, { env = {}, args = [], accounts = [], unit = '' } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rootshell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // name uid home
  writeFileSync(path.join(dir, 'accounts'), ['root 0 /root', ...accounts].map((a) => `${a}\n`).join(''));
  const unitFile = path.join(dir, 'fleetwright.service');
  if (unit) writeFileSync(unitFile, `[Service]\nUser=${unit}\n`);
  const body = region().replaceAll('/etc/systemd/system/fleetwright.service', unitFile);
  const script = `
set -euo pipefail
T=${JSON.stringify(dir)}
ok()   { printf 'ok %s\\n' "$*"; }
warn() { printf 'warn %s\\n' "$*"; }
die()  { printf 'FAIL %s\\n' "$*" >&2; exit 1; }
id() {
  case "$*" in -u) echo 0; return ;; -un) echo root; return ;; esac
  local want_uid=""
  [ "$1" = -u ] && { want_uid=1; shift; }
  local line
  line="$(grep "^$1 " "$T/accounts")" || return 1
  [ -z "$want_uid" ] || printf '%s\\n' "$(printf '%s' "$line" | cut -d' ' -f2)"
}
getent() { grep "^$2 " "$T/accounts" | awk '{ print $1 ":x:" $2 ":" $2 "::" $3 ":/bin/bash" }'; }
useradd() { printf 'useradd %s\\n' "$*" >> "$T/log"; local n="\${@: -1}"; mkdir -p "$T/home/$n"; printf '%s 1001 %s\\n' "$n" "$T/home/$n" >> "$T/accounts"; }
adduser() { printf 'adduser %s\\n' "$*" >> "$T/log"; return 1; }
passwd() { printf 'passwd %s\\n' "$*" >> "$T/log"; }
usermod() { printf 'usermod %s\\n' "$*" >> "$T/log"; }
HUB_UNIT=/nonexistent
${body}
printf 'RUN_USER=%s\\n' "$RUN_USER"
`;
  const { SUDO_USER: _s, FLEETWRIGHT_USER: _u, FLEETWRIGHT_ENROL_PIN: _p, ...base } = process.env;
  const r = spawnSync('bash', ['-c', script, 'install.sh', ...args], {
    encoding: 'utf8',
    env: { ...base, PLATFORM: 'linux', ...env },
  });
  let log = '';
  try { log = readFileSync(path.join(dir, 'log'), 'utf8'); } catch { /* nothing was run */ }
  return { status: r.status, out: r.stdout, err: r.stderr, log, runUser: /RUN_USER=(.*)/.exec(r.stdout)?.[1] };
}

test('from root\'s own shell on a box with no other account, it makes `fleetwright` and runs the box as it', (t) => {
  for (const env of [{}, { SUDO_USER: 'root' }]) {
    const r = resolve(t, { env });
    assert.equal(r.status, 0, r.err);
    assert.equal(r.runUser, 'fleetwright', `${JSON.stringify(env)}: the box runs as ${r.runUser}\n${r.out}${r.err}`);
    // Said once, in these words.
    assert.equal(r.out.split('\n').filter((l) => l === MADE).length, 1, r.out);
    // A home, a shell, its own group; no password to log in with.
    assert.match(r.log, /^useradd --create-home --user-group --shell \/bin\/bash fleetwright$/m);
    assert.match(r.log, /^passwd -l fleetwright$/m);
  }
});

test('a name in FLEETWRIGHT_USER is the account it makes there', (t) => {
  const r = resolve(t, { env: { FLEETWRIGHT_USER: 'fleet' } });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.runUser, 'fleet');
  assert.match(r.out, /^ok made the account fleet to run this box as$/m);
  // And one it would not make is refused before useradd is asked.
  const bad = resolve(t, { env: { FLEETWRIGHT_USER: 'fleetwright-sidecar' } });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.log, '', 'useradd ran for a name it refuses');
});

test('--check makes nothing, and says what it would make', (t) => {
  const r = resolve(t, { args: ['--check'] });
  assert.equal(r.status, 0, r.err);
  assert.equal(r.log, '');
  assert.match(r.out, /^ok would make the account fleetwright to run this box as \(the line was run from root's own shell\)$/m);
});

test('it makes nothing when there is an account to run as', (t) => {
  // sudo from a person's own account: theirs, as always.
  const person = resolve(t, { env: { SUDO_USER: 'alice' }, accounts: ['alice 1000 /home/alice'] });
  assert.equal(person.runUser, 'alice');
  // A box that already runs keeps its account — root included, so a box
  // installed as root before this is not moved by a rerun or a heal.
  const running = resolve(t, { unit: 'root' });
  assert.equal(running.runUser, 'root');
  // The account from an earlier run is used, not made twice.
  const again = resolve(t, { accounts: [`fleetwright 1001 ${os.tmpdir()}`] });
  assert.equal(again.runUser, 'fleetwright');
  assert.match(again.out, /^ok runs as fleetwright, because the line was run from root's own shell and the box does not run as root$/m);
  // A Mac keeps its refusal, further down.
  const mac = resolve(t, { env: { PLATFORM: 'macos' } });
  for (const r of [person, running, again, mac]) assert.equal(r.log, '', `useradd ran:\n${r.out}`);
});
