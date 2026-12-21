// REVERSE API ENGINEER, AS TOOLS A SESSION CAN CALL. Asked for in so many
// words: "can we create this as a MCP that every session using the browser
// image gets and the skills to go with it". reverse-api-engineer
// (github.com/kalil0321/reverse-api-engineer, MIT) drives a browser through a
// task, records the traffic, and has a model write a client for the private
// API the site really uses. It has a CLI with JSON output and no MCP server of
// its own, so this is one: a stdio MCP server over that CLI, registered in
// the browser image (`:web`) and nowhere else, beside the skill that says how
// to use it (sandbox/skills/reverse-api/SKILL.md).
//
// A CAPTURE TAKES MINUTES, so a tool call does not wait for one. `capture`
// and `engineer` start the CLI in the background and return a job; `status`
// says how that job is going and, at the end, what it produced; `stop` ends
// it. One job runs at a time: a second capture would repeat the browsing and
// the model's cost while the first is still paying for both.
//
// THE MODEL IT RUNS IS THE SESSION'S OWN. reverse-api-engineer writes the
// client with Claude through the Agent SDK, signed in as this session is, so
// a capture spends from the same account as the session that asked for it.
// `status` passes on what the CLI reports it cost.
//
// WHERE THINGS ARE. The CLI keeps its runs, recordings and settings in
// ~/.reverse-api, which the entrypoint links into the session's own volume,
// so they last as long as the session does and not as long as one container.
// The recordings hold the site's cookies and tokens, and that volume is where
// the session's own credentials already are; they are never written into
// /work, which is the repository a session commits from. The jobs this server
// starts are written beside them, in ~/.reverse-api/fleetwright-jobs.
//
// The browser: the image's own Chromium, headless, with a profile in memory,
// launched by the Playwright MCP server the CLI starts through npx. The image
// fetched that package when it was built, into a cache of its own, so a
// session starts it with no download. Without Chromium's own sandbox, because
// a session is root and Chromium will not start as root with it; the
// Containerfile says so where the settings are written.
//
// AN MCP TASK FOR A JOB, where the session's Claude Code declares them
// (docs/mcp.md, "MCP tasks"): `capture` and `engineer` answer with a handle
// whose id is the job's own, and the session is told in a turn of its own
// when the job ends, with what `status` would have said. This was already a
// task in all but name, with its own protocol inside tool results: a job, a
// file on disk, and a status the model had to poll. The job file is the
// MCP task's state, a cancel of it included, so it outlives this server and
// the container both, because ~/.reverse-api is on the session's volume. A
// job id is a UUID now, because an MCP task's id is not to be guessable.
//
// Node's own modules and one file beside this, sandbox/mcp-wire.mjs, the MCP
// protocol's plumbing the fleet's servers share, for the reason the hook and
// the engine runner are: the image is built from this directory alone.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveMcp, McpError, CODES } from './mcp-wire.mjs';

const CLI = 'reverse-api-engineer';
const VERSION = '1';
/** Prepared when the image was built (sandbox/Containerfile); absent elsewhere. */
const NPX_CACHE = '/opt/fleetwright-reverse-api/npm-cache';
const PLAYWRIGHT_CONFIG = '/opt/fleetwright-reverse-api/playwright.json';

const jobsDir = () => path.join(os.homedir(), '.reverse-api', 'fleetwright-jobs');

/**
 * The environment the CLI runs in, and through it the Playwright MCP it
 * starts. Only what the image prepared, where it exists: the npm cache, so
 * `npx` finds the Playwright MCP it pins without fetching it (prefer-offline,
 * so npm does not ask the registry about a version it already holds), and
 * the Playwright settings, so that MCP launches the image's Chromium rather
 * than looking for a browser it would download. Exported for
 * scripts/reverse-api-smoke.mjs, which starts that MCP with exactly this in
 * the built image, with no network.
 */
export function cliEnv() {
  const env = { ...process.env };
  if (existsSync(NPX_CACHE)) Object.assign(env, { NPM_CONFIG_CACHE: NPX_CACHE, npm_config_prefer_offline: 'true' });
  if (existsSync(PLAYWRIGHT_CONFIG)) env.PLAYWRIGHT_MCP_CONFIG = PLAYWRIGHT_CONFIG;
  return env;
}

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * @typedef {{ id: string, kind: 'capture'|'engineer', pid: number, started: string, goal: string, url?: string, runId?: string, stopped?: boolean, mcpEnded?: Record<string, unknown> }} Job
 *   `mcpEnded`: what the MCP task following this job ended with, the first
 *   time it was seen to end, a cancel included, which it then answers for
 *   good (taskOf); the job itself is untouched by it.
 */

