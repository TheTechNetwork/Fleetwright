#!/usr/bin/env node
// TWO AUTOMATIC RE-RUNS, AT MOST, FOR A macOS JOB THAT NEVER GOT A MAC.
//
// GitHub runs at most five macOS jobs at once for this account, and when its
// pool runs dry it gives up on a queued job 15 to 41 minutes in: the job ends
// `cancelled` with no runner and no steps, beside the annotation "The job was
// not acquired by Runner of type hosted even after multiple attempts". On
// 2026-12-14 that was 44 of 248 macOS jobs, and every one was re-run by hand.
// docs/ci.md, "macOS runners are the scarce kind", has the numbers.
//
// .github/workflows/macos-rerun.yml runs this each time an attempt of a run
// of a workflow with a macOS job completes. It asks for `rerun-failed-jobs`
// once for that attempt, and only when all of these hold:
//
//   1. it is the run's first or second attempt (LAST_ATTEMPT_RE_RUN). So a
//      run is re-run by this twice at most, a third attempt that also found
//      no Mac is left for a person, and this never loops: the number is the
//      run's own count of its attempts, which only GitHub writes, and a
//      re-run somebody asked for by hand counts against it like any other;
//   2. at least one job ended `cancelled` without ever getting a runner: no
//      runner id, no runner name, no step started;
//   3. every other job that did not pass is one of those too. The endpoint
//      re-runs EVERY failed job in the run, so a job that started and failed,
//      or timed out, or was cancelled while running, would be re-run with
//      them, and that is a person's call;
//   4. the run is still the latest for its head. Its commit is still the tip
//      of the branch, or of the open pull request the branch is the head of,
//      and no newer run of the same workflow exists on that branch.
//
// IT WAS ONE RE-RUN UNTIL DECEMBER 2026, and the week of 13 to 19 December is
// why it is two. A re-run straight after a drop got its Macs 15 times and was
// dropped again 6 times; four of those were asked for a third time, by hand,
// and two of the four then got every Mac they asked for (both asked for one),
// a third got one of its three. A second re-run costs nothing but the wait: a
// job that is dropped never started, and one that is not is the job that had
// to run anyway. What it must never do is in the other three conditions, and
// each is asked again for the attempt in hand: the second re-run is decided
// from the second attempt's jobs, and from the head as it is by then.
//
// THE FOURTH IS THE ONE THAT BIT. Every macOS workflow puts a pull request's
// runs in one concurrency group with `cancel-in-progress`, so a re-run of an
// older commit's run joins the group and CANCELS the newer commit's run, which
// is the one that answers. On #2046 that is what a hand re-run did. A job that
// was cancelled for exactly that reason (the annotation "Canceling since a
// higher priority waiting request ... exists") also has no runner and no
// steps, so it passes 1 to 3; the fourth is also what tells the two apart.
// The commit and the run list are both asked, because each misses a case the
// other sees: a push whose run has not been created yet moves the tip before
// it adds a run, and a second run of the same commit adds a run without moving
// the tip.
//
// EVERY DOUBT IS NO RE-RUN. A read GitHub does not answer, a branch that is
// gone, a pull request that is closed, a job list longer than one page: each
// is "cannot tell", said in the line this prints, and the run is left for a
// person exactly as it was before this existed (C-5 in CLAUDE.md).
//
// It prints one line, saying why it re-ran or why it did not. Node's own
// modules only, so it runs on a checkout nobody has installed anything in.
//
// test/macos-rerun.test.js runs it against a stand-in GitHub API, the #2046
// case included.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The last attempt of a run this re-runs: the first and the second, so two
 * automatic re-runs and no third. Condition 1.
 */
export const LAST_ATTEMPT_RE_RUN = 2;

/** A job conclusion that is not a failure, so `rerun-failed-jobs` leaves it. */
const PASSED = new Set(['success', 'skipped', 'neutral']);

