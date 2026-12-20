// The automatic re-runs, two at most, for a macOS job that never got a runner
// (scripts/macos-rerun.mjs, run by .github/workflows/macos-rerun.yml). What is
// held here is the decision as GitHub would see it: the script talks to a
// stand-in for the REST API, and the assertion is whether it asked for
// `rerun-failed-jobs`, which is the only thing it can do.
//
// The jobs are shaped as GitHub returned them for run 49392785919 on
// 2026-12-14, two of whose four jobs were "not acquired by Runner of type
// hosted even after multiple attempts": `cancelled`, `runner_id: 0`, an empty
// runner name and no steps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { load } from 'js-yaml';
import { client, rerunOnce, LAST_ATTEMPT_RE_RUN } from '../scripts/macos-rerun.mjs';

const REPO = 'acme/fleet';
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

/** @param {Record<string, any>} [o] */
const run = (o = {}) => ({
  id: 100, name: 'macOS host', run_attempt: 1, run_number: 50, workflow_id: 7, event: 'pull_request',
  head_sha: OLD, head_branch: 'renovate/x', conclusion: 'failure', head_repository: { owner: { login: 'acme' } }, ...o,
});
const ran = (name, conclusion = 'success') => ({ id: name.length, name, conclusion, runner_id: 1000177577, runner_name: 'GitHub Actions 1000177577', steps: [{ status: 'completed', started_at: '2026-12-14T21:06:23Z' }] });
const unacquired = (name) => ({ id: name.length + 100, name, conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] });
const JOBS = [ran('changes'), unacquired('install'), ran('releases'), unacquired('phone path')];

/**
 * A stand-in GitHub that answers the reads from `world` and records every
 * request, so a test can say whether the re-run was asked for.
 * The jobs are those of whichever attempt is asked for: `world.jobs` for
 * every attempt, or `world.attempts[n]` for attempt n.
 * @param {{ jobs?: any[], attempts?: Record<number, any[]>, total?: number, pulls?: any[], tip?: string, runs?: any[], down?: RegExp }} world
 */
function github(world) {
  /** @type {string[]} */
  const asked = [];
  const fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    const p = url.replace('https://api.github.com', '');
    asked.push(`${init.method} ${p}`);
    const json = (/** @type {number} */ status, /** @type {any} */ body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (world.down?.test(p)) return json(502, { message: 'bad gateway' });
    if (init.method === 'POST' && p === `/repos/${REPO}/actions/runs/100/rerun-failed-jobs`) return json(201, {});
    const attempt = /^\/repos\/acme\/fleet\/actions\/runs\/100\/attempts\/(\d+)\/jobs\?/.exec(p)?.[1];
    if (attempt) {
      const jobs = world.attempts?.[Number(attempt)] ?? world.jobs ?? JOBS;
      return json(200, { total_count: world.total ?? jobs.length, jobs });
    }
    if (p === `/repos/${REPO}/pulls?state=open&head=${encodeURIComponent('acme:renovate/x')}&per_page=100`) return json(200, world.pulls ?? [{ number: 2046, head: { sha: OLD } }]);
    if (p === `/repos/${REPO}/commits/main`) return json(200, { sha: world.tip ?? OLD });
    if (p.startsWith(`/repos/${REPO}/actions/workflows/7/runs?branch=`)) {
      const runs = world.runs ?? [{ id: 100, run_number: 50, head_sha: OLD }, { id: 90, run_number: 49, head_sha: OLD }];
      return json(200, { total_count: runs.length, workflow_runs: runs });
    }
    return json(404, { message: 'Not Found' });
  };
  return { api: client({ token: 't', fetch }), asked };
}

const RERUN = `POST /repos/${REPO}/actions/runs/100/rerun-failed-jobs`;