/** @returns {Job[]} newest first */
function jobs() {
  if (!existsSync(jobsDir())) return [];
  return readdirSync(jobsDir())
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        return /** @type {Job} */ (JSON.parse(readFileSync(path.join(jobsDir(), f), 'utf8')));
      } catch {
        return null;
      }
    })
    .filter((j) => j !== null)
    .sort((a, b) => b.started.localeCompare(a.started));
}

/** @param {Job} job */
function save(job) {
  writeFileSync(path.join(jobsDir(), `${job.id}.json`), `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
}

/** What a job has written so far. @param {Job} job */
function eventsOf(job) {
  const file = path.join(jobsDir(), `${job.id}.ndjson`);
  return existsSync(file) ? readEvents(readFileSync(file, 'utf8')) : [];
}

/**
 * IS A JOB STILL GOING, decided once for all three that ask. A job that has
 * written its result is over, whether or not its process has exited yet: the
 * browsing and the model are done, and that is what the one-at-a-time rule
 * guards. Before this, `status` and the MCP task said "Finished" from the
 * result line while `start` asked only whether the pid answered, so in the
 * moment between the CLI writing its result and exiting, a client told the
 * job had finished was refused the next one as "still running".
 *
 * @param {Job} job @param {any[]} [events]
 */
function isRunning(job, events = eventsOf(job)) {
  return !job.stopped && alive(job.pid) && !events.some((e) => e?.event === 'result');
}

/**
 * The start in progress, so the next waits for it. A job's file is written
 * once its process has started, so two starts read in one chunk of stdin
 * both found no job running and both ran: two browsers and two models'
 * cost, which is what one at a time is for.
 * @type {Promise<unknown>}
 */
let starting = Promise.resolve();

/**
 * Starts the CLI in the background, its NDJSON to one file and its log to
 * another, and returns at once, with the job it began.
 *
 * THE JOB IS RETURNED, not left in a variable for the caller to read after
 * awaiting this: two captures at once both read the second's job there, and
 * both were handed an MCP task following it.
 *
 * @param {'capture'|'engineer'} kind
 * @param {string[]} args
 * @param {{ goal: string, url?: string, runId?: string }} about
 * @returns {Promise<{ result: { content: Array<{ type: string, text: string }>, isError?: boolean }, job: Job|null }>}
 */
function start(kind, args, about) {
  const mine = starting.then(() => startNow(kind, args, about));
  starting = mine.catch(() => {});
  return mine;
}

/** @param {'capture'|'engineer'} kind @param {string[]} args @param {{ goal: string, url?: string, runId?: string }} about */
async function startNow(kind, args, about) {
  const running = jobs().find((j) => isRunning(j));
  if (running) {
    return { result: fail(`${running.id} is still running (${running.kind}: ${running.goal}). Ask reverse_api_status for it, or reverse_api_stop to end it, before starting another: a second one repeats the browsing and the model's cost.`), job: null };
  }
  mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  // UNGUESSABLE, because it is an MCP task's id as well as the job's. It was
  // the time and four characters of base 36.
  const id = `job-${randomUUID()}`;
  const out = openSync(path.join(jobsDir(), `${id}.ndjson`), 'w', 0o600);
  const log = openSync(path.join(jobsDir(), `${id}.log`), 'w', 0o600);
  let child;
  try {
    // detached: the job is its own process group, so `stop` ends the
    // browser and the model it started along with it.
    child = spawn(CLI, args, { cwd: process.cwd(), env: cliEnv(), detached: true, stdio: ['ignore', out, log] });
  } finally {
    closeSync(out);
    closeSync(log);
  }
  const spawned = /** @type {Promise<string|null>} */ (new Promise((resolve) => {
    child.once('spawn', () => resolve(null));
    child.once('error', (err) => resolve(err.message));
  }));
  const error = await spawned;
  if (error || !child.pid) {
    return { result: fail(`${CLI} could not be started: ${error ?? 'no process'}. This tool needs the browser image, which carries it.`), job: null };
  }
  child.unref();
  const job = { id, kind, pid: child.pid, started: new Date().toISOString(), ...about };
  save(job);
  return {
    result: ok(`Started ${id}: ${kind === 'capture' ? 'a browser is working through the goal, then a model writes the client' : `the client for ${about.runId} is being written again from its recording`}. It takes minutes. Ask reverse_api_status with this job for how it is going and, when it ends, what it produced.`),
    job,
  };
}

