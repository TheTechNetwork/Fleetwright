// The CLIs are configured by a systemd EnvironmentFile. systemd reads it as
// root before dropping to User=, so the SERVICE always works — and every
// subcommand a person types from a shell got nothing, because a shell has
// never heard of that file.
//
// That is how `fleetwright-sidecar enrol <pin>` came to report
// "FLEETWRIGHT_COORDINATOR_URL is not set" on a box where the URL was in
// /etc/fleetwright-sidecar.env, written minutes earlier by the installer that
// printed the command. Every in-project caller passed the values explicitly,
// so the only path through the environment was the one a human types.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadEnvFile } from '../src/core/env-file.js';

function envFile(body) {
  const f = join(mkdtempSync(join(tmpdir(), 'envfile-')), 'test.env');
  writeFileSync(f, body);
  return f;
}

test('reads a plain systemd env file', () => {
  const env = {};
  const f = envFile('FLEETWRIGHT_COORDINATOR_URL=https://fleet.thetech.network\n');
  loadEnvFile(f, env);
  assert.equal(env.FLEETWRIGHT_COORDINATOR_URL, 'https://fleet.thetech.network');
});

test('the real environment wins, so systemd is never second-guessed', () => {
  const env = { FLEETWRIGHT_COORDINATOR_URL: 'https://from-systemd' };
  const f = envFile('FLEETWRIGHT_COORDINATOR_URL=https://from-file\n');
  loadEnvFile(f, env);
  assert.equal(env.FLEETWRIGHT_COORDINATOR_URL, 'https://from-systemd');
});

test('an empty value in the real environment still wins over the file', () => {
  // Distinct from undefined: systemd setting a variable to empty is a choice.
  const env = { FLEETWRIGHT_HUB_TOKEN: '' };
  loadEnvFile(envFile('FLEETWRIGHT_HUB_TOKEN=fromfile\n'), env);
  assert.equal(env.FLEETWRIGHT_HUB_TOKEN, '');
});

test('strips one layer of quotes, the way systemd does', () => {
  const env = {};
  loadEnvFile(envFile(`A="double"\nB='single'\nC=bare\nD="mid\\"dle"\n`), env);
  assert.equal(env.A, 'double');
  assert.equal(env.B, 'single');
  assert.equal(env.C, 'bare');
});

test('ignores comments, blanks, and lines that are not assignments', () => {
  const env = {};
  loadEnvFile(envFile('# a comment\n\n   \nNOTANASSIGNMENT\n=novalue\nOK=yes\n'), env);
  assert.deepEqual(Object.keys(env), ['OK']);
});

test('a value containing = keeps everything after the first one', () => {
  const env = {};
  loadEnvFile(envFile('FLEETWRIGHT_HUB_TOKEN=abc=def==\n'), env);
  assert.equal(env.FLEETWRIGHT_HUB_TOKEN, 'abc=def==');
});

test('a missing file is not an error — a working tree has no /etc file', () => {
  const env = {};
  assert.deepEqual(loadEnvFile('/nonexistent/fleetwright.env', env), []);
  assert.deepEqual(env, {});
});

test('an unreadable file is not an error either', () => {
  const f = envFile('FLEETWRIGHT_HUB_TOKEN=secret\n');
  chmodSync(f, 0o000);
  const env = {};
  // Root can read a 0000 file, so only assert the call is safe and silent.
  assert.doesNotThrow(() => loadEnvFile(f, env));
});

test('returns the names it set, so a caller can say where a value came from', () => {
  const env = { B: 'already' };
  assert.deepEqual(loadEnvFile(envFile('A=1\nB=2\nC=3\n'), env), ['A', 'C']);
});

test('a key the installer added, then a line appended by hand, are both read', () => {
  // install.sh's set_env adds a key the template has only as a comment. It
  // used to leave the file ending mid-line, so the next line anyone appended
  // with `>>` or `tee -a` (install/fleetwright-vm-join does; so did the Mac CI
  // job, raising the load gate) joined it, and the hub read CLAUDE_BIN as
  // "/usr/local/bin/claudeFLEETWRIGHT_MAX_LOAD_PER_CORE=1000" and never saw
  // the second key. Both shapes of file the installer meets: the template,
  // which ends in a newline, and a box's file that does not.
  const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');
  const fn = /^set_env\(\) \{[\s\S]*?\n\}/m.exec(SH)?.[0] ?? '';
  assert.ok(fn, 'set_env is gone');
  for (const start of ['# FLEETWRIGHT_CLAUDE_BIN=claude\nFLEETWRIGHT_USER=agent\n', 'FLEETWRIGHT_USER=agent']) {
    const f = envFile(start);
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${fn}\nset_env "$1" "$2" "$3"`, 'set_env', f, 'FLEETWRIGHT_CLAUDE_BIN', '/usr/local/bin/claude'], {
      env: { ...process.env, NODE_BIN: process.execPath },
    });
    appendFileSync(f, 'FLEETWRIGHT_MAX_LOAD_PER_CORE=1000\n');
    const env = {};
    loadEnvFile(f, env);
    assert.deepEqual(
      { bin: env.FLEETWRIGHT_CLAUDE_BIN, load: env.FLEETWRIGHT_MAX_LOAD_PER_CORE, user: env.FLEETWRIGHT_USER },
      { bin: '/usr/local/bin/claude', load: '1000', user: 'agent' },
      JSON.stringify(start),
    );
  }
});
