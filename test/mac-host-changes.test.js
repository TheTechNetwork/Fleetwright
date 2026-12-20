// Whether a change to mac-host.yml's paths asks for a Mac: not when every
// line that changed is a comment or blank, and not for a file no Mac reads.
//
// mac-host.yml installs the host for real on GitHub macOS runners, the scarce
// kind, on any change to its paths. #1952 changed one `# renovate:` comment
// line in install/install.sh and waited hours for a Mac to prove an installer
// that could not have behaved differently. Asked for in so many words: "skip
// Mac tests for comment-only changes". The `changes` job answers with
// scripts/comment-only.mjs; the three jobs after it read the answer.
//
// AND #2190 changed install/fleetwright-vm-join, which a Linux machine runs at
// its first boot, and was never given any of the three Macs it asked for.
// scripts/mac-reads.json says, for every file under install/, whether a Mac
// reads it and why; `changes` leaves out the ones no Mac reads before it
// asks about comments. The table is held to the directory here, so a new
// file has to be given a row, and until it has one it is a Mac's.
//
// Both halves are run here rather than read: the job's shell, taken out of
// the workflow as written, against a throwaway repository holding the real
// workflow, the real installer and the real comment reader, with `gh`
// standing in for the one API call; and every other job's `if:`, evaluated
// for the answers `changes` can give (test/helpers/job-if.js).
//
//   node --test test/mac-host-changes.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';

import { jobRuns } from './helpers/job-if.js';
import { codeLines, languageOf } from '../scripts/comment-only.mjs';
import { TABLE, parseTable, rowFor } from '../scripts/mac-reads.mjs';

const ROOT = new URL('..', import.meta.url);
const read = (/** @type {string} */ f) => readFileSync(new URL(f, ROOT), 'utf8');
const TEXT = read('.github/workflows/mac-host.yml');
const WORKFLOW = /** @type {any} */ (load(TEXT));
const STEP = WORKFLOW.jobs.changes?.steps?.find((/** @type {any} */ s) => s.id === 'what');

// ── the jobs that read the answer ────────────────────────────────────────────

test('every job but changes is skipped when changes says only comments changed, and runs on any other answer', () => {
  const jobs = Object.keys(WORKFLOW.jobs).filter((j) => j !== 'changes');
  const macs = jobs.filter((j) => /^(macos|xcode)-/.test(String(WORKFLOW.jobs[j]['runs-on'])));
  assert.ok(macs.length >= 2, `the workflow's macOS jobs are ${macs.join(', ')}`);
  for (const name of jobs) {
    const job = WORKFLOW.jobs[name];
    const runs = (/** @type {string} */ code, /** @type {string} */ result = 'success', cancelled = false) =>
      jobRuns(job, { github: { event_name: 'pull_request', ref: 'refs/pull/1/merge' }, needs: { changes: { result, outputs: { code } } }, cancelled });
    assert.ok([job.needs ?? []].flat().includes('changes'), `${name} does not wait for changes`);
    // THE OWNER'S ASK: nothing but comments changed, so no Mac is asked for.
    assert.equal(runs('false'), false, `${name} runs when only comments changed`);
    assert.equal(runs('true'), true, `${name} does not run when code changed`);
    // A `changes` that failed answered nothing, and every run ran the Macs
    // before it existed, so doubt runs them.
    assert.equal(runs('', 'failure'), true, `${name} is skipped when changes failed`);
    assert.equal(runs('true', 'success', true), false, `${name} runs in a cancelled run`);
  }
  // Nothing to install without the releases.
  const phone = WORKFLOW.jobs['phone-path'];
  assert.equal(jobRuns(phone, {
    github: { event_name: 'push', ref: 'refs/heads/main' },
    needs: { changes: { outputs: { code: 'true' } }, 'phone-path-releases': { result: 'failure' } },
  }), false, 'phone-path runs without its releases');
});

