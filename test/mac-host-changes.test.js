// Whether a change to mac-host.yml's paths asks for a Mac: not when every
// line that changed is a comment or blank.
//
// mac-host.yml installs the host for real on GitHub macOS runners, the scarce
// kind, on any change to its paths. #1952 changed one `# renovate:` comment
// line in install/install.sh and waited hours for a Mac to prove an installer
// that could not have behaved differently. Asked for in so many words: "skip
// Mac tests for comment-only changes". The `changes` job answers with
// scripts/comment-only.mjs; the three jobs after it read the answer.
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

const ROOT = new URL('..', import.meta.url);
const read = (/** @type {string} */ f) => readFileSync(new URL(f, ROOT), 'utf8');
const TEXT = read('.github/workflows/mac-host.yml');
const WORKFLOW = /** @type {any} */ (load(TEXT));
const STEP = WORKFLOW.jobs.changes?.steps?.find((/** @type {any} */ s) => s.id === 'what');

// ── the jobs that read the answer ────────────────────────────────────────────

test('every job but changes is skipped when changes says only comments changed, and runs on any other answer', () => {
  const jobs = Object.keys(WORKFLOW.jobs).filter((j) => j !== 'changes');
  const macs = jobs.filter((j) => String(WORKFLOW.jobs[j]['runs-on']).startsWith('macos'));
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
 */
function decide({ change, event = 'push', green = 'first' }) {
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
    for (const f of ['.github/workflows/mac-host.yml', 'scripts/comment-only.mjs', 'install/install.sh']) write(f, read(f));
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

/** @type {Array<[string, Parameters<typeof decide>[0], 'true' | 'false']>} */
const CASES = [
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

for (const [name, setup, want] of CASES) {
  test(`changes on ${name}: code=${want}`, () => {
    assert.ok(STEP, 'mac-host.yml has no `changes` job with a `what` step');
    const { code, summary, log } = decide(setup);
    assert.equal(code, want, `${name}\n${log}`);
    // The reason is on the run's summary page, not only in a log.
    if (want === 'false') {
      assert.match(summary, /^macOS tests skipped: since .+, every line that changed in .+ is a comment or blank/m, summary);
      assert.match(log, /^::notice title=macOS tests skipped::every changed line in .+ is a comment or blank$/m, log);
    } else {
      assert.match(summary, /^The macOS jobs run: /m, summary);
      assert.doesNotMatch(log, /::notice title=macOS tests skipped/, log);
    }
  });
}
