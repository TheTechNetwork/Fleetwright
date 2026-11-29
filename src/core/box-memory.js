// The memory this box has for another session, by its own kernel's count.
//
// WHY THIS IS NOT os.freemem(). capacity.js counts sessions against memory
// that is AVAILABLE: free, plus the cache the kernel drops the moment
// something needs it. On Linux os.freemem() is that number (libuv reads
// MemAvailable). On a Mac it is not: libuv returns the free page count and
// nothing else, and macOS keeps almost nothing free on purpose, because
// memory holding no file is memory doing no work. An idle Mac with most of
// its memory holding cache reads as nearly full.
//
// What that did, 29 November 2026: two macOS runners in a row, fresh from
// GitHub with nothing running and no simulator booted, reported 0.3 GB
// available and took no session at all. A session needs 1 GB over a floor of
// 768 MB (capacity.js), so every start was refused for memory on a machine
// that had gigabytes to give, and the person was left paying for a runner
// that could run nothing.
//
// WHAT IS COUNTED ON A MAC, from `vm_stat`, in pages:
//
//   free          pages holding nothing
//   speculative   read ahead and not yet used; the kernel takes these first
//   file-backed   the file cache: every one can be dropped and read again
//   purgeable     memory an app has said may be thrown away
//
// That sum is the box's memory less what Activity Monitor calls Memory Used
// (app memory, wired and compressed), which is the same question MemAvailable
// answers on Linux. NOT counted: inactive anonymous pages. macOS can compress
// those, but compressing is work the box does under pressure, and counting
// on it is how a box that is merely full becomes one that is frozen.
//
// A `vm_stat` from before it printed "File-backed pages" has no cache figure,
// and there the pages it calls inactive stand in. Where `vm_stat` cannot be
// run or read at all, the answer is os.freemem(), as it was before this file:
// too few sessions, never too many.
//
// ASKED AT MOST EVERY FIVE SECONDS. capacity is read for every health frame
// and every start, and this runs a program. The program is given two seconds,
// and a failure is remembered for the same five so a `vm_stat` that hangs
// costs the hub two seconds once and not on every question.
//
// WHERE THIS HAS RUN ON A MAC IS CI'S TO SAY: the macOS host job installs the
// hub on a GitHub Mac and asks it how many sessions it would take
// (.github/workflows/mac-host.yml). The tests here read captures.

import { spawnSync } from 'node:child_process';
import os from 'node:os';

/** How long one reading of the box is believed. */
export const READING_MS = 5_000;
/** How long `vm_stat` is given to answer. */
const VM_STAT_TIMEOUT_MS = 2_000;

/**
 * What `vm_stat` printed, as bytes available for something new, or null when
 * it does not read as `vm_stat` output.
 *
 * @param {unknown} text
 * @returns {number|null}
 */
export function vmStatAvailableBytes(text) {
  if (typeof text !== 'string') return null;
  const size = /page size of (\d+) bytes/.exec(text);
  if (!size) return null;
  const pageSize = Number(size[1]);
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return null;
  /** @param {string} label */
  const pages = (label) => {
    // "Pages free:                               18557."
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text);
    return m ? Number(m[1]) : null;
  };
  const free = pages('Pages free');
  if (free === null) return null;
  const cache = pages('File-backed pages');
  const given = cache === null
    ? (pages('Pages inactive') ?? 0)
    : cache + (pages('Pages purgeable') ?? 0);
  const total = (free + (pages('Pages speculative') ?? 0) + given) * pageSize;
  return Number.isSafeInteger(total) ? total : null;
}

/** @returns {string|null} what `vm_stat` printed, or null when it did not run */
function runVmStat() {
  try {
    const ran = spawnSync('/usr/bin/vm_stat', [], {
      encoding: 'utf8',
      timeout: VM_STAT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return ran.status === 0 && typeof ran.stdout === 'string' ? ran.stdout : null;
  } catch {
    return null;
  }
}

/**
 * A reader of this box's available memory, with what it reads from passed in
 * so a test can say what a Mac printed.
 *
 * @param {{ platform?: string, free?: () => number, total?: () => number,
 *   vmStat?: () => string|null, now?: () => number }} [box]
 * @returns {() => number}
 */
export function boxMemory({
  platform = process.platform,
  free = () => os.freemem(),
  total = () => os.totalmem(),
  vmStat = runVmStat,
  now = () => Date.now(),
} = {}) {
  /** @type {{ at: number, bytes: number|null }|null} */
  let last = null;
  return () => {
    if (platform !== 'darwin') return free();
    const at = now();
    if (!last || at - last.at >= READING_MS || at < last.at) {
      const counted = vmStatAvailableBytes(vmStat());
      // NEVER MORE THAN THE BOX HAS. A count over the total is a `vm_stat`
      // this does not understand, and it is not believed.
      last = { at, bytes: counted !== null && counted <= total() ? counted : null };
    }
    // Never less than the kernel's own free count either: that is the part
    // of the sum nobody disputes.
    return last.bytes === null ? free() : Math.max(last.bytes, free());
  };
}

/** What this box has available for another session. */
export const boxAvailableBytes = boxMemory();
