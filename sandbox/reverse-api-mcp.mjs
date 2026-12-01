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
// One file with Node's own modules only, for the reason the hook and the
// engine runner are: the image is built from this directory alone.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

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
 * @typedef {{ id: string, kind: 'capture'|'engineer', pid: number, started: string, goal: string, url?: string, runId?: string, stopped?: boolean }} Job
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

/**
 * Starts the CLI in the background, its NDJSON to one file and its log to
 * another, and returns at once.
 * @param {'capture'|'engineer'} kind
 * @param {string[]} args
 * @param {{ goal: string, url?: string, runId?: string }} about
 */
function start(kind, args, about) {
  const running = jobs().find((j) => !j.stopped && alive(j.pid));
  if (running) {
    return fail(`${running.id} is still running (${running.kind}: ${running.goal}). Ask reverse_api_status for it, or reverse_api_stop to end it, before starting another: a second one repeats the browsing and the model's cost.`);
  }
  mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  const id = `job-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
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
  return spawned.then((error) => {
    if (error || !child.pid) {
      return fail(`${CLI} could not be started: ${error ?? 'no process'}. This tool needs the browser image, which carries it.`);
    }
    child.unref();
    const job = { id, kind, pid: child.pid, started: new Date().toISOString(), ...about };
    save(job);
    return ok(`Started ${id}: ${kind === 'capture' ? 'a browser is working through the goal, then a model writes the client' : `the client for ${about.runId} is being written again from its recording`}. It takes minutes. Ask reverse_api_status with this job for how it is going and, when it ends, what it produced.`);
  });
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
  const events = readEvents(readFileSync(path.join(jobsDir(), `${job.id}.ndjson`), 'utf8'));
  const result = events.findLast((e) => e?.event === 'result');
  const running = !job.stopped && alive(job.pid);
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
 * @param {string[]} args
 */
function quick(args) {
  const r = spawnSync(CLI, args, { cwd: process.cwd(), env: cliEnv(), encoding: 'utf8', timeout: 60_000 });
  if (r.error) return fail(`${CLI} could not be run: ${r.error.message}`);
  if (r.status !== 0) return fail(`${CLI} ${args[0]} exited ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(-5).join('\n')}`);
  return ok(r.stdout.trim());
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

/** @param {string} name @param {any} a */
async function call(name, a = {}) {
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
      return quick(args);
    }
    case 'reverse_api_show': {
      const runId = str(a.run_id);
      if (!runId) return fail('reverse_api_show needs a run_id.');
      return quick(['show', runId, '--json']);
    }
    default:
      return null;
  }
}

/** @param {any} msg */
async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fleetwright-reverse-api', version: VERSION },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'tools/call') {
    const result = await call(params?.name, params?.arguments);
    if (result) return result;
    throw Object.assign(new Error(`no tool called ${params?.name}`), { code: -32602 });
  }
  if (id === undefined) return undefined; // a notification
  throw Object.assign(new Error(`no method ${method}`), { code: -32601 });
}

const send = (/** @type {object} */ m) => process.stdout.write(`${JSON.stringify(m)}\n`);
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } });
    return;
  }
  try {
    const result = await handle(msg);
    if (msg.id !== undefined && result !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
  } catch (err) {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: /** @type {any} */ (err).code ?? -32603, message: /** @type {Error} */ (err).message } });
  }
});
