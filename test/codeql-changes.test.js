// Whether a push to main analyses Swift, the one CodeQL language on a macOS
// runner.
//
// It used to on every push: thirty minutes of a Mac per merge, 61 merges on
// 2026-12-14 and 49 of them with nothing under apps/ios changed, on the day
// GitHub ran out of Macs and cancelled 44 jobs that never started (docs/ci.md,
// "macOS runners are the scarce kind"). Now a push is compared with the last
// commit on main the workflow passed on, and Swift is analysed when apps/ios or
// codeql.yml differs from it, or when anything is in doubt. Every other
// language is still analysed on every push.
//
// The job's shell is run here as written, against a throwaway repository with
// `gh` standing in for the one API call, and the swift job's `if:` is
// evaluated on its answer.
//
//   node --test test/codeql-changes.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { load } from 'js-yaml';

import { jobRuns } from './helpers/job-if.js';

const WORKFLOW = /** @type {any} */ (load(readFileSync(new URL('../.github/workflows/codeql.yml', import.meta.url), 'utf8')));
const STEP = WORKFLOW.jobs.changes?.steps?.find((/** @type {any} */ s) => s.id === 'filter');

const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];

/**
 * A repository with an app, the workflow and the docs at one commit on main;
 * `change` is committed on top and the step is run as `event`. For a push,
 * `green` is the last commit the workflow passed on; for a pull request, the
 * change is on a branch and main is its base.
 *
 * @param {object} o
 * @param {(git: (...a: string[]) => string, write: (f: string, s: string) => void) => void} o.change
 * @param {'push' | 'pull_request' | 'schedule' | 'workflow_dispatch'} [o.event]
 * @param {'first' | 'none' | 'unanswered' | ((git: (...a: string[]) => string) => string)} [o.green]
 */
function decide({ change, event = 'push', green = 'first' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'codeql-changes-'));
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
    write('.github/workflows/codeql.yml', 'name: CodeQL\n');
    write('src/core/x.js', 'export {};\n');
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
        BASE: event === 'pull_request' ? 'main' : '',
        GH_TOKEN: 'dummy',
        REPO: 'owner/repo',
        HEAD_SHA: head,
        GITHUB_WORKFLOW_REF: 'owner/repo/.github/workflows/codeql.yml@refs/heads/main',
        GITHUB_OUTPUT: out,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    assert.equal(r.status, 0, `the step failed:\n${r.stdout}\n${r.stderr}`);
    const outputs = Object.fromEntries([...readFileSync(out, 'utf8').matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
    return { outputs, summary: readFileSync(summary, 'utf8'), log: r.stdout };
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

/** @type {Array<[string, Parameters<typeof decide>[0], string]>} */
const CASES = [
  // THE POINT: a merge that touched no Swift asks for no Mac.
  ['a push of the coordinator and the docs', {
    change: (git, write) => { edit('src/core/x.js', 'export const x = 1;\n')(git, write); edit('docs/ci.md', 'ci 2\n')(git, write); },
  }, 'false'],
  ['a push of a Swift file', { change: edit('apps/ios/Fleetwright/App.swift', 'struct App { }\n') }, 'true'],
  // How Swift is built is this file; a change to it is analysed by the job it changes.
  ['a push of the workflow', { change: edit('.github/workflows/codeql.yml', 'name: CodeQL 2\n') }, 'true'],
  ['a push deleting the app', { change: (git) => { git('rm', '-q', 'apps/ios/Fleetwright/App.swift'); git('commit', '-qm', 'rm'); } }, 'true'],
  // A SWIFT CHANGE WHOSE RUN DID NOT PASS (a Mac GitHub never gave it) is
  // still in the diff of the next push, which touched only the coordinator.
  ['a push of the coordinator after a Swift change that never passed', {
    change: (git, write) => {
      edit('apps/ios/Fleetwright/App.swift', 'struct App { let x = 1 }\n')(git, write);
      edit('src/core/x.js', 'export const y = 1;\n')(git, write);
    },
  }, 'true'],
  // Every doubt analyses.
  ['a push when no run has passed yet', { change: edit('docs/ci.md', 'ci 3\n'), green: 'none' }, 'true'],
  ['a push when the API does not answer', { change: edit('docs/ci.md', 'ci 4\n'), green: 'unanswered' }, 'true'],
  ['a push whose last green commit is not in its history', {
    change: edit('docs/ci.md', 'ci 5\n'),
    // A force push: what passed is on no branch this commit grew from.
    green: (git) => git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-m', 'rewritten'),
  }, 'true'],
  // The weekly run is what finds a new query's alerts in unchanged code.
  ['the weekly schedule', { event: 'schedule', change: edit('docs/ci.md', 'ci 6\n') }, 'true'],
  ['a manual run', { event: 'workflow_dispatch', change: edit('docs/ci.md', 'ci 7\n') }, 'true'],
  // A pull request is answered as before, from its merge base; swift's `if:`
  // keeps it off pull requests whatever this says.
  ['a pull request of a Swift file', { event: 'pull_request', change: edit('apps/ios/Fleetwright/App.swift', 'struct App { }\n') }, 'true'],
  ['a pull request of the docs', { event: 'pull_request', change: edit('docs/ci.md', 'ci 8\n') }, 'false'],
];

for (const [name, setup, want] of CASES) {
  test(`changes on ${name}: swift=${want}`, () => {
    assert.ok(STEP, 'codeql.yml has no `changes` job with a `filter` step');
    const event = setup.event ?? 'push';
    const { outputs, summary, log } = decide(setup);
    assert.equal(outputs.swift, want, `${name}\n${log}`);
    const github = { event_name: event, ref: 'refs/heads/main' };
    assert.equal(jobRuns(WORKFLOW.jobs.swift, { github, needs: { changes: { outputs } } }), want === 'true' && github.event_name !== 'pull_request',
      'the swift job does not follow the answer');
    if (event !== 'pull_request') {
      // Off a pull request every other language is analysed, as before.
      assert.deepEqual([outputs.java, outputs.code, outputs.wf], ['true', 'true', 'true'], log);
      // The reason is on the run's summary page, not only in a log.
      assert.match(summary, want === 'true' ? /^Swift is analysed: /m : /^Swift analysis skipped: /m, summary);
    }
  });
}