/** @param {string} text */
function readEvents(text) {
  /** @type {any[]} */
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A line the CLI wrote that is not an event is not one to report.
    }
  }
  return events;
}

/** @param {string|undefined} id */
function status(id) {
  const all = jobs();
  const job = id ? all.find((j) => j.id === id) : all[0];
  if (!job) return fail(id ? `There is no job ${id} in this session.` : 'No job has been started in this session.');
  const events = eventsOf(job);
  const result = events.findLast((e) => e?.event === 'result');
  const running = isRunning(job, events);
  const steps = events.filter((e) => e?.event === 'tool_start').length;
  const lines = [`${job.id} (${job.kind}): ${job.goal}`];
  if (result) {
    lines.push(result.status === 'ok' ? 'Finished.' : `Finished without a client: ${result.error ?? 'the CLI gave no reason'}${result.error_kind ? ` (${result.error_kind})` : ''}.`);
    const cost = result.usage?.total_cost_usd;
    if (typeof cost === 'number') lines.push(`The model's cost, as the CLI reports it: $${cost.toFixed(2)}.`);
    lines.push('', JSON.stringify(result, null, 2));
  } else if (running) {
    const last = events.findLast((e) => e?.event === 'tool_start' || e?.event === 'progress' || e?.event === 'run_started');
    lines.push(`Running since ${job.started}, ${steps} step${steps === 1 ? '' : 's'} so far${last ? `; the last was ${last.name ?? last.message ?? last.event}` : ''}. Ask again in a minute or two.`);
  } else {
    // ENDED WITH NO RESULT LINE: stopped, killed, or failed before it could
    // say. The end of its log is the only account there is, so it is passed
    // on rather than summarised as "failed".
    lines.push(job.stopped ? 'Stopped before it finished.' : 'Ended without reporting a result. The end of its log:');
    if (!job.stopped) lines.push('', tail(path.join(jobsDir(), `${job.id}.log`), 20));
  }
  return ok(lines.join('\n'));
}

/** @param {string} file @param {number} n */
function tail(file, n) {
  try {
    return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n') || '(the log is empty)';
  } catch {
    return '(there is no log)';
  }
}

/** @param {string|undefined} id */
function stop(id) {
  const job = jobs().find((j) => (id ? j.id === id : !j.stopped && alive(j.pid)));
  if (!job) return fail(id ? `There is no job ${id} in this session.` : 'No job is running.');
  if (job.stopped || !alive(job.pid)) return ok(`${job.id} is not running.`);
  try {
    process.kill(-job.pid, 'SIGTERM');
  } catch {
    process.kill(job.pid, 'SIGTERM');
  }
  save({ ...job, stopped: true });
  return ok(`Stopped ${job.id}, and the browser and the model it started.`);
}

/**
 * One of the CLI's quick, JSON-answering commands, run to the end.
 *
 * NOT spawnSync, which it was: that held this whole server still while the
 * CLI ran, up to a minute, so a `ping` went unanswered and a cancel could not
 * even be read. Now the other requests are answered meanwhile, and a cancel
 * ends the command it was for.
 *
 * @param {string[]} args @param {AbortSignal} [signal]
 * @returns {Promise<{ content: Array<{ type: string, text: string }>, isError?: boolean }>}
 */
