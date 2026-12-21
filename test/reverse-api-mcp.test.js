// The reverse API tools a session on the browser image is given
// (sandbox/reverse-api-mcp.mjs), spoken to over stdio as Claude Code speaks
// to them, with a stand-in for the CLI on PATH: the real one drives a
// browser and spends model tokens. What is held here is what a session
// relies on: a capture does not hold a tool call open for minutes, its end is
// reported as the CLI reported it, a second one is not started on top of the
// first, and a job that died is never reported as done. That the real CLI
// and its browser start in the built image is sandbox.yml's, with no network
// (scripts/reverse-api-smoke.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const SERVER = path.resolve('sandbox/reverse-api-mcp.mjs');

/**
 * The server, started as Claude Code starts it, with a reverse-api-engineer
 * on PATH that records what it was asked and answers as the real one does:
 * NDJSON events and a result line for agent and engineer, JSON for list and
 * show. `mode` picks how a run ends.
 */
/** @param {{ mode?: string }} [o] */
async function server({ mode = 'ok' } = {}) {
  const fs = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-rae-'));
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  for (const d of [bin, home, work]) fs.mkdirSync(d, { recursive: true });
  const asked = path.join(dir, 'asked');
  writeFileSync(path.join(bin, 'reverse-api-engineer'), `#!/bin/sh
printf '%s\\n' "$*" >> '${asked}'
pwd >> '${asked}.cwd'
case "$1" in
  list) echo '[{"run_id":"r1","prompt":"jobs"}]'; exit 0 ;;
  show) echo "{\\"run_id\\":\\"$2\\",\\"har_entries\\":12}"; exit 0 ;;
esac
echo '{"event":"run_started","run_id":"r9"}'
echo '{"event":"tool_start","name":"browser_navigate"}'
case "${mode}" in
  ok) echo '{"event":"result","status":"ok","run_id":"r9","script_path":"/root/.reverse-api/runs/scripts/r9/api_client.py","usage":{"total_cost_usd":0.4213}}' ;;
  error) echo '{"event":"result","status":"error","run_id":"r9","error":"the site answered 403 to every request","error_kind":"network"}' ;;
  die) echo 'Traceback: the browser could not be launched' >&2; exit 1 ;;
  hang) exec sleep 60 ;;
  linger) echo '{"event":"result","status":"ok","run_id":"r9","script_path":"/root/.reverse-api/runs/scripts/r9/api_client.py"}'; exec sleep 60 ;;
esac
`);
  chmodSync(path.join(bin, 'reverse-api-engineer'), 0o755);
  const child = spawn(process.execPath, [SERVER], { cwd: work, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = readline.createInterface({ input: child.stdout });
  /** @type {Map<number, (m: any) => void>} */
  const waiting = new Map();
  lines.on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
  });
  let next = 1;
  /** @param {string} method @param {any} [params] */
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  /**
   * Several requests in ONE write, so the server reads them in one chunk
   * and begins each before any has finished, as a client's requests can
   * arrive. @param {Array<{ method: string, params?: any }>} many
   */
  const together = (many) => {
    const ids = many.map(() => next++);
    const answers = ids.map((id) => new Promise((resolve) => waiting.set(id, resolve)));
    child.stdin.write(many.map((m, i) => `${JSON.stringify({ jsonrpc: '2.0', id: ids[i], ...m })}\n`).join(''));
    return Promise.all(answers);
  };
  /** @param {string} name @param {any} [args] */
  const tool = async (name, args = {}) => /** @type {any} */ (await rpc('tools/call', { name, arguments: args })).result;
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const asks = () => readFileSync(asked, 'utf8').trim().split('\n');
  return { rpc, together, tool, asks, work, close: () => child.kill() };
}

