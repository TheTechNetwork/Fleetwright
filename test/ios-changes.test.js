// What a change to the iOS workflow's paths runs: every test or only the
// parity table's readers, and whether a push to main uploads to TestFlight.
//
// ios.yml's push filter has to name paths outside apps/ios (the parity table,
// the workflow, the scripts its jobs run), or a change to them never runs the
// tests that guard them (#367, #1485). None of them is in the binary, so a
// push of only those built, signed and uploaded the app testers already had,
// spent a build number on it, and ran every test on the iPhone Duo. Asked for
// in so many words: "run tests but skip TestFlight". The `changes` job answers
// what changed; `build` and `testflight` read its answer.
//
// Both halves are run here rather than read: the job's shell, taken out of
// the workflow as written, against a throwaway repository with `gh` standing
// in for the one API call; and testflight's `if:`, evaluated for each event
// that can reach it. Which test classes the narrowed run names is held to the
// Swift sources in test/parity-fixtures.test.js, beside the table.
//
//   node --test test/ios-changes.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';

import { jobRuns } from './helpers/job-if.js';

const TEXT = readFileSync(new URL('../.github/workflows/ios.yml', import.meta.url), 'utf8');
const WORKFLOW = /** @type {any} */ (load(TEXT));
const STEP = WORKFLOW.jobs.changes?.steps?.find((/** @type {any} */ s) => s.id === 'what');

/**
 * testflight's `if:`, evaluated as GitHub would for one run (test/helpers/job-if.js).
 *
 * @param {{ event: string, ref?: string, build?: string, changes?: string, app?: string, cancelled?: boolean }} run
 */
function testflightRuns({ event, ref = 'refs/heads/main', build = 'success', changes = 'success', app = 'true', cancelled = false }) {
  return jobRuns(WORKFLOW.jobs.testflight, {
    github: { event_name: event, ref },
    needs: { build: { result: build }, changes: { result: changes, outputs: { app } } },
    cancelled,
  });
}

test('testflight runs on a push that changes the app and not on one that does not', () => {
  // THE OWNER'S ASK. `changes` said the app is the one testers already have.
  assert.equal(testflightRuns({ event: 'push', app: 'false' }), false,
    'a push that changed nothing in the app still builds, signs and uploads to TestFlight');
  assert.equal(testflightRuns({ event: 'push', app: 'true' }), true, 'a push that changed the app does not upload');
  // A `changes` that failed answered nothing, and every push uploaded before
  // it existed, so doubt uploads.
  assert.equal(testflightRuns({ event: 'push', changes: 'failure', app: '' }), true, 'a failed changes job stops the upload');
  // Unchanged: a release and a manual run upload.
  assert.equal(testflightRuns({ event: 'release', ref: 'refs/tags/v1.0.0' }), true, 'a published release no longer uploads');
  assert.equal(testflightRuns({ event: 'workflow_dispatch' }), true, 'a manual run no longer uploads');
  // Unchanged: a pull request never uploads, and nothing uploads past a red
  // build or a cancelled run.
  assert.equal(testflightRuns({ event: 'pull_request', ref: 'refs/pull/1/merge' }), false, 'a pull request uploads');
  assert.equal(testflightRuns({ event: 'push', build: 'failure' }), false, 'a red build uploads');
  assert.equal(testflightRuns({ event: 'push', cancelled: true }), false, 'a cancelled run uploads');
});

test('the scripts changes counts as the build are the ones the jobs run', () => {
  // A change to one of them runs every test, as a change to the workflow
  // does. A script a run: line names and this case does not would narrow a
  // run to the table's readers while the script it changed went unexercised.
  const scripts = [...new Set([...TEXT.matchAll(/^\s+run: (?:\.\.\/\.\.\/|\.\/)?(scripts\/[a-z0-9-]+\.sh)\b/gm)].map((m) => m[1]))];
  assert.ok(scripts.length >= 3, `the run: lines name ${scripts.join(', ')}`);
  for (const script of scripts) assert.ok(STEP?.run.includes(script), `changes does not count ${script} as the build`);
});

// ── the job's shell ──────────────────────────────────────────────────────────

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];

/**
 * A repository with an app, the parity table, the workflow and a script, at
 * one commit on main; then `change` is committed on top and the step is run
 * as `event`. For a push, `green` is the last commit the workflow passed on;
 * for a pull request, the change is on a branch and main is its base.
 *
 * @param {object} o
 * @param {(git: (...a: string[]) => string, write: (f: string, s: string) => void) => void} o.change
 * @param {'push' | 'pull_request' | 'release'} [o.event]
 * @param {'first' | 'none' | 'unanswered' | ((git: (...a: string[]) => string) => string)} [o.green]
 */