test('an attempt whose Mac never came, on the latest head, is re-run once', async () => {
  for (const [what, r, world] of /** @type {Array<[string, any, any]>} */ ([
    ['a pull request', run(), {}],
    // The re-run found no Mac either. It is decided from the second
    // attempt's own jobs: the first attempt's are another list, and here one
    // that would have refused.
    ['a second attempt whose Mac never came either', run({ run_attempt: 2 }), { attempts: { 1: [...JOBS, ran('build', 'failure')], 2: JOBS } }],
    ['a push to main', run({ event: 'push', head_branch: 'main' }), {}],
    ['a run that was itself cancelled', run({ conclusion: 'cancelled' }), {}],
    ['a skipped job that needed the one with no Mac', run(), { jobs: [...JOBS, { id: 9, name: 'testflight', conclusion: 'skipped', runner_id: 0, runner_name: '', steps: [] }] }],
  ])) {
    const gh = github(world);
    const line = await rerunOnce(r, REPO, gh.api);
    assert.deepEqual(gh.asked.filter((a) => a.startsWith('POST')), [RERUN], what);
    assert.match(line, /^re-ran the failed jobs of macOS host run 100 .*"install", "phone path" never got a runner/, what);
  }
});

test('a run whose Mac never comes is re-run twice and then left for a person, so this cannot loop', async () => {
  // THE WHOLE LIFE OF ONE RUN ON A DAY WITH NO MACS: every attempt ends the
  // same way, `completed` arrives for each, and somebody goes on re-running
  // it by hand after this stops. The count is the run's own, so it is two
  // re-runs however many attempts there are and whoever asked for them.
  assert.equal(LAST_ATTEMPT_RE_RUN, 2);
  const gh = github({});
  const lines = [];
  for (let attempt = 1; attempt <= 6; attempt++) lines.push(await rerunOnce(run({ run_attempt: attempt }), REPO, gh.api));
  assert.deepEqual(gh.asked.filter((a) => a.startsWith('POST')), [RERUN, RERUN]);
  assert.match(lines[0], /^re-ran .*\(automatic re-run 1 of 2 at most\)$/);
  assert.match(lines[1], /^re-ran .*\(automatic re-run 2 of 2 at most\)$/);
  for (const [i, line] of lines.slice(2).entries()) assert.match(line, new RegExp(`^not re-run: .*this is attempt ${i + 3}, and only the first 2 attempts are re-run$`));
  // An attempt GitHub did not number is not one to add to.
  for (const odd of [0, -1, 1.5, '1', null, undefined]) {
    const none = github({});
    assert.match(await rerunOnce(run({ run_attempt: odd }), REPO, none.api), /^not re-run: .*its attempt is /, String(odd));
    assert.deepEqual(none.asked, [], String(odd));
  }
});