function quick(args, signal) {
  return new Promise((resolve) => {
    const child = spawn(CLI, args, { cwd: process.cwd(), env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, 60_000);
    signal?.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
    child.stdout.setEncoding('utf8').on('data', (c) => (out += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (err += c));
    child.once('error', (e) => { clearTimeout(timer); resolve(fail(`${CLI} could not be run: ${e.message}`)); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (late) return resolve(fail(`${CLI} ${args[0]} did not answer in a minute, and was stopped.`));
      if (code !== 0) return resolve(fail(`${CLI} ${args[0]} exited ${code}: ${(err || out).trim().split('\n').slice(-5).join('\n')}`));
      resolve(ok(out.trim()));
    });
  });
}

/** @param {string} text */
const ok = (text) => ({ content: [{ type: 'text', text }] });
/** @param {string} text */
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

const TOOLS = [
  {
    name: 'reverse_api_capture',
    description: 'Start reverse-api-engineer on a website: a headless browser works through the goal while the site\'s network traffic is recorded, then a model writes a client for the API the site really uses. Runs in the background for several minutes and returns a job id; follow it with reverse_api_status. One job at a time. Spends model tokens from this session\'s account. Use only on sites the person may access, when no official API covers the task.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'The data wanted, not the clicks: "open roles with title, location and team, every page of results".' },
        url: { type: 'string', description: 'Where the browser starts.' },
        model: { type: 'string', description: 'The model that writes the client, as the CLI names it. Leave it out for the CLI\'s default.' },
      },
      required: ['goal'],
      additionalProperties: false,
    },
  },
  {
    name: 'reverse_api_engineer',
    description: 'Write the client for an earlier run again from its recorded traffic, without browsing again: to add something, change the language\'s idiom, or start over with fresh=true. Needs a run with a recording (reverse_api_show says har_entries). Background job, like reverse_api_capture.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        goal: { type: 'string', description: 'What to change or add, layered on the original goal unless fresh is true.' },
        fresh: { type: 'boolean', description: 'Regenerate from the recording alone, ignoring the existing client.' },
        model: { type: 'string' },
      },
      required: ['run_id', 'goal'],
      additionalProperties: false,
    },
  },
  {
    name: 'reverse_api_status',
    description: 'How a job is going, and when it has ended, its result: the run id, the generated client\'s path, and what the model cost. Without a job, the latest one.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'reverse_api_stop',
    description: 'End a running job, its browser and its model. Without a job, the one running.',
    inputSchema: { type: 'object', properties: { job: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'reverse_api_runs',
    description: 'Earlier runs in this session, newest first, failed ones included, to reuse a capture rather than browse again.',
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Matched against each run\'s goal, ignoring case.' },
        limit: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'reverse_api_show',
    description: 'One run in full: its goal, files, whether a client was written (file_count) and whether its traffic was recorded (har_entries).',
    inputSchema: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'], additionalProperties: false },
  },
];