/**
 * @typedef {{ id: number, name: string, status?: string, conclusion: string|null, runner_id?: number|null, runner_name?: string|null, steps?: Array<{ status?: string, started_at?: string|null }> }} Job
 * @typedef {{ id: number, name: string, run_attempt: number, run_number: number, workflow_id: number, event: string, head_sha: string, head_branch: string|null, conclusion: string|null, html_url?: string, head_repository?: { owner?: { login?: string } }|null }} Run
 * @typedef {{ get: (p: string) => Promise<any>, post: (p: string) => Promise<void> }} Api
 */

/**
 * A job that never got a runner: cancelled, with no runner and no step that
 * started. The job GitHub gave up on queueing reads `runner_id: 0`, an empty
 * runner name and no steps at all; a job that ran has both and its steps.
 * @param {Job} job
 */
function neverGotARunner(job) {
  return (
    job.conclusion === 'cancelled' &&
    !job.runner_id &&
    !job.runner_name &&
    !(job.steps ?? []).some((s) => s.started_at || (s.status && s.status !== 'queued'))
  );
}

/**
 * Conditions 2 and 3, from the run's jobs alone.
 * @param {Job[]} jobs
 * @returns {{ ok: true, unacquired: Job[] } | { ok: false, why: string }}
 */
function fromJobs(jobs) {
  const unacquired = jobs.filter(neverGotARunner);
  const started = jobs.filter((j) => j.conclusion && !PASSED.has(j.conclusion) && !neverGotARunner(j));
  if (started.length) {
    return {
      ok: false,
      why: `${names(started)} started and ended ${[...new Set(started.map((j) => j.conclusion))].join(' or ')}, and re-running the failed jobs would re-run ${started.length === 1 ? 'it' : 'them'} too`,
    };
  }
  if (!unacquired.length) return { ok: false, why: 'no job ended cancelled without a runner' };
  return { ok: true, unacquired };
}

/**
 * Condition 4: the run's commit is still the tip of what it was run for, and
 * no newer run of this workflow exists on its branch.
 * @param {Run} run @param {string} repo @param {Api} api
 * @returns {Promise<{ ok: true, head: string } | { ok: false, why: string }>}
 */
async function stillLatest(run, repo, api) {
  const branch = run.head_branch;
  if (!branch) return { ok: false, why: 'the run names no branch, so whether it is still the latest cannot be told' };
  const sha = short(run.head_sha);
  let head;
  if (run.event === 'pull_request' || run.event === 'pull_request_target') {
    const owner = run.head_repository?.owner?.login;
    if (!owner) return { ok: false, why: 'the run names no head repository, so its pull request cannot be found' };
    /** @type {Array<{ number: number, head: { sha: string } }>} */
    const pulls = await api.get(`/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`);
    if (!pulls.length) return { ok: false, why: `no open pull request has ${owner}:${branch} as its head` };
    const moved = pulls.find((p) => p.head.sha !== run.head_sha);
    if (moved) return { ok: false, why: `#${moved.number} has moved on to ${short(moved.head.sha)} since ${sha}` };
    head = pulls.map((p) => `#${p.number}`).join(', ');
  } else {
    /** @type {{ sha: string }} */
    const tip = await api.get(`/repos/${repo}/commits/${encodeURIComponent(branch)}`);
    if (tip.sha !== run.head_sha) return { ok: false, why: `${branch} has moved on to ${short(tip.sha)} since ${sha}` };
    head = branch;
  }
  /** @type {{ total_count: number, workflow_runs: Run[] }} */
  const listed = await api.get(`/repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(branch)}&per_page=100`);
  const newer = listed.workflow_runs.find((r) => r.id !== run.id && r.run_number > run.run_number);
  if (newer) return { ok: false, why: `run ${newer.id} of the same workflow on ${branch} is newer (${short(newer.head_sha)})` };
  // Newest first, so a full page that holds nothing newer has said so.
  return { ok: true, head };
}