test('an older commit is never re-run, because its re-run would cancel the newer commit’s run (#2046)', async () => {
  for (const [what, r, world, why] of /** @type {Array<[string, any, any, RegExp]>} */ ([
    // The case that happened: the pull request had moved on, and a re-run of
    // the older run joined the concurrency group and cancelled the new one.
    ['the pull request moved on', run(), { pulls: [{ number: 2046, head: { sha: NEW } }] }, /#2046 has moved on to bbbbbbb since aaaaaaa/],
    ['main moved on', run({ event: 'push', head_branch: 'main' }), { tip: NEW }, /main has moved on to bbbbbbb/],
    // The tip is unchanged but the workflow has run again on the branch: the
    // newer run is already the one that answers.
    ['a newer run of the same workflow', run(), { runs: [{ id: 120, run_number: 51, head_sha: OLD }, { id: 100, run_number: 50, head_sha: OLD }] }, /run 120 of the same workflow on renovate\/x is newer/],
    ['no open pull request', run(), { pulls: [] }, /no open pull request has acme:renovate\/x as its head/],
    // The second re-run is decided from the head as it is by then: a push
    // that arrived while the first re-run waited is the run that answers.
    ['the pull request moved on while the first re-run waited', run({ run_attempt: 2 }), { pulls: [{ number: 2046, head: { sha: NEW } }] }, /#2046 has moved on to bbbbbbb since aaaaaaa/],
    ['a newer run arrived while the first re-run waited', run({ run_attempt: 2 }), { runs: [{ id: 120, run_number: 51, head_sha: OLD }, { id: 100, run_number: 50, head_sha: OLD }] }, /run 120 of the same workflow on renovate\/x is newer/],
  ])) {
    const gh = github(world);
    const line = await rerunOnce(r, REPO, gh.api);
    assert.equal(gh.asked.includes(RERUN), false, what);
    assert.match(line, /^not re-run: /, what);
    assert.match(line, why, what);
  }
});

test('nothing is re-run unless every failed job is one that never got a runner', async () => {
  for (const [what, r, world, why] of /** @type {Array<[string, any, any, RegExp]>} */ ([
    ['a third attempt', run({ run_attempt: 3 }), {}, /this is attempt 3, and only the first 2 attempts are re-run/],
    // In the re-run one job got its Mac and failed on it, and the other was
    // dropped again: the second re-run would run the one that started, too.
    ['a second attempt in which a job got its Mac and failed', run({ run_attempt: 2 }), { attempts: { 2: [ran('changes'), ran('install', 'failure'), ran('releases'), unacquired('phone path')] } }, /"install" started and ended failure/],
    // `rerun-failed-jobs` would re-run these with the others.
    ['a job that ran and failed', run(), { jobs: [...JOBS, ran('build', 'failure')] }, /"build" started and ended failure/],
    ['a job that timed out', run(), { jobs: [...JOBS, ran('build', 'timed_out')] }, /"build" started and ended timed_out/],
    ['a job cancelled while it ran', run(), { jobs: [ran('changes'), ran('install', 'cancelled')] }, /"install" started and ended cancelled/],
    ['a cancelled job with a step that started', run(), { jobs: [{ ...unacquired('install'), steps: [{ status: 'in_progress', started_at: '2026-12-14T21:07:00Z' }] }] }, /"install" started/],
    ['a failure with no runner is not a cancellation', run(), { jobs: [{ ...unacquired('install'), conclusion: 'failure' }] }, /"install" started and ended failure/],
    ['nothing cancelled', run(), { jobs: [ran('changes'), ran('install', 'skipped')] }, /no job ended cancelled without a runner/],
    ['more jobs than one page', run(), { total: 101 }, /has 101 jobs and one page holds 4/],
    ['a run that passed', run({ conclusion: 'success' }), {}, /passed$/],
  ])) {
    const gh = github(world);
    const line = await rerunOnce(r, REPO, gh.api);
    assert.equal(gh.asked.includes(RERUN), false, what);
    assert.match(line, why, what);
  }
});

test('a read GitHub does not answer is no re-run, and is not reported as a decision', async () => {
  for (const down of [/\/jobs\?/, /\/pulls\?/, /\/workflows\/7\/runs/]) {
    const gh = github({ down });
    await assert.rejects(rerunOnce(run(), REPO, gh.api), /answered 502/);
    assert.equal(gh.asked.includes(RERUN), false, String(down));
  }
});

test('the workflow listens to every workflow with a macOS job, by the name GitHub matches', () => {
  // `workflow_run` matches `name:`, so renaming "iOS" would end the re-runs
  // with nothing failing. ephemeral-mac.yml is left out on purpose: a host
  // somebody asked for by hand, which a later re-run would start for nobody.
  const dir = new URL('../.github/workflows/', import.meta.url);
  const wf = (/** @type {string} */ f) => /** @type {any} */ (load(readFileSync(new URL(f, dir), 'utf8')));
  const mac = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && f !== 'ephemeral-mac.yml')
    .filter((f) => Object.values(wf(f).jobs ?? {}).some((/** @type {any} */ j) => /^(macos|xcode)-/.test(String(j['runs-on']))))
    .map((f) => wf(f).name).sort();
  const self = wf('macos-rerun.yml');
  assert.deepEqual([...self.on.workflow_run.workflows].sort(), mac);
  assert.deepEqual(self.on.workflow_run.types, ['completed']);
  assert.ok(mac.includes('iOS') && mac.includes('macOS host') && mac.includes('CodeQL'), mac.join(', '));
  // Least privilege: the re-run, and reads.
  assert.deepEqual(self.permissions, { contents: 'read' });
  assert.deepEqual(self.jobs.rerun.permissions, { actions: 'write', contents: 'read', 'pull-requests': 'read' });
});