/** @param {string} name @param {any} a @param {AbortSignal} [signal] */
async function call(name, a = {}, signal) {
  const str = (/** @type {unknown} */ v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  switch (name) {
    case 'reverse_api_capture': {
      const goal = str(a.goal);
      if (!goal) return fail('A capture needs a goal: the data wanted from the site.');
      const url = str(a.url);
      const args = ['agent', '--prompt', goal, '--headless', '--json-stream'];
      if (url) args.push('--url', url);
      if (str(a.model)) args.push('--model', str(a.model));
      return start('capture', args, { goal, ...(url ? { url } : {}) });
    }
    case 'reverse_api_engineer': {
      const runId = str(a.run_id);
      const goal = str(a.goal);
      if (!runId || !goal) return fail('reverse_api_engineer needs the run_id of an earlier run and a goal.');
      const args = ['engineer', runId, '--prompt', goal, '--json-stream'];
      if (a.fresh === true) args.push('--fresh');
      if (str(a.model)) args.push('--model', str(a.model));
      return start('engineer', args, { goal, runId });
    }
    case 'reverse_api_status':
      return status(str(a.job));
    case 'reverse_api_stop':
      return stop(str(a.job));
    case 'reverse_api_runs': {
      const args = ['list', '--json'];
      if (str(a.search)) args.push('--search', str(a.search));
      if (Number.isInteger(a.limit) && a.limit > 0) args.push('--limit', String(a.limit));
      return quick(args, signal);
    }
    case 'reverse_api_show': {
      const runId = str(a.run_id);
      if (!runId) return fail('reverse_api_show needs a run_id.');
      return quick(['show', runId, '--json'], signal);
    }
    default:
      return null;
  }
}

/** How long a job's MCP task is good for: the longest a capture runs, and the hour after. */
const TASK_TTL_MS = 3 * 3_600_000;
/** How often the client is asked to poll: a capture takes minutes. */
const TASK_POLL_MS = 10_000;

/**
 * A job as an MCP task, from its file and its output: working while it
 * runs, and once it ends, completed with what `status` says, as a tool error
 * when it ended without a client. Null for a job this session does not
 * have: the one answer an unknown id gets.
 *
 * AN END IS FINAL (SEP-2663). What one ends with, the first time it is
 * seen to end, is written to the job's file (`mcpEnded`), on the session's
 * volume with the rest, and answered as it was from then on, whatever the
 * job does after. A cancel answered "cancelled" and the next poll said
 * working again, or completed once the job ended; and one that ended past
 * its time saying this stopped following the job said "Finished" when the
 * job then did. Each was a second end.
 *
 * PAST ITS TIME IT ENDS, SAYING SO. It was "no such task" three hours on,
 * as if it had never been made, about a job whose file is right there. One
 * that finished says how; one still running says this stopped following it.
 *
 * @param {string} id
 */
function taskOf(id) {
  const job = jobs().find((j) => j.id === id);
  if (!job) return null;
  if (job.mcpEnded && typeof job.mcpEnded === 'object') return job.mcpEnded;
  const events = eventsOf(job);
  const result = events.findLast((e) => e?.event === 'result');
  const running = isRunning(job, events);
  const said = status(job.id).content[0].text;
  const base = { taskId: job.id, createdAt: job.started, lastUpdatedAt: new Date().toISOString(), ttlMs: TASK_TTL_MS, pollIntervalMs: TASK_POLL_MS };
  if (running && Date.now() - Date.parse(job.started) <= TASK_TTL_MS) return { ...base, status: 'working', statusMessage: said.split('\n').slice(1).join(' ').slice(0, 300) };
  const ended = running
    ? { ...base, status: 'completed', result: { content: [{ type: 'text', text: `This MCP task stopped following ${job.id} after three hours, while it was still running. reverse_api_status says how it is going; reverse_api_stop ends it.` }] } }
    : { ...base, status: 'completed', result: { content: [{ type: 'text', text: said }], ...(result?.status === 'ok' ? {} : { isError: true }) } };
  save({ ...job, mcpEnded: ended });
  return ended;
}

/**
 * Stop following a job, for good, unless it has already ended, which a
 * cancel does not undo. The job is written back with the mark and nothing
 * else changed. Null for a job this session does not have.
 *
 * @param {string} id
 */
function cancelTask(id) {
  const task = taskOf(id);
  if (!task || task.status !== 'working') return task;
  const job = /** @type {Job} */ (jobs().find((j) => j.id === id));
  const cancelled = { ...task, lastUpdatedAt: new Date().toISOString(), status: 'cancelled', statusMessage: `Stopped following ${job.id}. The job is untouched: reverse_api_stop ends it.` };
  save({ ...job, mcpEnded: cancelled });
  return cancelled;
}

const TOOL_HINTS = /** @type {Record<string, { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean }>} */ ({
  reverse_api_capture: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  reverse_api_engineer: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  reverse_api_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  reverse_api_stop: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  reverse_api_runs: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  reverse_api_show: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
});

const wire = serveMcp({
  serverInfo: { name: 'fleetwright-reverse-api', version: VERSION },
  // A legacy client's handshake is what it always was, but for the version,
  // which is now one this server speaks and never the client's echoed back.
  instructions: (era) =>
    era === 'legacy'
      ? null
      : 'reverse-api-engineer, as tools: reverse_api_capture drives a headless browser through a goal and has a model write a client for the API the site uses; ' +
        'it takes minutes and runs one at a time. Where your client takes MCP tasks, a capture or an engineer comes back as an MCP task and you are told when it ends: ' +
        'do not also poll reverse_api_status. The skill in this image says how to use what it writes.',
  tools: (era) => (era === 'legacy' ? TOOLS : TOOLS.map((t) => ({ ...t, annotations: TOOL_HINTS[t.name] }))),
  call: async (params, ctx) => {
    const answered = await call(params?.name, params?.arguments ?? {}, ctx.signal);
    if (!answered) throw new McpError(CODES.invalidParams, `no tool called ${params?.name}`);
    // A JOB THAT STARTED, to a client that takes MCP tasks: its handle, for
    // the job this call's own start began (start, "the job is returned").
    const { result, job } = 'result' in answered ? answered : { result: answered, job: null };
    if (ctx.tasks && job && !result.isError) {
      const task = taskOf(job.id);
      if (task) return { resultType: 'task', ...task };
    }
    return result;
  },
  tasks: {
    get: async (taskId) => taskOf(taskId),
    // THE JOB GOES ON: the MCP task is the session's wait, and ending a job
    // and the browser and model it started is reverse_api_stop's.
    cancel: async (taskId) => cancelTask(taskId),
  },
  unknownMethod: (method) => `no method ${method}`,
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  wire.attachStdio(process.stdin, { write: (line) => process.stdout.write(`${line}\n`) });
}
