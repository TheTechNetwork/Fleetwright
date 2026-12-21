// The rolling-channel publish step, run: the shell from host-release.yml, under
// `bash -e` as Actions runs it, against a `gh` that answers from a state
// directory (test/helpers/fake-gh-rolling.mjs) and records every write.
//
// It exists for run 50724904447. Its commit was the head of main when it was
// queued and five merges behind by the time its publish step ran; GitHub
// refused the tag move with a 403, the run went red, and the run queued behind
// it published eight minutes later. That had happened eleven times. A run that
// has been overtaken now says so and publishes nothing, and these cases hold
// the line between that and a channel that is really stale, which still fails.
// test/release-rollout.test.js reads the same step for what it must say; this
// is what it does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE = path.join(ROOT, 'test/helpers/fake-gh-rolling.mjs');
const workflow = /** @type {any} */ (load(readFileSync(path.join(ROOT, '.github/workflows/host-release.yml'), 'utf8')));
const step = workflow.jobs['rolling-channel'].steps.find((/** @type {any} */ s) => s.name === 'Publish as the rolling build');

const sha = (/** @type {string} */ c) => c.repeat(40);
const [OLD, MINE, NEWER, ELSEWHERE] = [sha('a'), sha('b'), sha('c'), sha('e')];

/**
 * @param {object} o
 * @param {string[]} o.history  main, oldest first
 * @param {string | null} o.tag  where rolling points before the step runs
 * @param {any[]} [o.runs]  later runs of the workflow, newest first
 * @param {any[]} [o.runsAfterRefusal]  the listing once a move has been refused
 * @param {boolean} [o.refuse]  the PATCH gets GitHub's 403
 * @param {string} [o.event]
 */
function publish({ history, tag, runs = [], runsAfterRefusal, refuse = false, event = 'push' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rolling-publish-'));
  try {
    const state = path.join(dir, 'state');
    const bin = path.join(dir, 'bin');
    mkdirSync(state);
    mkdirSync(bin);
    mkdirSync(path.join(dir, 'dist/deb'), { recursive: true });
    for (const f of ['dist/fleetwright-host-main-10.tar.gz', 'dist/manifest.json',
      'dist/deb/fleetwright_1.0.0.main.10_amd64.deb', 'dist/deb/fleetwright_1.0.0.main.10_arm64.deb']) {
      writeFileSync(path.join(dir, f), '');
    }
    writeFileSync(path.join(state, 'history.json'), JSON.stringify(history));
    if (tag) writeFileSync(path.join(state, 'tag'), tag);
    writeFileSync(path.join(state, 'runs.json'), JSON.stringify(runs));
    if (runsAfterRefusal) writeFileSync(path.join(state, 'runs-after-refusal.json'), JSON.stringify(runsAfterRefusal));
    if (refuse) writeFileSync(path.join(state, 'refuse'), '');
    writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    writeFileSync(path.join(dir, 'step.sh'), step.run);

    const r = spawnSync('bash', ['-e', 'step.sh'], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        FAKE_GH_STATE: state,
        GH_REPO: 'owner/repo',
        GITHUB_SHA: MINE,
        GITHUB_EVENT_NAME: event,
        GITHUB_RUN_NUMBER: '10',
      },
    });
    const writes = existsSync(path.join(state, 'writes'))
      ? readFileSync(path.join(state, 'writes'), 'utf8').trim().split('\n') : [];
    const now = existsSync(path.join(state, 'tag')) ? readFileSync(path.join(state, 'tag'), 'utf8') : null;
    return { status: r.status, out: r.stdout + r.stderr, writes, tag: now };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const queued = (/** @type {string} */ head, status = 'pending', conclusion = /** @type {string | null} */ (null)) =>
  ({ run_number: 11, head_sha: head, status, conclusion });

test('the head of main publishes: files, then the tag, proved', () => {
  const r = publish({ history: [OLD, MINE], tag: OLD });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.tag, MINE);
  assert.ok(r.writes.some((w) => w.startsWith('upload fleetwright-host-main-10.tar.gz')), r.writes.join('\n'));
  assert.equal(r.writes.at(-1), `move rolling ${MINE}`);
  assert.match(r.out, new RegExp(`rolling is at ${MINE}`));
});

test('a run overtaken while it waited publishes nothing, and succeeds saying why', () => {
  // Run 50724904447: the tag still behind it, a newer merge's run queued behind it.
  const r = publish({ history: [OLD, MINE, NEWER], tag: OLD, runs: [queued(NEWER)] });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.writes, [], 'a superseded run touched the release');
  assert.equal(r.tag, OLD);
  assert.match(r.out, new RegExp(`::notice::superseded: the run for ${NEWER} is queued behind this one`));
});

test('a re-run of an old run does not put its build back over a newer one', () => {
  // The tag already past this commit. Forced back, it would also have deleted
  // the newer tarball in the sweep, which does not keep what it did not upload.
  const r = publish({ history: [MINE, NEWER], tag: NEWER });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.equal(r.tag, NEWER);
  assert.match(r.out, new RegExp(`::notice::superseded: rolling is already at ${NEWER}`));
});

test('a newer run that will not publish does not count as one that will', () => {
  // Cancelled runs are the ones the concurrency group dropped for a newer one,
  // and a failed run never reached its publish. Neither moves the tag, so
  // stopping for them would leave the channel where it was with nothing red.
  for (const run of [queued(NEWER, 'completed', 'cancelled'), queued(NEWER, 'completed', 'failure')]) {
    const r = publish({ history: [OLD, MINE, NEWER], tag: OLD, runs: [run] });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.tag, MINE, `a ${run.conclusion} run was taken for the one that publishes`);
  }
});

test('a tag outside this commit\'s history fails before anything is uploaded', () => {
  const r = publish({ history: [OLD, MINE], tag: ELSEWHERE });
  assert.equal(r.status, 1, r.out);
  assert.deepEqual(r.writes, []);
  assert.equal(r.tag, ELSEWHERE);
  assert.match(r.out, /::error::rolling is at e{40}, which is not in the history of b{40} \(compare says diverged\)/);
});

test('a refused move is superseded only if something newer is coming', () => {
  // A merge between the step's first question and its write: the next run
  // replaces the files this one uploaded, so the refusal is not a failure.
  const late = publish({ history: [OLD, MINE, NEWER], tag: OLD, refuse: true, runsAfterRefusal: [queued(NEWER)] });
  assert.equal(late.status, 0, late.out);
  assert.match(late.out, /::notice::superseded: the move to b{40} was refused/);

  // Nothing coming: the channel is stale until the next merge, and red is the
  // only thing that says so.
  const stale = publish({ history: [OLD, MINE], tag: OLD, refuse: true });
  assert.equal(stale.status, 1, stale.out);
  assert.equal(stale.tag, OLD);
  assert.match(stale.out, /Resource not accessible by integration \(HTTP 403\)/);
  assert.match(stale.out, /::error::could not move the rolling tag to b{40}/);
});

test('the recovery button always publishes', () => {
  // It is pressed on purpose, usually with the tag already at main's head, and
  // its manifest is the one lever a stranded host has. Neither question applies.
  const r = publish({ history: [OLD, MINE, NEWER], tag: MINE, runs: [queued(NEWER)], event: 'workflow_dispatch' });
  assert.equal(r.status, 0, r.out);
  assert.ok(r.writes.some((w) => w.startsWith('upload ')), 'the recovery manifest was not uploaded');
  assert.equal(r.writes.at(-1), `move rolling ${MINE}`);
});
