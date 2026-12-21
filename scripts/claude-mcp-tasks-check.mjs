#!/usr/bin/env node
// MCP tasks, through the Claude Code this repository pins, against the real
// fleet MCP server (docs/mcp.md, "MCP tasks").
//
//   node scripts/claude-mcp-tasks-check.mjs
//
// Asked for as: "How to send a notification to the mcp caller when its
// requested action was completed?" The answer the fleet gives is an MCP task
// (`io.modelcontextprotocol/tasks`, 2026-07-28), and whether it reaches the
// model is a fact about one release of somebody else's client. It was
// measured by hand on 2.1.346 and 2.1.353 before anything was built on it;
// this holds the pinned release to it on every pull request, so a Renovate
// bump that changes it is red on its own.
//
// The dialog check's sibling (scripts/claude-dialog-check.mjs has the why of
// all of this): the pinned release fetched the same way, a stub model on
// loopback, a network namespace of its own where one can be made, and
// nothing to bill. The MCP server is the real `bin/fleetwright-mcp`; behind
// it, the real coordinator core and its routes, served on loopback, with one
// stand-in box that answers as a sidecar does and says, a few seconds later,
// that the message was typed or the session came back to its prompt.
//
// WHAT FAILS IT, each named on the line that fails:
//
//   p         `claude -p`: the CLI asks `server/discover` first and the
//             server answers in the 2026-07-28 revision; the call declares
//             no MCP tasks, so it is answered as it always was, with no
//             handle and no `tasks/get`
//   send      a terminal session: a `fleet_send` that has to wait is a
//             handle, the CLI polls `tasks/get`, and when the box says the
//             message was typed, and not before, the model is sent a turn of
//             its own, with nobody typing, holding the fleet's sentence and
//             never the message's words
//   start     the same for a `fleet_start` that went to work, when the box
//             says the session is back at its prompt
//   quiet     the watcher's `notifications/message`, which the modern
//             revision forbids unasked, is nowhere on the wire
//
// About seventy seconds once the binary is on disk: most of it is the CLI's
// own poll interval, which the server sets.

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { newSession, sendKeys, tmux, captureScreen, typeText } from '../src/core/tmux.js';
import { claudeCodeVersion, fetchBinary, canIsolate, makeWorld, endRun, versionOf, shq, EXITED } from './claude-dialog-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = fileURLToPath(import.meta.url);

/** The words sent to the session. Never to reach the model in a notification. */
const MESSAGE = 'MCP-TASKS-CHECK-WORDS: rebase onto main and run the tests';
/** How long after the call the stand-in box says it is done. */
const DONE_AFTER_MS = 4_000;
/** Longest a terminal session may take to draw, and then to be told. */
const FIRST_DRAW_MS = 120_000;
const TOLD_MS = 60_000;

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `--tee <log> <server>`: run the real server between the CLI and the log,
 * so every line each way is on the record. The CLI starts this as its MCP
 * server; this starts `bin/fleetwright-mcp`.
 */