/**
 * Decides for one attempt of a run, and re-runs it when every condition
 * holds: once for the attempt it is given, however often it is asked about
 * later ones. Returns the one line.
 * @param {Run} run @param {string} repo @param {Api} api
 * @returns {Promise<string>}
 */
export async function rerunOnce(run, repo, api) {
  const what = `${run.name} run ${run.id} (${short(run.head_sha)}, ${run.event})`;
  if (run.conclusion === 'success') return `not re-run: ${what} passed`;
  // A whole number from 1 up to the cap, or no re-run: an attempt this cannot
  // count is not one it may add to.
  if (!Number.isInteger(run.run_attempt) || run.run_attempt < 1) return `not re-run: ${what}: its attempt is ${JSON.stringify(run.run_attempt)}, which is not a count this can hold to ${LAST_ATTEMPT_RE_RUN}`;
  if (run.run_attempt > LAST_ATTEMPT_RE_RUN) return `not re-run: ${what}: this is attempt ${run.run_attempt}, and only the first ${LAST_ATTEMPT_RE_RUN} attempts are re-run`;
  /** @type {{ total_count: number, jobs: Job[] }} */
  const listed = await api.get(`/repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (listed.total_count > listed.jobs.length) {
    return `not re-run: ${what} has ${listed.total_count} jobs and one page holds ${listed.jobs.length}, so which ones never got a runner cannot be told`;
  }
  const jobs = fromJobs(listed.jobs);
  if (!jobs.ok) return `not re-run: ${what}: ${jobs.why}`;
  const latest = await stillLatest(run, repo, api);
  if (!latest.ok) return `not re-run: ${what}: ${latest.why}, and a re-run of an older commit would cancel the newer one's run`;
  await api.post(`/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`);
  return `re-ran the failed jobs of ${what}: ${names(jobs.unacquired)} never got a runner, and ${short(run.head_sha)} is still the head of ${latest.head} (automatic re-run ${run.run_attempt} of ${LAST_ATTEMPT_RE_RUN} at most)`;
}

/**
 * The GitHub REST API, as this needs it. A read that is not answered throws,
 * and the caller says so rather than deciding on a guess.
 * @param {{ token: string, api?: string, fetch?: typeof globalThis.fetch }} o
 * @returns {Api}
 */
export function client({ token, api = 'https://api.github.com', fetch = globalThis.fetch }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  const ask = async (/** @type {string} */ p, /** @type {string} */ method) => {
    const res = await fetch(`${api}${p}`, { method, headers });
    if (!res.ok) throw new Error(`${method} ${p} answered ${res.status}`);
    return res.status === 204 ? null : res.json().catch(() => null);
  };
  return { get: (p) => ask(p, 'GET'), post: async (p) => void (await ask(p, 'POST')) };
}

/** @param {Job[]} jobs */
const names = (jobs) => jobs.map((j) => `"${j.name}"`).join(', ');
/** @param {string} sha */
const short = (sha) => String(sha).slice(0, 7);

async function main() {
  const event = JSON.parse(readFileSync(/** @type {string} */ (process.env.GITHUB_EVENT_PATH), 'utf8'));
  const run = event.workflow_run;
  const repo = /** @type {string} */ (process.env.GITHUB_REPOSITORY);
  const api = client({ token: /** @type {string} */ (process.env.GITHUB_TOKEN), api: process.env.GITHUB_API_URL });
  let line;
  try {
    line = await rerunOnce(run, repo, api);
  } catch (err) {
    // Unanswered is not "no": the run is left as it was, and this is red so
    // that somebody looks at it rather than reading silence as a decision.
    // The same for a re-run GitHub refused.
    console.log(`not re-run: ${run.name} run ${run.id}: ${/** @type {Error} */ (err).message}`);
    process.exit(1);
  }
  console.log(line);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