/** Asks for status until the job has ended, as a session would. @param {any} s */
async function ended(s) {
  for (let i = 0; i < 50; i++) {
    const r = await s.tool('reverse_api_status');
    if (!/Running since/.test(r.content[0].text)) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('the job never ended');
}

test('a capture runs headless in the background, and its status is the CLI\'s own result with its cost', async (t) => {
  const s = await server();
  t.after(s.close);
  const listed = /** @type {any} */ (await s.rpc('tools/list')).result.tools.map((/** @type {any} */ x) => x.name);
  assert.deepEqual(listed, ['reverse_api_capture', 'reverse_api_engineer', 'reverse_api_status', 'reverse_api_stop', 'reverse_api_runs', 'reverse_api_show']);

  const started = await s.tool('reverse_api_capture', { goal: 'open roles with title and team', url: 'https://example.test/jobs' });
  assert.ok(!started.isError, started.content[0].text);
  assert.match(started.content[0].text, /^Started job-/);
  const done = await ended(s);
  assert.ok(!done.isError);
  assert.match(done.content[0].text, /Finished\./);
  assert.match(done.content[0].text, /\$0\.42/);
  assert.match(done.content[0].text, /"script_path": "\/root\/\.reverse-api\/runs\/scripts\/r9\/api_client\.py"/);
  // HEADLESS, because this container has no screen; NDJSON, because that is
  // how the end of a run is told apart from a run that died; and in the
  // session's working directory, where the CLI copies the client.
  assert.deepEqual(s.asks(), ['agent --prompt open roles with title and team --headless --json-stream --url https://example.test/jobs']);
  assert.equal(readFileSync(path.join(path.dirname(s.work), 'asked.cwd'), 'utf8').trim(), s.work);
});

test('a run that failed says why, and one that died says so with the end of its log', async (t) => {
  const failed = await server({ mode: 'error' });
  t.after(failed.close);
  await failed.tool('reverse_api_capture', { goal: 'prices' });
  const f = await ended(failed);
  assert.match(f.content[0].text, /Finished without a client: the site answered 403 to every request \(network\)\./);

  const died = await server({ mode: 'die' });
  t.after(died.close);
  await died.tool('reverse_api_capture', { goal: 'prices' });
  const d = await ended(died);
  assert.match(d.content[0].text, /Ended without reporting a result\. The end of its log:\n\nTraceback: the browser could not be launched/);
  assert.doesNotMatch(d.content[0].text, /Finished/);
});

test('a second job is refused while one runs, and stop ends the one running', async (t) => {
  const s = await server({ mode: 'hang' });
  t.after(s.close);
  const first = await s.tool('reverse_api_capture', { goal: 'prices' });
  const job = /^Started (job-\S+):/.exec(first.content[0].text)?.[1];
  assert.ok(job);
  for (let i = 0; i < 50 && !existsSync(path.join(path.dirname(s.work), 'asked')); i++) await new Promise((res) => setTimeout(res, 20));
  const second = await s.tool('reverse_api_engineer', { run_id: 'r1', goal: 'add pagination' });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, new RegExp(`${job} is still running`));
  assert.equal(s.asks().length, 1, 'the second job was not started');

  assert.match((await s.tool('reverse_api_stop')).content[0].text, new RegExp(`Stopped ${job}`));
  assert.match((await s.tool('reverse_api_status', { job })).content[0].text, /Stopped before it finished\./);
  const again = await s.tool('reverse_api_engineer', { run_id: 'r1', goal: 'add pagination', fresh: true });
  assert.ok(!again.isError, again.content[0].text);
  // Started in the background, so it is asked a moment after the tool answers.
  for (let i = 0; i < 50 && s.asks().length < 2; i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(s.asks().at(-1), 'engineer r1 --prompt add pagination --json-stream --fresh');
});

test('a job that has written its result is over for every question, while its process winds down', async (t) => {
  // status said Finished from the result line while start asked only whether
  // the pid answered, so in that window a session told its job was done was
  // refused the next one as "still running". One answer now.
  const s = await server({ mode: 'linger' });
  t.after(s.close);
  const first = await s.tool('reverse_api_capture', { goal: 'prices' });
  const job = /^Started (job-\S+):/.exec(first.content[0].text)?.[1];
  assert.ok(job);
  const done = await ended(s);
  assert.match(done.content[0].text, /Finished\./);
  const second = await s.tool('reverse_api_engineer', { run_id: 'r9', goal: 'add pagination' });
  assert.ok(!second.isError, second.content[0].text);
  assert.match(second.content[0].text, /^Started job-/);
  // Both stand-ins sleep on after their result: end them rather than leave them.
  await s.tool('reverse_api_stop');
  await s.tool('reverse_api_stop', { job });
});

/** A modern request's `_meta`, from a client that declared MCP tasks. */
const TASKS_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

test('two captures asked for at once are one job and one MCP task, never two handles for one job', async (t) => {
  // Which job a capture's MCP task followed was read from a variable the
  // last start wrote, after the start had been awaited: two captures at
  // once both read the second job, and both were told they were following
  // it. And neither start saw the other's job, which is not written until
  // its process has started, so both ran: two browsers, two models' cost,
  // which is what one at a time is for.
  const s = await server({ mode: 'hang' });
  // Whatever started is stopped, before the server is: the stand-in would
  // sleep on for a minute. One hook, because hooks run in the order given.
  t.after(async () => {
    for (let i = 0; i < 3; i++) await s.tool('reverse_api_stop');
    s.close();
  });
  const both = /** @type {any[]} */ (await s.together([1, 2].map((n) => ({ method: 'tools/call', params: { name: 'reverse_api_capture', arguments: { goal: `prices ${n}` }, _meta: TASKS_META } }))));
  const handles = both.filter((r) => r.result?.resultType === 'task').map((r) => r.result.taskId);
  assert.equal(new Set(handles).size, handles.length, `two handles for one job: ${JSON.stringify(handles)}`);
  for (let i = 0; i < 50 && !existsSync(path.join(path.dirname(s.work), 'asked')); i++) await new Promise((res) => setTimeout(res, 20));
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(s.asks().filter((a) => a.startsWith('agent ')).length, 1, 'two captures ran at once');
  assert.equal(handles.length, 1, JSON.stringify(both).slice(0, 400));
  const refused = both.find((r) => r.result?.resultType !== 'task');
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, new RegExp(`^${handles[0]} is still running`));
});