function tee(log, server) {
  const child = spawn(process.execPath, [server], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.on('data', (c) => appendFileSync(log, String(c).split('\n').filter(Boolean).map((l) => `${new Date().toISOString()} ERR ${JSON.stringify(l)}\n`).join('')));
  const stamp = () => new Date().toISOString();
  if (process.env.MCP_TASKS_CHECK_DEBUG) appendFileSync(log, `${stamp()} ENV ${JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => /proxy|NODE|FLEET/i.test(k))))}\n`);
  process.stdin.on('data', (c) => { appendFileSync(log, String(c).split('\n').filter(Boolean).map((l) => `${stamp()} >>> ${l}\n`).join('')); child.stdin.write(c); });
  process.stdin.on('end', () => child.stdin.end());
  child.stdout.on('data', (c) => { appendFileSync(log, String(c).split('\n').filter(Boolean).map((l) => `${stamp()} <<< ${l}\n`).join('')); process.stdout.write(c); });
  child.on('close', (code) => process.exit(code ?? 0));
}

/**
 * The real coordinator core and its routes on loopback, with one stand-in
 * box. Only what the MCP server asks: who the credential is, an intent, and
 * the MCP task routes.
 */
async function startFleet() {
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const { mcpTasksRoute } = await import('../src/fleet/coordinator/mcp-tasks.js');
  const { PROTOCOL_VERSION } = await import('../src/fleet/protocol/intents.js');
  const core = new CoordinatorCore({ logger: { info() {}, warn() {}, error() {}, debug() {} } });
  const who = { email: 'owner@example.test', admin: false };
  const token = 'fwk_mcp_tasks_check';
  /** @type {Record<string, any>} */
  const sessions = { probe: { name: 'probe', status: 'running', createdBy: `fleet:${who.email}`, createdAt: 1 } };
  /** What the stand-in box did, in order, for the report. @type {string[]} */
  const did = [];
  const health = () => core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box', health: { hostId: 'box', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: Object.keys(sessions).length, free: 3, resumable: [], sessions: Object.values(sessions), loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true } });
  // Every send gets an id of its own, as a real box gives one. The
  // coordinator remembers for ten minutes what a box said about each message,
  // by box, id and sender, so a task can end on a delivery that came before
  // it was asked about. One id for every send let the terminal session's task
  // end at once on the `-p` run's delivery, and the send line pass on the
  // wrong event.
  let sends = 0;
  /** Sends the box has not yet said were typed. */
  let untyped = 0;
  core.hostConnected('box', (/** @type {any} */ msg) => {
    if (msg.kind !== 'intent') return;
    /** @type {any} */
    let reply = { ok: true, text: 'done' };
    if (msg.verb === 'send') {
      const messageId = `check-msg-${++sends}`;
      reply = { ok: true, text: '"probe" is working, so nothing was typed. Your message is next in line and is typed when it is back at its prompt.', sent: 'queued', position: 1, queuedMessages: 1, why: 'working', messageId };
      did.push(`send: queued, as ${messageId}`);
      untyped += 1;
      setTimeout(() => {
        untyped -= 1;
        did.push(`send: the box says ${messageId} was typed`);
        void core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'event', event: 'session.message-delivered', name: 'probe', by: `fleet:${who.email}`, bytes: Buffer.byteLength(String(msg.params?.text ?? '')), waitedMs: DONE_AFTER_MS, interrupted: false, confirmed: 'hook', messageId });
      }, DONE_AFTER_MS);
    } else if (msg.verb === 'start') {
      const name = String(msg.params?.name || 'job');
      sessions[name] = { name, status: 'running', createdBy: `fleet:${who.email}`, createdAt: Date.now() };
      reply = { ok: true, text: `Started ${name} in /work.`, sessions: [sessions[name]] };
      did.push(`start: ${name} is working`);
      setTimeout(() => void health(), 50);
      setTimeout(() => {
        did.push(`start: the box says ${name} is back at its prompt`);
        sessions[name] = { ...sessions[name], atRest: true, readyAt: Date.now() };
        void health();
        void core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'event', event: 'session.ready', name, text: 'is back at its prompt', tasked: true });
      }, DONE_AFTER_MS);
    } else if (msg.verb === 'status' || msg.verb === 'list') {
      reply = { ok: true, text: 'sessions', sessions: Object.values(sessions).filter((s) => !msg.params?.name || s.name === msg.params.name) };
    }
    queueMicrotask(() => void core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ...reply }));
  });
  await health();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    const answer = (/** @type {number} */ status, /** @type {any} */ json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.headers.authorization !== `Bearer ${token}`) return answer(401, { ok: false });
    const url = new URL(String(req.url), 'http://fleet');
    if (url.pathname === '/api/me') return answer(200, { email: who.email });
    if (url.pathname === '/api/intent') return answer(200, await core.dispatch({ verb: body.verb, params: body.params ?? {}, actor: who.email, requester: who, preferHost: body.host }));
    if (url.pathname.startsWith('/api/mcp/tasks')) {
      const a = await mcpTasksRoute(core, String(req.method), url.pathname, who, async () => body);
      if (a) return answer(a.status, a.body);
    }
    return answer(404, { ok: false });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  /** Resolves once the box has said every message so far was typed. */
  const typed = async () => { while (untyped > 0) await sleep(100); };
  return { origin: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`, token, did, typed, close: () => server.close() };
}

/**
 * The model, on loopback: asked to send, it calls fleet_send; asked to
 * start, fleet_start; given a tool's result, it says it saw it. Every request
 * is kept with the text of its last user turn, so the check can say what the
 * model was sent and when.
 */
async function startStub() {
  /** @type {Array<{ at: number, user: string, kind: string }>} */
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"stub"}}');
        return;
      }
      /** @type {any} */
      let ask = {};
      try { ask = JSON.parse(raw); } catch {}
      const content = (/** @type {any} */ m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }]);
      const turns = (ask.messages ?? []).filter((/** @type {any} */ m) => m.role === 'user' || m.role === 'assistant');
      const last = turns.at(-1);
      const blocks = last ? content(last) : [];
      const user = last?.role === 'user' ? blocks.map((/** @type {any} */ c) => (c.type === 'text' ? c.text : c.type === 'tool_result' ? `[tool_result ${JSON.stringify(c.content)}]` : '')).join('\n') : '';
      const offered = new Set((ask.tools ?? []).map((/** @type {any} */ t) => t.name));
      const calledBefore = (/** @type {string} */ name) => turns.some((/** @type {any} */ m) => m.role === 'assistant' && content(m).some((/** @type {any} */ c) => c.type === 'tool_use' && c.name === name));
      const plain = user.replace(/<system-reminder>[^]*?<\/system-reminder>/g, '').trim();
      /** @type {any} */
      let block = { type: 'text', text: 'Noted.' };
      let kind = 'other';
      const want = /send the message/i.test(plain) ? 'mcp__fleetwright__fleet_send' : /start the job/i.test(plain) ? 'mcp__fleetwright__fleet_start' : null;
      if (blocks.some((/** @type {any} */ c) => c.type === 'tool_result')) {
        kind = 'tool-result';
        // A ToolSearch answered: now the tool it found.
        const searched = turns.findLast((/** @type {any} */ m) => m.role === 'assistant' && content(m).some((/** @type {any} */ c) => c.type === 'tool_use' && c.name === 'ToolSearch'));
        const target = searched ? content(searched).find((/** @type {any} */ c) => c.name === 'ToolSearch')?.input?.query?.replace('select:', '') : null;
        if (target && offered.has(target) && !calledBefore(target)) block = callTool(target, requests.length);
        else block = { type: 'text', text: 'I have the tool result.' };
      } else if (/<task-notification>/.test(user)) {
        kind = 'task-notification';
        block = { type: 'text', text: 'The MCP task is done.' };
      } else if (want && !calledBefore(want)) {
        kind = 'asked';
        block = offered.has(want) ? callTool(want, requests.length) : offered.has('ToolSearch') ? { type: 'tool_use', id: `toolu_search_${requests.length}`, name: 'ToolSearch', input: { query: `select:${want}`, max_results: 1 } } : { type: 'text', text: 'No such tool.' };
      }
      requests.push({ at: Date.now(), user, kind });
      const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: 1, output_tokens: 1 };
      const id = `msg_mcp_tasks_check_${requests.length}`;
      if (!ask.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: ask.model, content: [block], stop_reason: stop, usage }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (/** @type {string} */ type, /** @type {object} */ data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage } });
      if (block.type === 'tool_use') {
        event('content_block_start', { index: 0, content_block: { ...block, input: {} } });
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
      }
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  return { port: /** @type {import('node:net').AddressInfo} */ (server.address()).port, requests, close: () => server.close() };
}

/** @param {string} name @param {number} n */
function callTool(name, n) {
  const input = name.endsWith('fleet_send') ? { name: 'probe', text: MESSAGE } : { name: 'job', task: 'run the tests and report what failed', host: 'box' };
  return { type: 'tool_use', id: `toolu_mcp_tasks_check_${n}`, name, input };
}

/** The `<task-notification>` in what the model was sent, on one line. @param {string} text */
function notification(text) {
  const m = /<task-notification>[^]*?<\/task-notification>/.exec(text);
  return (m ? m[0] : text).replace(/\s+/g, ' ').slice(0, 1200);
}

/** Every line on the wire, each way, as JSON. @param {string} log */
function wire(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => {
    const [at, dir, ...rest] = l.split(' ');
    try {
      return { at: Date.parse(at), dir, m: JSON.parse(rest.join(' ')) };
    } catch {
      return { at: Date.parse(at), dir, m: null };
    }
  });
}

/**
 * @param {string} bin
 * @param {{ pinned: string|null, network: string }} how
 */
async function check(bin, { pinned, network }) {
  const says = versionOf(bin);
  if (pinned && says !== pinned) {
    console.error(`Fetched Claude Code ${pinned} and the binary says it is ${says ?? 'an unknown version'}.`);
    return 1;
  }
  const label = pinned ? `Claude Code ${pinned}, as pinned` : `Claude Code ${says ?? '(it does not say which)'} (${bin})`;
  const ci = Boolean(process.env.GITHUB_ACTIONS);
  console.log(`${label}, given MCP tasks by the fleet's MCP server. Network: ${network}.`);
  const fleet = await startFleet();
  const stub = await startStub();
  const world = makeWorld(bin, stub.port);
  process.env.TMUX_TMPDIR = world.dirs.tmp;
  delete process.env.TMUX;
  process.on('exit', () => void tmux(['kill-server']));
  const log = (/** @type {string} */ run) => path.join(world.dirs.root, `wire-${run}.log`);
  /** The MCP config for one run: the real server, through this file's tee. @param {string} run */
  const config = (run) => {
    const file = path.join(world.dirs.root, `mcp-${run}.json`);
    writeFileSync(file, JSON.stringify({ mcpServers: { fleetwright: { type: 'stdio', command: process.execPath, args: [SELF, '--tee', log(run), path.join(ROOT, 'bin/fleetwright-mcp')], env: { FLEETWRIGHT_COORDINATOR_URL: fleet.origin, FLEETWRIGHT_CREDENTIAL: fleet.token, FLEETWRIGHT_MCP_WATCH_SECONDS: '1' } } } }));
    return file;
  };
  const tools = 'mcp__fleetwright__fleet_send,mcp__fleetwright__fleet_start';
  const env = { ...world.env, ENABLE_TOOL_SEARCH: 'false' };

  /** @type {string[]} */
  const problems = [];
  /** @param {string} what @param {boolean} ok @param {string} [detail] */
  const hold = (what, ok, detail = '') => {
    if (!ok) problems.push(what);
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok && detail) console.log(detail.split('\n').slice(0, 30).map((l) => `         ${l}`).join('\n'));
    return ok;
  };

  // p: `claude -p`, which declares no MCP tasks.
  // NOT spawnSync: the stub and the fleet answer from this process, and a
  // synchronous child would hold its event loop for as long as the CLI waited
  // on them.
  const p = await new Promise((resolve) => {
    const child = spawn(bin, ['-p', 'send the message', '--mcp-config', config('p'), '--strict-mcp-config', '--allowedTools', tools, '--output-format', 'json'], { cwd: world.dirs.trusted, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => child.kill('SIGKILL'), FIRST_DRAW_MS);
    child.on('close', (status) => { clearTimeout(timer); resolve({ stdout, stderr, status, error: null }); });
  });
  const pw = wire(log('p'));
  const discover = pw.find((x) => x.dir === '>>>' && x.m?.method === 'server/discover');
  const discovered = discover && pw.find((x) => x.dir === '<<<' && x.m?.id === discover.m.id);
  hold('p: the CLI asks server/discover first, and the server answers in 2026-07-28', Boolean(discovered?.m?.result?.supportedVersions?.includes('2026-07-28')), String(JSON.stringify(pw.slice(0, 3).map((x) => x.m))).slice(0, 600));
  const pCall = pw.find((x) => x.dir === '>>>' && x.m?.method === 'tools/call');
  const pAnswer = pCall && pw.find((x) => x.dir === '<<<' && x.m?.id === pCall.m.id);
  hold('p: the call declares no MCP tasks, and is answered as it always was', Boolean(pCall && !pCall.m.params?._meta?.['io.modelcontextprotocol/clientCapabilities']?.extensions?.['io.modelcontextprotocol/tasks'] && pAnswer?.m?.result?.resultType === 'complete' && /next in line/.test(pAnswer.m.result.content?.[0]?.text ?? '')), `${String(p.stdout ?? '').slice(0, 400)}${String(p.stderr ?? '').slice(0, 400)}${p.error ? `\n${p.error.message}` : ''}\nthe wire: ${pw.map((x) => `${x.dir} ${JSON.stringify(x.m).slice(0, 200)}`).join('\n')}\nthe model: ${stub.requests.map((r) => `${r.kind}: ${r.user.slice(0, 200)}`).join('\n')}`);
  hold('p: no tasks/get', !pw.some((x) => x.m?.method === 'tasks/get'));

  // send and start: one terminal session, as the fleet runs one. Not before
  // the box has said the `-p` run's message was typed: told any later, it
  // could land inside the CLI's poll interval and a turn about it would look
  // on time. Told first, a turn about it is at once, and the send line says so.
  await fleet.typed();
  const vars = Object.entries(env).map(([k, v]) => `${k}=${shq(String(v))}`).join(' ');
  newSession({ name: 'tasks', cwd: world.dirs.trusted, command: `env -i TERM="$TERM" ${vars} ${shq(bin)} --mcp-config ${shq(config('t'))} --strict-mcp-config --allowedTools ${shq(tools)}; echo "${EXITED} with $?]"; sleep 3600` });
  const screen = () => captureScreen('tasks');
  const show = (/** @type {string} */ title) => {
    console.log(ci ? `::group::${title}` : `--- ${title}`);
    console.log(screen().replace(/\n+$/, ''));
    if (ci) console.log('::endgroup::');
  };
  for (const end = Date.now() + FIRST_DRAW_MS; Date.now() < end && !/❯|>\s*$/m.test(screen()); await sleep(250)) if (screen().includes(EXITED)) break;
  await sleep(3_000);
  /**
   * Ask for one call, and wait for the model to be told it is done in a
   * turn of its own. Returns that request, or null.
   * @param {string} words @param {RegExp} told
   */
  const ask = async (words, told) => {
    const from = stub.requests.length;
    await typeText('tasks', words);
    await sleep(300);
    sendKeys('tasks', ['Enter']);
    const typedAt = Date.now();
    for (const end = Date.now() + TOLD_MS; Date.now() < end; await sleep(250)) {
      const got = stub.requests.slice(from).find((r) => r.kind === 'task-notification' && told.test(r.user));
      if (got) return { got, typedAt };
    }
    return { got: null, typedAt };
  };

  const sent = await ask('send the message', /was typed at its prompt/);
  show('after send the message');
  const tw = () => wire(log('t'));
  const handle = tw().find((x) => x.dir === '<<<' && x.m?.result?.resultType === 'task');
  hold('send: a fleet_send that has to wait is answered with an MCP task handle', Boolean(handle), readFileSync(log('t'), 'utf8').split('\n').filter((l) => / (ERR|ENV) |tools\/call|"id":1,/.test(l)).join('\n').slice(0, 3000));
  hold('send: the CLI polls tasks/get', tw().some((x) => x.dir === '>>>' && x.m?.method === 'tasks/get'));
  // Timed from the call on the wire, and no sooner than the box says the
  // message was typed: a turn any earlier was about some other message, and
  // must not pass for this one.
  const sendCall = tw().find((x) => x.dir === '>>>' && x.m?.method === 'tools/call' && x.m.params?.name === 'fleet_send');
  const sendAfter = sent.got && sendCall ? sent.got.at - sendCall.at : null;
  hold(`send: the model is told, in a turn of its own and no sooner than ${DONE_AFTER_MS / 1000} s after the call, that the message was typed`, sendAfter !== null && sendAfter >= DONE_AFTER_MS, `${sendAfter === null ? (sendCall ? 'no such turn' : 'no fleet_send call on the wire') : `the turn came ${(sendAfter / 1000).toFixed(1)} s after the call, before the box could have said this message was typed`}\n${stub.requests.map((r) => `${r.kind}: ${r.user.slice(0, 160)}`).join('\n')}`);
  if (sent.got) {
    console.log(`         the model was sent, ${((sent.got.at - (sendCall?.at ?? sent.typedAt)) / 1000).toFixed(1)} s after the call, with nothing typed: ${notification(sent.got.user)}`);
    hold('send: and never the message’s words', !sent.got.user.includes('MCP-TASKS-CHECK-WORDS'));
  }

  const started = await ask('start the job', /is back at its prompt after working/);
  show('after start the job');
  hold('start: the model is told, in a turn of its own, that the session is back at its prompt', Boolean(started.got), stub.requests.map((r) => `${r.kind}: ${r.user.slice(0, 160)}`).join('\n'));
  if (started.got) console.log(`         the model was sent, ${((started.got.at - started.typedAt) / 1000).toFixed(1)} s after the call, with nothing typed: ${notification(started.got.user)}`);

  const all = [...pw, ...tw()];
  hold('quiet: no notifications/message anywhere on the wire', !all.some((x) => x.m?.method === 'notifications/message'), JSON.stringify(all.filter((x) => x.m?.method === 'notifications/message').map((x) => x.m)).slice(0, 400));
  console.log(`  the stand-in box: ${fleet.did.join('; ')}`);

  const cleanup = await endRun(world.dirs);
  if (cleanup) console.log(`::warning::${cleanup}`);
  stub.close();
  fleet.close();
  if (problems.length) {
    console.error(`\n${label} did not take MCP tasks as the fleet's server gives them:`);
    for (const p of problems) console.error(`  ${p}`);
    console.error('The server half is src/mcp/server.js and sandbox/mcp-wire.mjs; the coordinator half src/fleet/coordinator/mcp-tasks.js.');
    return 1;
  }
  console.log(`${label}: an MCP task is followed, and its result reaches the model in a turn of its own.`);
  return 0;
}

async function main() {
  const [flag, a, b] = process.argv.slice(2);
  if (flag === '--tee') return tee(/** @type {string} */ (a), /** @type {string} */ (b));
  if (flag === '--isolated') {
    process.exit(await check(/** @type {string} */ (a), { pinned: process.env.CLAUDE_BIN ? null : claudeCodeVersion(), network: 'none, a network namespace with only its own loopback' }));
  }
  const version = claudeCodeVersion();
  const bin = process.env.CLAUDE_BIN || fetchBinary(version);
  const isolated = canIsolate();
  if (isolated.ok) {
    const r = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', process.execPath, SELF, '--isolated', bin], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  const network = `not isolated (${isolated.why}); every request but the stub's goes to a proxy at 127.0.0.1:9, where nothing listens, and there is no login, key or token to send`;
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=MCP tasks check not network-isolated::${network}`);
  process.exit(await check(bin, { pinned: process.env.CLAUDE_BIN ? null : version, network }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
