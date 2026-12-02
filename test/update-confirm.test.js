// Commit-confirm, the app's half: arm a trial and record health evidence. The
// DECISION (confirm or revert) belongs to a standing watchdog outside the app —
// see install/fleetwright-confirm and test/confirm-watchdog.test.js — because a
// watchdog inside a service cannot catch that service failing to start.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  armConfirmation,
  readConfirmation,
  noteHealth,
  confirmPath,
  evidencePath,
  proveHub,
  canStartDirect,
  revertClaim,
} from '../src/core/update-confirm.js';

/** A config with a throwaway state directory. */
function box(t) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'confirm-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return { stateDir, cfg: { stateDir, installDir: '/opt/x/releases/main-2' } };
}

test('a trial is armed as a shell-readable record with what a revert needs', (t) => {
  const s = box(t);
  const r = armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 60_000, now: () => 1000 });
  assert.equal(r.armed, true);
  // KEY=VALUE, not JSON, because the watchdog that reads it is POSIX shell.
  const body = readFileSync(confirmPath(s.stateDir), 'utf8');
  assert.match(body, /^FROM=main-1$/m);
  assert.match(body, /^TO=main-2$/m);
  assert.match(body, /^WINDOW_MS=60000$/m);
  assert.match(body, /^ARMED_AT=1000$/m);
  assert.deepEqual(readConfirmation(s.cfg), { from: 'main-1', to: 'main-2', windowMs: 60_000, armedAt: 1000 });
});

test('commit-confirm off, or nothing to fall back to, arms nothing', (t) => {
  const s = box(t);
  assert.equal(armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 0 }).armed, false, 'window 0 disables it');
  assert.equal(armConfirmation(s.cfg, { from: null, to: 'main-2', windowMs: 60_000 }).armed, false, 'no previous release');
  assert.equal(armConfirmation(s.cfg, { from: 'main-2', to: 'main-2', windowMs: 60_000 }).armed, false, 'same version');
  assert.equal(readConfirmation(s.cfg), null, 'and none of those wrote a record');
});

test('arming clears stale evidence, so a previous trial cannot confirm this one', (t) => {
  const s = box(t);
  // Evidence left from an earlier update.
  writeFileSync(evidencePath(s.stateDir, 'hub'), '');
  writeFileSync(evidencePath(s.stateDir, 'coord'), '');
  armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 60_000 });
  assert.equal(existsSync(evidencePath(s.stateDir, 'hub')), false);
  assert.equal(existsSync(evidencePath(s.stateDir, 'coord')), false);
});

test('a half-written record is no trial, not a trial to act on', (t) => {
  const s = box(t);
  writeFileSync(confirmPath(s.stateDir), 'FROM=main-1\nTO=main-2\n'); // no window / armedAt
  assert.equal(readConfirmation(s.cfg), null);
});

test('health is recorded only while a trial is open, and is fresh', (t) => {
  const s = box(t);
  // No trial: nothing to record, and no stray files.
  assert.equal(noteHealth(s.cfg, 'hub').noted, false);
  assert.equal(existsSync(evidencePath(s.stateDir, 'hub')), false);

  armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 60_000 });
  const trialAt = statSync(confirmPath(s.stateDir)).mtimeMs;
  const r = noteHealth(s.cfg, 'hub');
  assert.equal(r.noted, true);
  const evAt = statSync(evidencePath(s.stateDir, 'hub')).mtimeMs;
  assert.ok(evAt >= trialAt - 5, 'evidence is stamped no earlier than the trial it answers');

  assert.equal(noteHealth(s.cfg, 'nonsense').noted, false, 'only the two known halves are accepted');
});

test('a box with no sandbox proves its half with tmux and the Claude CLI, and an update it took is kept', async (t) => {
  // SEEN ON 3226-lxc: an unprivileged LXC box runs sessions directly, so the
  // hub never wrote its half and every release it took was reverted ten
  // minutes later. This is the half a direct box can write.
  const s = box(t);
  const cfg = { ...s.cfg, sandbox: false, claudeBin: 'claude' };
  armConfirmation(cfg, { from: 'main-207', to: 'main-214', windowMs: 60_000 });
  /** @type {string[]} */
  const ran = [];
  const run = /** @type {any} */ ((/** @type {string} */ bin) => {
    ran.push(bin);
    return { status: 0 };
  });
  const noted = await proveHub(cfg, {
    sandboxed: async () => { throw new Error('a direct box runs no container'); },
    direct: (c) => canStartDirect(c, { run }),
  });
  assert.equal(noted.noted, true);
  assert.deepEqual(ran, ['tmux', 'claude']);
  assert.ok(existsSync(evidencePath(s.stateDir, 'hub')));

  // A Claude CLI that does not start leaves it unconfirmed, which reverts.
  const t2 = box(t);
  const cfg2 = { ...t2.cfg, sandbox: false, claudeBin: 'claude' };
  armConfirmation(cfg2, { from: 'main-207', to: 'main-214', windowMs: 60_000 });
  const broken = /** @type {any} */ ((/** @type {string} */ bin) => ({ status: bin === 'tmux' ? 0 : 127 }));
  const r = await proveHub(cfg2, { sandboxed: async () => true, direct: (c) => canStartDirect(c, { run: broken }) });
  assert.equal(r.noted, false);
  assert.equal(existsSync(evidencePath(t2.stateDir, 'hub')), false);
});

test('a sandboxed box still proves its half by starting a container, and a settled box runs no probe', async (t) => {
  const s = box(t);
  const cfg = { ...s.cfg, sandbox: true, claudeBin: 'claude' };
  let probed = 0;
  const sandboxed = async () => { probed++; return true; };
  assert.equal((await proveHub(cfg, { sandboxed })).why, 'nothing on trial');
  assert.equal(probed, 0);
  armConfirmation(cfg, { from: 'main-207', to: 'main-214', windowMs: 60_000 });
  assert.equal((await proveHub(cfg, { sandboxed, direct: () => { throw new Error('not the direct probe'); } })).noted, true);
  assert.equal(probed, 1);
});

test('the reply promises a revert only where a trial was armed and the watchdog that reverts is installed', (t) => {
  // "a watchdog puts X back on its own" was said on every box that armed a
  // record, every Mac among them, where nothing would ever have read it.
  const s = box(t);
  const armed = armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 10 * 60_000 });
  assert.match(revertClaim(armed, { watchdog: true }), /within 10 minutes, a watchdog puts main-1 back on its own/);
  assert.equal(revertClaim(armed, { watchdog: false }), '', 'armed, and nothing installed to act on it');
  const off = armConfirmation(s.cfg, { from: 'main-1', to: 'main-2', windowMs: 0 });
  assert.equal(revertClaim(off, { watchdog: true }), '', 'installed, and no trial to act on');
});