test('an MCP task past its time ends, saying so, rather than being unknown', async (t) => {
  // It was "no such task" three hours on, as if it had never been made.
  // The job is real and its file is on the session's volume: the MCP task
  // ends, and says what is known.
  const s = await server();
  t.after(s.close);
  const dir = path.join(path.dirname(s.work), 'home', '.reverse-api', 'fleetwright-jobs');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  const id = 'job-00000000-0000-4000-8000-000000000001';
  // Started four hours ago, and its process is still there (this one's).
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, kind: 'capture', pid: process.pid, started: new Date(Date.now() - 4 * 3_600_000).toISOString(), goal: 'prices' }));
  writeFileSync(path.join(dir, `${id}.ndjson`), '{"event":"run_started","run_id":"r9"}\n');
  const r = /** @type {any} */ (await s.rpc('tasks/get', { taskId: id, _meta: TASKS_META }));
  assert.equal(r.result?.status, 'completed', JSON.stringify(r).slice(0, 300));
  assert.match(r.result.result.content[0].text, new RegExp(`^This MCP task stopped following ${id} after three hours`));
});

test('an MCP task that has ended says the same from then on, whatever the job does after', async (t) => {
  // Its answer was worked out again on every poll from the job as it then
  // was: one still running three hours on ended saying this stopped
  // following it, and when the job then finished, the same handle said
  // "Finished", a second end. The first end is kept in the job's file, as a
  // cancel's mark is, and answered as it was (SEP-2663: an end is final).
  const s = await server();
  t.after(s.close);
  const dir = path.join(path.dirname(s.work), 'home', '.reverse-api', 'fleetwright-jobs');
  const { appendFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(dir, { recursive: true });
  const id = 'job-00000000-0000-4000-8000-000000000002';
  // Started four hours ago, and its process is still there (this one's).
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, kind: 'capture', pid: process.pid, started: new Date(Date.now() - 4 * 3_600_000).toISOString(), goal: 'prices' }));
  writeFileSync(path.join(dir, `${id}.ndjson`), '{"event":"run_started","run_id":"r9"}\n');
  const get = async () => /** @type {any} */ (await s.rpc('tasks/get', { taskId: id, _meta: TASKS_META })).result;
  const first = await get();
  assert.equal(first?.status, 'completed', JSON.stringify(first).slice(0, 300));
  assert.match(first.result.content[0].text, new RegExp(`^This MCP task stopped following ${id} after three hours`));
  // The job finishes after all.
  appendFileSync(path.join(dir, `${id}.ndjson`), '{"event":"result","status":"ok","run_id":"r9","script_path":"/root/.reverse-api/runs/scripts/r9/api_client.py"}\n');
  assert.match((await s.tool('reverse_api_status', { job: id })).content[0].text, /Finished\./);
  const later = await get();
  assert.equal(later.result.content[0].text, first.result.content[0].text);
  assert.deepEqual(later, first);
});

test('earlier runs are read through the CLI\'s own JSON', async (t) => {
  const s = await server();
  t.after(s.close);
  assert.deepEqual(JSON.parse((await s.tool('reverse_api_runs', { search: 'jobs', limit: 5 })).content[0].text), [{ run_id: 'r1', prompt: 'jobs' }]);
  assert.deepEqual(JSON.parse((await s.tool('reverse_api_show', { run_id: 'r1' })).content[0].text), { run_id: 'r1', har_entries: 12 });
  assert.deepEqual(s.asks(), ['list --json --search jobs --limit 5', 'show r1 --json']);
  assert.equal((await s.tool('reverse_api_capture', {})).isError, true);
});