function decide({ change, event = 'push', green = 'first' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ios-changes-'));
  try {
    const repo = path.join(dir, 'repo');
    mkdirSync(repo);
    const git = (/** @type {string[]} */ ...a) => execFileSync('git', [...GIT, ...a], { cwd: repo, encoding: 'utf8' }).trim();
    const write = (/** @type {string} */ f, /** @type {string} */ s) => {
      mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      writeFileSync(path.join(repo, f), s);
    };
    git('init', '-q', '-b', 'main');
    write('apps/ios/Fleetwright/App.swift', 'struct App {}\n');
    write('apps/ios/Fleetwright/Extra.swift', 'struct Extra {}\n');
    write('apps/ios/README.md', 'the app\n');
    write('test/fixtures/parity/plural.json', '[]\n');
    write('.github/workflows/ios.yml', 'name: iOS\n');
    write('scripts/select-xcode.sh', '#!/bin/sh\n');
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
    const base = green === 'first' ? first : green === 'none' || green === 'unanswered' ? '' : green(git);
    writeFileSync(path.join(bin, 'gh'), green === 'unanswered' ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho '${base}'\n`);
    chmodSync(path.join(bin, 'gh'), 0o755);

    const out = path.join(dir, 'output');
    const summary = path.join(dir, 'summary');
    writeFileSync(out, '');
    writeFileSync(summary, '');
    writeFileSync(path.join(dir, 'step.sh'), STEP.run);
    // The shell GitHub runs a `run:` step under.
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', path.join(dir, 'step.sh')], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        EVENT: event,
        BASE_REF: event === 'pull_request' ? 'main' : '',
        GH_TOKEN: 'dummy',
        REPO: 'owner/repo',
        HEAD_SHA: head,
        GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/ios.yml@refs/heads/main',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(r.status, 0, `the step failed:\n${r.stdout}\n${r.stderr}`);
    const output = readFileSync(out, 'utf8');
    const get = (/** @type {string} */ k) => output.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1];
    return { app: get('app'), tests: get('tests'), shots: get('shots'), summary: readFileSync(summary, 'utf8'), log: r.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One commit changing one file. @param {string} f @param {string} s */
const edit = (f, s) =>
  (/** @type {(...a: string[]) => string} */ git, /** @type {(f: string, s: string) => void} */ write) => {
    write(f, s);
    git('commit', '-qam', f);
  };

/** @type {Array<[string, Parameters<typeof decide>[0], { app: string, tests: string, shots?: string }]>} */
const CASES = [
  // THE TABLE ALONE: its readers run, on a plain iPhone, and nothing uploads.
  ['a push of only the parity table', { change: edit('test/fixtures/parity/plural.json', '[1]\n') }, { app: 'false', tests: 'parity' }],
  // A docs commit since the last green run reaches neither the app nor its
  // tests, so it does not widen the run.
  ['a push of the parity table and the docs', {
    change: (git, write) => { edit('docs/ci.md', 'ci 2\n')(git, write); edit('test/fixtures/parity/plural.json', '[1]\n')(git, write); },
  }, { app: 'false', tests: 'parity' }],
  // What runs the build is tested in full, and is still not the binary.
  ['a push of the workflow and a script it runs', {
    change: (git, write) => {
      write('.github/workflows/ios.yml', 'name: iOS 2\n');
      write('scripts/select-xcode.sh', '#!/bin/sh\necho\n');
      git('commit', '-qam', 'ci');
    },
  }, { app: 'false', tests: 'all' }],
  ['a push of the parity table and a script', {
    change: (git, write) => {
      write('test/fixtures/parity/plural.json', '[1]\n');
      write('scripts/select-xcode.sh', '#!/bin/sh\necho\n');
      git('commit', '-qam', 'both');
    },
  }, { app: 'false', tests: 'all' }],
  // The push filter's own exclusion.
  ['a push of markdown under apps/ios', { change: edit('apps/ios/README.md', 'the app, again\n') }, { app: 'false', tests: 'all' }],
  ['a push of a Swift file', { change: edit('apps/ios/Fleetwright/App.swift', 'struct App { }\n') }, { app: 'true', tests: 'all' }],
  ['a push of a Swift file and the parity table', {
    change: (git, write) => {
      write('apps/ios/Fleetwright/App.swift', 'struct App { }\n');
      write('test/fixtures/parity/plural.json', '[1]\n');
      git('commit', '-qam', 'both');
    },
  }, { app: 'true', tests: 'all' }],
  ['a push deleting a file from the app', { change: (git) => { git('rm', '-q', 'apps/ios/Fleetwright/Extra.swift'); git('commit', '-qm', 'rm'); } }, { app: 'true', tests: 'all' }],
  ['a push moving a file out of the app', {
    change: (git) => { git('mv', 'apps/ios/Fleetwright/Extra.swift', 'scripts/Extra.swift'); git('commit', '-qm', 'mv'); },
  }, { app: 'true', tests: 'all' }],
  // THE DROPPED PENDING RUN. main's concurrency group replaces a pending run
  // with a newer one, so an app change can be followed straight away by a
  // table-only push whose `before` is the app change. Compared with the last
  // run that PASSED, the app change is still in the diff.
  ['a push of the table after an app change that never passed', {
    change: (git, write) => {
      edit('apps/ios/Fleetwright/App.swift', 'struct App { let x = 1 }\n')(git, write);
      edit('test/fixtures/parity/plural.json', '[2]\n')(git, write);
    },
  }, { app: 'true', tests: 'all' }],
  // Every doubt runs everything and uploads.
  ['a push when no run has passed yet', { change: edit('test/fixtures/parity/plural.json', '[3]\n'), green: 'none' }, { app: 'true', tests: 'all' }],
  ['a push when the API does not answer', { change: edit('test/fixtures/parity/plural.json', '[4]\n'), green: 'unanswered' }, { app: 'true', tests: 'all' }],
  ['a push whose last green commit is not in its history', {
    change: edit('test/fixtures/parity/plural.json', '[5]\n'),
    // A force push: what passed is on no branch this commit grew from.
    green: (git) => git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'rewritten'),
  }, { app: 'true', tests: 'all' }],
  // A pull request is compared with its merge base, and narrows the same way.
  ['a pull request of only the parity table', { event: 'pull_request', change: edit('test/fixtures/parity/plural.json', '[6]\n') }, { app: 'false', tests: 'parity' }],
  ['a pull request of a Swift file', { event: 'pull_request', change: edit('apps/ios/Fleetwright/App.swift', 'struct App { }\n') }, { app: 'true', tests: 'all', shots: 'false' }],
  // HOW THE STORE SCREENSHOTS ARE TAKEN: the script, and the launch arguments
  // in the app it drives. A pull request of either takes them, so the first
  // run of the change is not a release's.
  ['a pull request of the screenshot script', {
    event: 'pull_request',
    change: (git, write) => { write('scripts/ios-screenshots.sh', '#!/bin/sh\n'); git('add', '-A'); git('commit', '-qm', 'shots'); },
  }, { app: 'false', tests: 'all', shots: 'true' }],
  ['a pull request of the app\'s screenshot launch arguments', {
    event: 'pull_request',
    change: (git, write) => { write('apps/ios/Fleetwright/Screenshots.swift', 'enum Screenshots {}\n'); git('add', '-A'); git('commit', '-qm', 'shots'); },
  }, { app: 'true', tests: 'all', shots: 'true' }],
  // A release is compared with nothing: everything, as before.
  ['a release', { event: 'release', change: edit('test/fixtures/parity/plural.json', '[7]\n') }, { app: 'true', tests: 'all' }],
];

for (const [name, setup, want] of CASES) {
  test(`changes on ${name}: app=${want.app}, tests=${want.tests}`, () => {
    assert.ok(STEP, 'ios.yml has no `changes` job with a `what` step');
    const { app, tests, shots, summary, log } = decide(setup);
    assert.deepEqual({ app, tests, ...(want.shots ? { shots } : {}) }, want, `${name}\n${log}`);
    // The reason is on the run's summary page, not only in a log.
    assert.match(summary, want.tests === 'parity' ? /^Only the tests that read the parity table run/m : /^Every test runs: /m, summary);
    if ((setup.event ?? 'push') === 'push') {
      assert.match(summary, want.app === 'false' ? /^TestFlight skipped: /m : /^TestFlight uploads: /m, summary);
    } else {
      assert.doesNotMatch(summary, /TestFlight/, 'a summary off main talks about an upload that cannot happen');
    }
  });
}

test('the store screenshots are taken on a full release, and on a pull request that changes how', () => {
  // A release takes them for the submission, whatever `changes` said; a pull
  // request only when the script or its launch arguments changed, so the
  // first run of such a change is not the release it would break (0.4.16 and
  // 0.4.17 reached the store with none). Nothing else takes them.
  /** @param {{ event: string, prerelease?: boolean, shots?: string, changes?: string }} run */
  const runs = ({ event, prerelease = false, shots = 'false', changes = 'success' }) => jobRuns(WORKFLOW.jobs.screenshots, {
    github: { event_name: event, ...(event === 'release' ? { event: { release: { prerelease } } } : { event: {} }) },
    needs: { changes: { result: changes, outputs: { shots } } },
  });
  assert.equal(runs({ event: 'release' }), true, 'a full release takes no screenshots');
  assert.equal(runs({ event: 'release', changes: 'failure', shots: '' }), true, 'a failed changes job costs a release its screenshots');
  assert.equal(runs({ event: 'release', prerelease: true, shots: 'true' }), false, 'a prerelease, which has no store page, takes screenshots');
  assert.equal(runs({ event: 'pull_request', shots: 'true' }), true, 'a pull request changing the screenshot script does not take them');
  assert.equal(runs({ event: 'pull_request', shots: 'false' }), false, 'every pull request takes screenshots');
  assert.equal(runs({ event: 'push', shots: 'true' }), false, 'a push to main takes screenshots');
  assert.equal(runs({ event: 'workflow_dispatch', shots: 'true' }), false, 'a manual run takes screenshots');
});