test('the paths changes reads are the paths the workflow runs for', () => {
  // A path the case leaves out is a file whose code change could never run a
  // Mac on a push that also changed comments elsewhere; one it adds is a file
  // the workflow does not run for.
  const on = WORKFLOW.on ?? WORKFLOW[/** @type {any} */ (true)];
  assert.deepEqual(on.push.paths, on.pull_request.paths, 'push and pull_request run for different paths');
  assert.ok(STEP, 'mac-host.yml has no `changes` job with a `what` step');
  const block = /case "\$f" in\n([\s\S]*?)\n\s*\*\) continue ;;/.exec(STEP.run)?.[1] ?? '';
  const patterns = [...block.matchAll(/^\s*([^\s)]+)\) ;;$/gm)].flatMap((m) => m[1].split('|'));
  assert.deepEqual(patterns.sort(), on.push.paths.map((/** @type {string} */ p) => p.replace(/\/\*\*$/, '/*')).sort());
});

test('every file in the paths today is read by the comment reader, or named as one it does not read', () => {
  // A construct the reader cannot follow makes its file "code" on every
  // change, which is safe and quietly ends the skip for that file. The ones
  // the ask was about are held to being read.
  const files = execFileSync('git', ['ls-files', '-z', 'install', 'bin', 'src', 'tools', '.github/workflows/mac-host.yml'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const on = WORKFLOW.on ?? WORKFLOW[/** @type {any} */ (true)];
  const mine = on.push.paths.map((/** @type {string} */ p) => p.replace(/\/\*\*$/, '/'));
  const inPaths = files.filter((f) => mine.some((/** @type {string} */ p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
  /** @type {string[]} */
  const readable = [];
  for (const f of inPaths) {
    const text = read(f);
    const lang = languageOf(f, text);
    if (!lang) continue;
    assert.doesNotThrow(() => codeLines(text, lang), `${f} (${lang})`);
    readable.push(f);
  }
  for (const f of ['install/install.sh', 'install/bootstrap.sh', 'install/uninstall.sh', 'install/fleetwright-migrate', 'install/fleetwright-confirm',
    'bin/fleetwright', 'src/core/update.js', 'src/adapters/http.js', 'tools/build-host-package.mjs', '.github/workflows/mac-host.yml']) {
    assert.ok(readable.includes(f), `${f} is not read as a language`);
  }
});

// ── which Macs are asked for ─────────────────────────────────────────────────

test('the Mac jobs are on different macOS, one job each, and each says and prints which', () => {
  // WHAT WENT WRONG ONCE: both jobs were moved to `xcode-27`, which was dropped
  // less often and was written up as the same macOS with a newer Xcode. It
  // was macOS 27 where `macos-26` is macOS 26, so for one commit nothing in CI
  // installed on macOS 26, and no check said so. An image's name is GitHub's
  // and a job's `MACOS` is ours; the job holds the second to `sw_vers` on the
  // runner, which is the only place that can, and this holds the jobs to
  // each other.
  /** @type {Array<[string, any]>} */
  const macs = Object.entries(WORKFLOW.jobs).filter(([, j]) => /^(macos|xcode)-/.test(String(j['runs-on'])));
  const on = macs.map(([name, j]) => `${name} on ${j['runs-on']}`).join(', ');
  assert.equal(new Set(macs.map(([, j]) => j['runs-on'])).size, macs.length, `two Mac jobs share an image (${on}), so one macOS is proved twice and another not at all`);
  for (const [name, j] of macs) {
    assert.match(String(j.env?.MACOS ?? ''), /^\d+$/, `${name} does not say which macOS it is for (env MACOS)`);
    // So a log always says which macOS its steps ran on.
    assert.ok(j.steps.some((/** @type {any} */ s) => /^\s*sw_vers$/m.test(String(s.run ?? ''))), `${name} does not print sw_vers, so its log does not say which macOS it proved`);
  }
  const systems = macs.map(([, j]) => j.env.MACOS);
  assert.equal(new Set(systems).size, systems.length, `two Mac jobs are for the same macOS (${systems.join(', ')}): ${on}`);
});

// ── the files no Mac reads ───────────────────────────────────────────────────

test('every file under install/ has a row saying whether a Mac reads it, and every row has a file', () => {
  // THE DEFAULT IS A MAC'S: a file with no row runs the Macs. This is what
  // makes somebody write the row, with the reason, when the file is added,
  // instead of the table quietly covering less of the directory every month.
  const rows = parseTable(read(TABLE));
  const files = execFileSync('git', ['ls-files', '-z', 'install'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 40, `git lists ${files.length} files under install/`);
  for (const f of files) {
    assert.ok(rowFor(rows, f), `${f} has no row in ${TABLE}. Trace whether a Mac reads it (install.sh, bootstrap.sh, uninstall.sh, the updater, the watchdog) and add { path, mac, why }; until then a change to it asks for the Macs`);
  }
  // A row for a file that is gone is a reason nobody can check any more.
  for (const row of rows) {
    const has = row.path.endsWith('/') ? files.some((f) => f.startsWith(row.path)) : files.includes(row.path);
    assert.ok(has, `${TABLE} has a row for ${row.path}, and no such file is tracked`);
  }
  // A directory row decides for files nobody has looked at yet, so each one
  // is named here with the reason it may: one is copied whole by the
  // installer on every platform, so it can only run the Macs; the other is
  // written by scripts/build-pve-edge.mjs, by the dozen.
  assert.deepEqual(rows.filter((r) => r.path.endsWith('/')).map((r) => [r.path, r.mac]), [['install/profiles/', true], ['install/pve-edge/', false]]);
});

test('what a Mac job runs out of install/ is never a file the table says no Mac reads', () => {
  // The other direction, from the workflow itself: a row flipped by mistake
  // for the installer would skip every Mac for the installer.
  const rows = parseTable(read(TABLE));
  const macs = Object.values(WORKFLOW.jobs).filter((/** @type {any} */ j) => /^(macos|xcode)-/.test(String(j['runs-on'])));
  const named = new Set(macs.flatMap((/** @type {any} */ j) => j.steps.flatMap((/** @type {any} */ s) =>
    String(s.run ?? '').split('\n').filter((l) => !/^\s*#/.test(l)).flatMap((l) => l.match(/\binstall\/[\w@.-]+/g) ?? []))));
  assert.deepEqual([...named].sort(), ['install/bootstrap.sh', 'install/install.sh', 'install/uninstall.sh']);
  for (const f of named) assert.equal(rowFor(rows, f)?.mac, true, `${f} is run by a Mac job, and ${TABLE} does not say a Mac reads it`);
});

test('the table takes rows for install/ alone, each with its reason, and refuses anything else', () => {
  const row = { path: 'install/x.service', mac: false, why: 'a systemd unit' };
  assert.deepEqual(parseTable(JSON.stringify([row])), [row]);
  for (const [what, bad] of /** @type {Array<[string, any]>} */ ([
    // Everything else in the workflow's paths is what the Mac jobs run.
    ['a file outside install/', [{ ...row, path: 'bin/fleetwright' }]],
    ['no reason', [{ ...row, why: ' ' }]],
    ['a guess instead of yes or no', [{ ...row, mac: 'linux' }]],
    ['two rows for one file', [row, { ...row, mac: true }]],
    ['not a list', { 'install/x.service': false }],
  ])) assert.throws(() => parseTable(JSON.stringify(bad)), /scripts\/mac-reads\.json/, what);
});

// ── the job's shell ──────────────────────────────────────────────────────────

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];

const FIXTURE_SH = [
  '#!/bin/sh',
  '# What this script is for.',
  'set -eu',
  'cat > /tmp/written <<\'EOF\'',
  '# a line of the file this writes',
  'EOF',
  'echo one \\',
  '  two',
  'echo done',
  '',
].join('\n');

const FIXTURE_JS = [
  '// What this module is for.',
  '/* A block comment',
  ' * on two lines. */',
  'export function f() {',
  '  return `a',
  '// a line of the text this returns',
  'b`;',
  '}',
  '',
].join('\n');

/**
 * A repository with the real workflow, installer and comment reader, and
 * small files for the constructs they do not happen to hold, at one commit
 * on main; then `change` is committed on top and the step is run as `event`.
 * For a push, `green` is the last commit the workflow passed on; for a pull
 * request, the change is on a branch and main is its base.
 *
 * @param {object} o
 * @param {(git: (...a: string[]) => string, write: (f: string, s: string) => void) => void} o.change
 * @param {'push' | 'pull_request' | 'workflow_dispatch' | 'schedule'} [o.event]
 * @param {'first' | 'head~1' | 'none' | 'unanswered' | ((git: (...a: string[]) => string) => string)} [o.green]
 * @param {boolean} [o.table]  false for a base from before scripts/mac-reads.json existed: the change brings it
 */
function decide({ change, event = 'push', green = 'first', table = true }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-host-changes-'));
  try {
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (/** @type {string[]} */ ...a) => execFileSync('git', [...GIT, ...a], { cwd: repo, encoding: 'utf8' }).trim();
    const write = (/** @type {string} */ f, /** @type {string} */ s) => {
      mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      writeFileSync(path.join(repo, f), s);
    };
    git('init', '-q', '-b', 'main');
    for (const f of ['.github/workflows/mac-host.yml', 'scripts/comment-only.mjs', 'scripts/mac-reads.mjs', 'install/install.sh', 'install/fleetwright-vm-join']) write(f, read(f));
    if (table) write(TABLE, read(TABLE));
    write('install/fixture.sh', FIXTURE_SH);
    write('src/core/update.js', FIXTURE_JS);
    write('bin/fleetwright', `#!/usr/bin/env node\n// The CLI.\nconsole.log('hi');\n`);
    write('install/fleetwright.plist', '<plist>\n<!-- a comment -->\n</plist>\n');
    write('docs/ci.md', 'ci\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    const first = git('rev-parse', 'HEAD');
    if (event === 'pull_request') {
      // `origin` is the repository itself: all the step asks of it is main.
      git('remote', 'add', 'origin', repo);
      git('checkout', '-q', '-b', 'topic');
    }
    change(git, write);
    const head = git('rev-parse', 'HEAD');

    // `gh` as the one call answers: the head of the last run that passed.
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    const base = green === 'first' ? first : green === 'head~1' ? git('rev-parse', 'HEAD~1') : green === 'none' || green === 'unanswered' ? '' : green(git);
    writeFileSync(path.join(bin, 'gh'), green === 'unanswered' ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho '${base}'\n`);
    chmodSync(path.join(bin, 'gh'), 0o755);

    const out = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    writeFileSync(out, '');
    writeFileSync(summary, '');
    writeFileSync(path.join(dir, 'step.sh'), STEP.run);
    // The shell GitHub runs a `run:` step under, with this Node first on PATH
    // where setup-node puts the workflow's.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', path.join(dir, 'step.sh')], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
        HOME: dir,
        EVENT: event,
        BASE_REF: event === 'pull_request' ? 'main' : '',
        GH_TOKEN: 'dummy',
        REPO: 'owner/repo',
        HEAD_SHA: head,
        GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/mac-host.yml@refs/heads/main',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(r.status, 0, `the step failed:\n${r.stdout}\n${r.stderr}`);
    const code = readFileSync(out, 'utf8').match(/^code=(.*)$/m)?.[1];
    return { code, summary: readFileSync(summary, 'utf8'), log: r.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One commit replacing `from` with `to` in a file, where `from` must be.
 * @param {string} f @param {string} from @param {string} to
 */
const edit = (f, from, to) =>
  (/** @type {(...a: string[]) => string} */ git, /** @type {(f: string, s: string) => void} */ write) => {
    const repo = git('rev-parse', '--show-toplevel');
    const was = readFileSync(path.join(repo, f), 'utf8');
    assert.ok(was.includes(from), `${f} does not hold ${JSON.stringify(from)}`);
    write(f, was.replace(from, to));
    git('commit', '-qam', f);
  };

/**
 * One commit changing the first line of a real file that `find` picks. The
 * real installer and workflow move under these cases (#1952 rewrote the very
 * `# renovate:` line the first case changes), so a case names the KIND of
 * line it changes, never its wording.
 *
 * @param {string} f
 * @param {(lines: string[]) => number} find  the line's index, or -1
 * @param {(line: string, next: string) => string} to  its replacement, which may add lines after it
 */
const editLine = (f, find, to) =>
  (/** @type {(...a: string[]) => string} */ git, /** @type {(f: string, s: string) => void} */ write) => {
    const lines = readFileSync(path.join(git('rev-parse', '--show-toplevel'), f), 'utf8').split('\n');
    const i = find(lines);
    assert.ok(i >= 0, `${f} has no line of the kind this case changes`);
    const changed = to(lines[i], lines[i + 1] ?? '');
    assert.notEqual(changed, lines[i]);
    lines[i] = changed;
    write(f, lines.join('\n'));
    git('commit', '-qam', f);
  };
/** The first line `re` matches. @param {RegExp} re */
const first = (re) => (/** @type {string[]} */ lines) => lines.findIndex((l) => re.test(l));
/** The first line `re` matches inside the block scalar that opens on the first line `opener` matches. @param {RegExp} opener @param {RegExp} re */
const inBlock = (opener, re) => (/** @type {string[]} */ lines) => {
  const at = lines.findIndex((l) => opener.test(l));
  const indent = (/** @type {string} */ l) => l.length - l.trimStart().length;
  for (let i = at + 1; at >= 0 && i < lines.length && (lines[i].trim() === '' || indent(lines[i]) > indent(lines[at])); i++) {
    if (re.test(lines[i])) return i;
  }
  return -1;
};
/** One character different: the last. @param {string} l */
const oneChar = (l) => l.slice(0, -1) + (l.endsWith('x') ? 'y' : 'x');

/** One commit giving a file's row in the table a different answer. @param {string} file @param {boolean} mac */
const reclassify = (file, mac) =>
  (/** @type {(...a: string[]) => string} */ git, /** @type {(f: string, s: string) => void} */ write) => {
    const rows = JSON.parse(read(TABLE)).filter((/** @type {any} */ r) => r.path !== file);
    write(TABLE, JSON.stringify([...rows, { path: file, mac, why: 'said by the change under test' }]));
    git('add', '-A');
    git('commit', '-qm', `${file} in the table`);
  };
/** One commit adding a line of code to the script a Linux machine runs at its first boot. */
const vmJoin = editLine('install/fleetwright-vm-join', first(/^set -[a-z]/), (l) => `${l}\n: a line of code`);

/**
 * Each case, the answer, and for a "false" which of the two reasons the
 * summary gives: only comments changed (the default), no Mac reads the files,
 * or both.
 * @type {Array<[string, Parameters<typeof decide>[0], 'true' | 'false', ('no Mac' | 'both')?]>}
 */
const CASES = [
  // THE ONE THAT WAS NEVER GIVEN A MAC: #2190, whose files were these seven.
  ['install/fleetwright-vm-join with docs, a script and a test, as #2190 changed it', {
    event: 'pull_request',
    change: (git, write) => {
      for (const f of ['docs/ci.md', 'docs/hypervisors.md', 'docs/proxmox.md', 'docs/security.md', 'scripts/lasting-smoke.mjs', 'test/lasting-host.test.js']) write(f, 'changed\n');
      git('add', '-A');
      vmJoin(git, write);
    },
  }, 'false', 'no Mac'],
  ['a file no Mac reads and a code line in install.sh', {
    change: (git, write) => {
      vmJoin(git, write);
      editLine('install/install.sh', first(/^set -[a-z]/), (l) => l.replace(/^set -/, 'set -x'))(git, write);
    },
  }, 'true'],
  ['a file no Mac reads and a comment in install.sh', {
    change: (git, write) => {
      vmJoin(git, write);
      editLine('install/install.sh', first(/^# renovate: /), oneChar)(git, write);
    },
  }, 'false', 'both'],
  // Generated by the dozen, so the directory has the row and a new one is covered.
  ['a new file among the generated Proxmox configurations', {
    change: (git, write) => { write('install/pve-edge/edge-o9c9.xml', '<opnsense/>\n'); git('add', '-A'); git('commit', '-qm', 'add'); },
  }, 'false', 'no Mac'],
  // THE TABLE HAS TO HAVE SAID SO AT THE BASE TOO, or a change could move a
  // file out of the Macs' sight and edit it in one go.
  ['a file moved to "no Mac reads it" by the change that edits it', {
    change: (git, write) => {
      reclassify('install/fleetwright.plist', false)(git, write);
      edit('install/fleetwright.plist', '<!-- a comment -->', '<key>RunAtLoad</key>')(git, write);
    },
  }, 'true'],
  ['a file added together with its row', {
    change: (git, write) => {
      write('install/fleetwright-new.service', '[Unit]\n');
      reclassify('install/fleetwright-new.service', false)(git, write);
    },
  }, 'true'],
  // This is the change that brings the table: nothing before it agreed.
  ['a file no Mac reads, compared with a commit from before the table', {
    table: false,
    change: (git, write) => { write(TABLE, read(TABLE)); git('add', '-A'); vmJoin(git, write); },
  }, 'true'],
  ['a file no Mac reads when the table cannot be read', {
    change: (git, write) => { write(TABLE, '[{ "path": '); git('add', '-A'); vmJoin(git, write); },
  }, 'true'],

  // THE ONE THAT WAITED HOURS: #1952, one `# renovate:` comment in the installer.
  ['a `# renovate:` comment in install.sh, as #1952 changed it',
    { change: editLine('install/install.sh', first(/^# renovate: /), oneChar) }, 'false'],
  ['a code line in install.sh', { change: editLine('install/install.sh', first(/^set -[a-z]/), (l) => l.replace(/^set -/, 'set -x')) }, 'true'],
  ['a comment added to a shell script', { change: edit('install/fixture.sh', 'set -eu\n', '# And why it stops on an error.\nset -eu\n') }, 'false'],
  // Line one's `#!` picks what runs the file.
  ['the shebang', { change: edit('install/fixture.sh', '#!/bin/sh\n', '#!/bin/bash\n') }, 'true'],
  // Data, written into a file, that happens to start with `#`.
  ['a `#` line inside a heredoc', { change: edit('install/fixture.sh', '# a line of the file this writes', '# another line of the file this writes') }, 'true'],
  // After a `\`, the next line goes on with the command, and a `#` line put
  // between them ends it there.
  ['a `#` line after a continued line', { change: edit('install/fixture.sh', 'echo one \\\n', 'echo one \\\n# now two commands\n') }, 'true'],
  ['a `//` comment in JavaScript', { change: edit('src/core/update.js', '// What this module is for.', '// What this module does.') }, 'false'],
  ['a code line in JavaScript', { change: edit('src/core/update.js', 'export function f() {', 'export function g() {') }, 'true'],
  ['the inside of a `/* */` block', { change: edit('src/core/update.js', ' * on two lines. */', ' * on two lines, edited. */') }, 'false'],
  // Each added line is a comment, and the code between them is gone.
  ['`/*` and `*/` put around code', {
    change: (git, write) => {
      const repo = git('rev-parse', '--show-toplevel');
      write('src/core/update.js', readFileSync(path.join(repo, 'src/core/update.js'), 'utf8').replace('export function f() {\n', '/*\nexport function f() {\n').replace(/\}\n$/, '}\n*/\n'));
      git('commit', '-qam', 'commented out');
    },
  }, 'true'],
  ['a `//` line inside a template literal', { change: edit('src/core/update.js', '// a line of the text this returns', '// a line of the text') }, 'true'],
  ['a `//` comment in a script found by its node shebang', { change: edit('bin/fleetwright', '// The CLI.', '// The command line.') }, 'false'],
  ['a comment of this workflow', { change: editLine('.github/workflows/mac-host.yml', first(/^# \S/), oneChar) }, 'false'],
  ['a comment in one of this workflow\'s run: scripts', {
    change: editLine('.github/workflows/mac-host.yml', inBlock(/^\s*(- )?run: \|$/, /^\s*# \S/), oneChar),
  }, 'false'],
  ['a setting of this workflow', { change: editLine('.github/workflows/mac-host.yml', first(/^\s+timeout-minutes: \d+$/), (l) => l.replace(/\d+$/, (n) => String(Number(n) + 1))) }, 'true'],
  ['a `#` line inside a heredoc in one of this workflow\'s run: scripts', {
    change: editLine('.github/workflows/mac-host.yml', first(/<<'\w+'/), (l, next) => `${l}\n${/^\s*/.exec(next)?.[0]}# not part of the script`),
  }, 'true'],
  ['an added file', { change: (git, write) => { write('install/new.sh', '# only a comment\n'); git('add', '-A'); git('commit', '-qm', 'add'); } }, 'true'],
  ['a deleted file', { change: (git) => { git('rm', '-q', 'install/fixture.sh'); git('commit', '-qm', 'rm'); } }, 'true'],
  ['a file made executable', { change: (git) => { git('update-index', '--chmod=+x', 'install/fixture.sh'); git('commit', '-qm', 'chmod'); } }, 'true'],
  ['a comment in a file of a language it does not read', { change: edit('install/fleetwright.plist', '<!-- a comment -->', '<!-- another -->') }, 'true'],
  // The paths would not start the workflow for this; if it ran, it ran for
  // a reason nobody wrote down, and it runs.
  ['only a file outside the paths', { change: edit('docs/ci.md', 'ci\n', 'ci, again\n') }, 'true'],
  // Docs since the last green run reach no Mac, so they do not widen it.
  ['a comment in install.sh and a file outside the paths', {
    change: (git, write) => {
      edit('docs/ci.md', 'ci\n', 'ci, again\n')(git, write);
      edit('install/fixture.sh', '# What this script is for.', '# What it is for.')(git, write);
    },
  }, 'false'],
  // A PUSH IS COMPARED WITH THE LAST RUN THAT PASSED. A code change whose
  // run never passed (dropped as pending, or red) is still in the diff of a
  // comment-only push after it.
  ['a comment pushed after a code change that never passed', {
    change: (git, write) => {
      edit('install/fixture.sh', 'echo done', 'echo finished')(git, write);
      edit('install/fixture.sh', '# What this script is for.', '# What it is for.')(git, write);
    },
  }, 'true'],
  ['a comment pushed after a code change that passed', {
    green: 'head~1',
    change: (git, write) => {
      edit('install/fixture.sh', 'echo done', 'echo finished')(git, write);
      edit('install/fixture.sh', '# What this script is for.', '# What it is for.')(git, write);
    },
  }, 'false'],
  // Every doubt runs the Macs.
  ['a push when no run has passed yet', { green: 'none', change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.') }, 'true'],
  ['a push when the API does not answer', { green: 'unanswered', change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.') }, 'true'],
  ['a push whose last green commit is not in its history', {
    change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.'),
    // A force push: what passed is on no branch this commit grew from.
    green: (git) => git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'rewritten'),
  }, 'true'],
  // A pull request is compared with its merge base.
  ['a pull request of a comment', { event: 'pull_request', change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.') }, 'false'],
  ['a pull request of code', { event: 'pull_request', change: edit('install/fixture.sh', 'echo done', 'echo finished') }, 'true'],
  // Compared with nothing: everything, as before.
  ['a manual run', { event: 'workflow_dispatch', change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.') }, 'true'],
  ['a scheduled run', { event: 'schedule', change: edit('install/fixture.sh', '# What this script is for.', '# What it is for.') }, 'true'],
];

for (const [name, setup, want, why] of CASES) {
  test(`changes on ${name}: code=${want}`, () => {
    assert.ok(STEP, 'mac-host.yml has no `changes` job with a `what` step');
    const { code, summary, log } = decide(setup);
    assert.equal(code, want, `${name}\n${log}`);
    // The reason is on the run's summary page, not only in a log.
    if (want === 'false') {
      const [said, notice] = {
        comments: [/^macOS tests skipped: since .+, every line that changed in .+ is a comment or blank, so a Mac would install and run the same code/m,
          /^::notice title=macOS tests skipped::every changed line in .+ is a comment or blank$/m],
        'no Mac': [/^macOS tests skipped: since .+, no Mac reads what changed \(install\/\S+; scripts\/mac-reads\.json has the reason for each\), so a Mac would install and run the same code/m,
          /^::notice title=macOS tests skipped::no Mac reads install\/\S+$/m],
        both: [/^macOS tests skipped: since .+, no Mac reads install\/fleetwright-vm-join \(.+\), and every line that changed in install\/install\.sh is a comment or blank, so a Mac would/m,
          /^::notice title=macOS tests skipped::no Mac reads install\/fleetwright-vm-join, and every changed line in install\/install\.sh is a comment or blank$/m],
      }[why ?? 'comments'];
      assert.match(summary, said, summary);
      assert.match(log, notice, log);
      // And for each file no Mac reads, the row's reason.
      if (why) assert.match(summary, /^- install\/\S+: no Mac reads it\. \S/m, summary);
    } else {
      assert.match(summary, /^The macOS jobs run: /m, summary);
      assert.doesNotMatch(log, /::notice title=macOS tests skipped/, log);
    }
  });
}
