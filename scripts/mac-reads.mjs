// Which of these changed files could a Mac read?
//
//   node scripts/mac-reads.mjs <base> <file>...           one line per file, saying which and why
//   node scripts/mac-reads.mjs --macs <base> <file>...    only the files a Mac may read, one per line
//
// Exit 0 when no Mac reads any of them, 1 when a Mac may read at least one.
// Anything else (git refusing, the table not being what this expects, this
// file throwing) is an exit that is neither, and the caller runs everything.
//
// WHY IT EXISTS. mac-host.yml installs the host for real on GitHub macOS
// runners, the scarce kind, on any change under install/. But half of
// install/ is Linux's alone: systemd units, the Debian package's scripts, the
// Proxmox setup. #2190 changed install/fleetwright-vm-join, a script a Linux
// machine runs at its first boot, and asked for three Macs to prove an
// installer that reads that file only where `"$PLATFORM" != macos`. None of
// the three was given one: GitHub gave up on the first attempt 20 to 22
// minutes in, on the automatic re-run after 15, and on two of the three again
// when the jobs were re-run by hand. The workflow's `changes` job asks this
// file, and a file it says no Mac reads asks for no Mac.
//
// THE TABLE IS scripts/mac-reads.json: one row for every file under install/,
// saying whether a Mac reads it and the reason, traced through what a Mac
// runs (install.sh, bootstrap.sh, uninstall.sh, fleetwright-migrate,
// fleetwright-confirm, and the hub and sidecar that read two of these files
// at run time). A path ending in `/` is a whole directory, and there are two:
// install/profiles/, which install.sh copies by a glob, and install/pve-edge/,
// which is generated. Every row is under install/: the rest of the workflow's
// paths is what the Mac jobs run, and a row for any of it is refused.
// test/mac-host-changes.test.js fails when a file under install/ has no row,
// and when a row names a file that is gone.
//
// EVERY DOUBT IS A MAC'S, the rule the `changes` job already has:
//
//   - A file with no row. Nothing here guesses from a name: `.service` is not
//     a rule, the row is.
//   - A file whose row says a Mac reads it, including the two that are run
//     only on Linux and opened on a Mac all the same (their rows say how).
//   - A FILE WHOSE ROW WAS NOT THE SAME AT THE BASE. The table is read twice:
//     as the checkout has it, and as <base> had it (`git show`). A file is
//     nobody's Mac's only when BOTH say so. So a change that moves a file to
//     "no Mac reads it" and edits that file in the same pull request still
//     runs the Macs for it, once, and so does a file added together with its
//     row; and the first run after this file arrives, whose base has no table,
//     runs them for everything.
//
// WHAT THIS CANNOT SEE. The table is a trace of the installer as it was when
// each row was written. A change that makes a Mac start reading one of these
// files changes install.sh (or another file a Mac runs) too, so that change
// runs the Macs; but its row has to be moved by whoever writes it, and nothing
// here can tell that it was not.
//
// Node's own modules only, like scripts/comment-only.mjs beside it: it runs in
// a checkout nobody has installed anything in.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Where the table is, in the repository. */
export const TABLE = 'scripts/mac-reads.json';

/**
 * @typedef {{ path: string, mac: boolean, why: string }} Row
 */

/**
 * The table, checked: a list of rows, each a path, whether a Mac reads it,
 * and a reason somebody wrote. Anything else throws, and the caller runs
 * everything rather than decide on a table it cannot read.
 *
 * @param {string} text
 * @returns {Row[]}
 */
export function parseTable(text) {
  const rows = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error(`${TABLE} is not a list of rows`);
  const seen = new Set();
  for (const row of rows) {
    if (!row || typeof row.path !== 'string' || !row.path || typeof row.mac !== 'boolean' || typeof row.why !== 'string' || !row.why.trim()) {
      throw new Error(`${TABLE} has a row that is not { path, mac: true|false, why }: ${JSON.stringify(row)}`);
    }
    if (!row.path.startsWith('install/')) throw new Error(`${TABLE} has a row for ${row.path}, and it is for files under install/ alone`);
    if (seen.has(row.path)) throw new Error(`${TABLE} has two rows for ${row.path}`);
    seen.add(row.path);
  }
  return rows;
}

/**
 * The row for a file: its own, or else the longest directory row it is under.
 *
 * @param {Row[]} rows
 * @param {string} file
 * @returns {Row | null}
 */
export function rowFor(rows, file) {
  const own = rows.find((r) => r.path === file);
  if (own) return own;
  const dirs = rows.filter((r) => r.path.endsWith('/') && file.startsWith(r.path));
  return dirs.sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

/**
 * Whether a Mac may read a file, by the table now and the table at the base.
 * `before` is null when the base had no table.
 *
 * @param {{ before: Row[] | null, after: Row[], file: string }} o
 * @returns {{ file: string, mac: boolean, why: string }}
 */
export function macReads({ before, after, file }) {
  if (!file.startsWith('install/')) return { file, mac: true, why: 'it is not under install/, and the rest of what this workflow runs for is what its Mac jobs run' };
  const now = rowFor(after, file);
  if (!now) return { file, mac: true, why: `it has no row in ${TABLE}, so a Mac may read it` };
  if (now.mac) return { file, mac: true, why: `a Mac reads it. ${now.why}` };
  if (!before) return { file, mac: true, why: `${TABLE} says no Mac reads it, and the base of this change has no such table to agree` };
  const was = rowFor(before, file);
  if (!was) return { file, mac: true, why: `${TABLE} says no Mac reads it, and at the base of this change it had no row` };
  if (was.mac) return { file, mac: true, why: `${TABLE} says no Mac reads it, and at the base of this change it said a Mac does` };
  return { file, mac: false, why: `no Mac reads it. ${now.why}` };
}

/**
 * The table as a commit had it, or null when that commit has none.
 *
 * @param {string} commit
 * @param {string} cwd
 * @returns {Row[] | null}
 */
function tableAt(commit, cwd) {
  // Whether the commit holds the file is asked first, so that "it has none"
  // and "git could not say" are different answers: the second throws.
  const listed = execFileSync('git', ['ls-tree', '--name-only', commit, '--', TABLE], { cwd, encoding: 'utf8' }).trim();
  if (!listed) return null;
  return parseTable(execFileSync('git', ['show', `${commit}:${TABLE}`], { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const only = args[0] === '--macs';
  const [base, ...files] = only ? args.slice(1) : args;
  if (!base || !files.length) {
    console.error('usage: mac-reads.mjs [--macs] <base> <file>...');
    process.exit(2);
  }
  let found;
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const after = parseTable(readFileSync(new URL(`../${TABLE}`, import.meta.url), 'utf8'));
    const before = tableAt(base, root);
    found = files.map((file) => macReads({ before, after, file }));
  } catch (err) {
    console.error(`mac-reads: ${/** @type {Error} */ (err).message}`);
    process.exit(2);
  }
  for (const f of found) {
    if (!only) console.log(`${f.file}: ${f.why}`);
    else if (f.mac) console.log(f.file);
  }
  process.exit(found.some((f) => f.mac) ? 1 : 0);
}
