// What a box has available for another session, by its own kernel
// (src/core/box-memory.js): on a Mac, what `vm_stat` says and not the free
// pages alone.
//
//   node --test test/box-memory.test.js
//
// ONE CAPTURE IS REAL: test/fixtures/vm_stat-macos-26-github-runner.txt is
// what a GitHub macos-26 runner printed on 29 November 2026 (7 GB, 3 cores,
// run 46300168036 of the macOS host job), where os.freemem() said 0.29 GB.
// The others are in `vm_stat`'s format with numbers chosen for the case, and
// say so. What a GitHub Mac prints today, and how many sessions its hub then
// takes, is the macOS host job's to say on every run
// (.github/workflows/mac-host.yml).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boxMemory, vmStatAvailableBytes, READING_MS } from '../src/core/box-memory.js';
import { capacity } from '../src/core/capacity.js';

const GB = 1024 ** 3;
const PAGE = 16384;
const cfg = { maxSessions: null, sessionMemoryMb: 1024, memoryFloorMb: 768, maxLoadPerCore: 1.5 };

/** @param {Record<string, number>} pages  label → count, in vm_stat's order */
const vmStat = (pages) =>
  `Mach Virtual Memory Statistics: (page size of ${PAGE} bytes)\n` +
  Object.entries(pages).map(([label, n]) => `${`${label}:`.padEnd(40)}${String(n).padStart(12)}.`).join('\n') + '\n';

// Numbers chosen for the report, before there was a real capture: a 7 GB
// runner with nothing started on it, 0.3 GB of pages holding nothing and
// 2.9 GB holding files it would drop at once.
const IDLE_MAC = vmStat({
  'Pages free': 19200,
  'Pages active': 120000,
  'Pages inactive': 150000,
  'Pages speculative': 461,
  'Pages throttled': 0,
  'Pages wired down': 95000,
  'Pages purgeable': 6000,
  '"Translation faults"': 94506741,
  'Pages copy-on-write': 2674713,
  'File-backed pages': 190000,
  'Anonymous pages': 80461,
  'Pages stored in compressor': 180000,
  'Pages occupied by compressor': 60000,
});
const idleFree = (19200 + 461) * PAGE; // what os.freemem() says of the same box

test('a Mac with nothing running takes a session: its file cache is counted, as Linux counts it', () => {
  // As it was: the free pages alone, and no session at all.
  const before = capacity({ running: 0, cfg, machine: { freeMemBytes: idleFree, load1: 0.4, cpus: 3 } });
  assert.equal(before.free, 0);
  assert.equal(before.bound, 'memory');
  assert.match(String(before.why), /0\.3GB available/);

  const available = boxMemory({ platform: 'darwin', free: () => idleFree, total: () => 7 * GB, vmStat: () => IDLE_MAC })();
  assert.equal(available, (19200 + 461 + 190000 + 6000) * PAGE);
  const now = capacity({ running: 0, cfg, machine: { freeMemBytes: available, load1: 0.4, cpus: 3 } });
  assert.equal(now.free, 2);
  assert.equal(now.bound, null);
});

test('what a real GitHub Mac printed: 0.3 GB of free pages, and room for three sessions', () => {
  const said = readFileSync(new URL('./fixtures/vm_stat-macos-26-github-runner.txt', import.meta.url), 'utf8');
  // Free and speculative pages, its file cache and what is purgeable.
  const available = vmStatAvailableBytes(said);
  assert.equal(available, (16074 + 4333 + 231197 + 1064) * PAGE);
  const free = (16074 + 4333) * PAGE;
  assert.equal(boxMemory({ platform: 'darwin', free: () => free, total: () => 7 * GB, vmStat: () => said })(), available);
  assert.equal(capacity({ running: 0, cfg, machine: { freeMemBytes: free, load1: 0, cpus: 3 } }).free, 0);
  assert.equal(capacity({ running: 0, cfg, machine: { freeMemBytes: Number(available), load1: 0, cpus: 3 } }).free, 3);
});

test('memory apps hold is not counted, however long since they touched it', () => {
  // Everything inactive here is anonymous: it can be compressed, not dropped.
  const text = vmStat({ 'Pages free': 5000, 'Pages inactive': 300000, 'Pages speculative': 0, 'Pages purgeable': 0, 'File-backed pages': 2000 });
  assert.equal(vmStatAvailableBytes(text), (5000 + 2000) * PAGE);
});

test('a vm_stat from before it printed its file cache counts the pages it calls inactive', () => {
  const text = vmStat({ 'Pages free': 5000, 'Pages active': 90000, 'Pages inactive': 40000, 'Pages speculative': 1000, 'Pages purgeable': 700 });
  assert.equal(vmStatAvailableBytes(text), (5000 + 1000 + 40000) * PAGE);
});

test('where vm_stat cannot be run or read, the answer is the free count, as before', () => {
  const free = () => 0.3 * GB;
  for (const said of [null, '', 'vm_stat: command not found', 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 9.\n']) {
    assert.equal(boxMemory({ platform: 'darwin', free, total: () => 7 * GB, vmStat: () => said })(), 0.3 * GB, JSON.stringify(said));
  }
  // More than the box has is a vm_stat this does not understand.
  assert.equal(boxMemory({ platform: 'darwin', free, total: () => 2 * GB, vmStat: () => IDLE_MAC })(), 0.3 * GB);
});

test('never less than the kernel says is free', () => {
  const text = vmStat({ 'Pages free': 10, 'Pages speculative': 0, 'Pages purgeable': 0, 'File-backed pages': 10 });
  assert.equal(boxMemory({ platform: 'darwin', free: () => 1 * GB, total: () => 7 * GB, vmStat: () => text })(), 1 * GB);
});

test('vm_stat is run once in five seconds, and a failure is remembered as long', () => {
  let at = 1_000_000;
  let runs = 0;
  /** @type {string|null} */
  let says = IDLE_MAC;
  const read = boxMemory({ platform: 'darwin', free: () => idleFree, total: () => 7 * GB, now: () => at, vmStat: () => { runs += 1; return says; } });
  const first = read();
  at += READING_MS - 1;
  assert.equal(read(), first);
  assert.equal(runs, 1);
  says = null;
  at += 1;
  assert.equal(read(), idleFree);
  at += READING_MS - 1;
  read();
  assert.equal(runs, 2);
  says = IDLE_MAC;
  at += 1;
  assert.equal(read(), first);
  assert.equal(runs, 3);
});

test('a Linux box is asked nothing new: MemAvailable is already the answer', () => {
  const read = boxMemory({ platform: 'linux', free: () => 9 * GB, vmStat: () => { throw new Error('vm_stat was run on Linux'); } });
  assert.equal(read(), 9 * GB);
});
