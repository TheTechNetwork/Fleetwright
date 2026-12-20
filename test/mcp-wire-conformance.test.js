// Every MCP server this repository ships, held to one script at its wire
// (docs/mcp.md, "Two eras"; sandbox/mcp-wire.mjs).
//
//   node --test test/mcp-wire-conformance.test.js
//
// The servers share their protocol plumbing so that they cannot come to
// disagree again, and this is what says they do not: each is started as the
// program a client starts, and each is asked the same questions over stdio.
// The legacy handshake answers a version the server supports, never an echo;
// the modern revision's `server/discover`, its `-32022`, and `resultType` on
// every result; an unknown method; a message with no `jsonrpc`; a line that
// is not JSON; a batch, by era; a cancel during a slow call, with a `ping`
// answered meanwhile; and, where a server offers MCP tasks, a round trip.
//
// Each server is a row in SERVERS, with what is its own: how it is started,
// what it answers an unknown tool with, which call is slow, and its MCP task.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { Coordinator } from './helpers/node-coordinator.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { FleetAsks, HookSocketServer } from '../src/core/hook-socket.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUIET = { info() {}, warn() {}, error() {}, debug() {} };
const MODERN = '2026-07-28';
/** @param {boolean} [tasks] */
const meta = (tasks = false) => ({
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'conformance', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {},
});

/**
 * A server, started as a client starts it, and a way to talk to it: `ask`
 * for a request and its reply, `send` for anything, `lines` for every line
 * it wrote. `node`, Node's own options before the file, for a clock a test
 * moves (test/helpers/clock-file.mjs).
 *
 * @param {string} file @param {Record<string, string>} env @param {string[]} [node]
 */
function stdio(file, env, node = []) {
  const child = spawn(process.execPath, [...node, file], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  /** @type {any[]} */
  const lines = [];
  /** @type {Array<{ match: (m: any) => boolean, resolve: (m: any) => void }>} */
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const m = JSON.parse(line);
    lines.push(m);
    const at = waiting.findIndex((w) => w.match(m));
    if (at >= 0) waiting.splice(at, 1)[0].resolve(m);
  });
  /** @param {any} m */
  const send = (m) => child.stdin.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  /** @param {(m: any) => boolean} match */
  const next = (match) => new Promise((resolve, reject) => {
    const have = lines.find(match);
    if (have) return resolve(have);
    const timer = setTimeout(() => reject(new Error('no answer in 10 s')), 10_000);
    waiting.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
  });
  let id = 1000;
  /** @param {string} method @param {any} [params] */
  const ask = (method, params) => {
    const n = ++id;
    send({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) });
    return next((m) => m.id === n);
  };
  return { send, ask, next, lines, close: () => child.kill() };
}

/**
 * A coordinator on loopback with one box, `box`, at this protocol, holding a
 * session of the owner's that is working, and answering as a sidecar does.
 *
 * @param {import('node:test').TestContext} t
 */
async function fleet(t) {
  const before = { ...process.env };
  process.env.FLEETWRIGHT_AUTH_ISSUERS = 'https://accounts.google.com';
  process.env.FLEETWRIGHT_AUTH_AUDIENCES = 'conformance';
  process.env.FLEETWRIGHT_AUTH_ALLOW = 'owner@example.com';
  const c = new Coordinator({ logger: QUIET });
  const port = await c.listen(0, '127.0.0.1');
  t.after(async () => {
    await c.close();
    process.env = before;
  });
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'an MCP client');
  const session = { name: 'probe', status: 'running', createdBy: 'fleet:owner@example.com', createdAt: 1 };
  c.core.hostConnected('box', (/** @type {any} */ msg) => {
    if (msg.kind !== 'intent') return;
    const reply = msg.verb === 'send'
      ? { ok: true, text: 'probe is working, so nothing was typed. Your message is next in line.', sent: 'queued', position: 1, queuedMessages: 1, why: 'working', messageId: 'msg-1' }
      : { ok: true, text: 'probe', sessions: [session] };
    queueMicrotask(() => void c.core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ...reply }));
  });
  await c.core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box', health: { hostId: 'box', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: 1, free: 4, resumable: [], sessions: [session], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true } });
  return { c, base: `http://127.0.0.1:${port}`, token };
}

/**
 * A session's own socket, as the box opens one for a session in a tree,
 * answered here as the fleet answers its asks: a start names the child it
 * started, and the list says what state each child is in, which a test may
 * change (src/core/hook-socket.js, FleetAsks).
 *
 * @param {import('node:test').TestContext} t
 */
async function sessionSocket(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-wire-'));
  const fleetAsks = new FleetAsks({ record: () => ({ tree: 'k3J9-xQ2_mZ8vR4tL7wN1pYb', treeDepth: 0 }) });
  const hooks = new HookSocketServer({ dir, onSessionStart: () => ({ ok: true }), fleetAsks });
  const sock = await hooks.open('root-1');
  // `gone`, when a test sets it, leaves the child out of the list, as the
  // box's list does once a session has been forgotten.
  const child = { name: 'kid-2', hostId: 'box-c', depth: 1, title: null, state: 'running', gone: false };
  let open = true;
  void (async () => {
    while (open) {
      for (const a of await fleetAsks.collect(200)) {
        if (a.op === 'start') fleetAsks.answer(a.id, { ok: true, text: 'Started kid-2 on box-c.', started: { name: child.name, hostId: child.hostId } });
        else if (a.op === 'list') fleetAsks.answer(a.id, child.gone ? { ok: true, text: 'Nothing in this tree.', sessions: [] } : { ok: true, text: `kid-2 on box-c, ${child.state}.`, sessions: [{ name: child.name, hostId: child.hostId, depth: child.depth, title: child.title, state: child.state }] });
        else fleetAsks.answer(a.id, { ok: true, text: 'done' });
      }
    }
  })();
  t.after(() => {
    open = false;
    hooks.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  return { sock, child };
}

/**
 * A home and a PATH for the reverse API server, with a stand-in
 * reverse-api-engineer that answers as the real one does: `list` slowly,
 * so there is a call to cancel; a first capture that ends at once, since one
 * job runs at a time; and later ones that end once `finish` is called, with
 * a client (test/reverse-api-mcp.test.js has the real shapes).
 *
 * @param {import('node:test').TestContext} t
 */
function reverseApiWorld(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-wire-rae-'));
  const bin = path.join(dir, 'bin');
  const home = path.join(dir, 'home');
  for (const d of [bin, home]) mkdirSync(d, { recursive: true });
  const finish = path.join(dir, 'finish');
  writeFileSync(path.join(bin, 'reverse-api-engineer'), `#!/bin/sh
case "$1" in
  list) sleep 30; echo '[]'; exit 0 ;;
esac
echo '{"event":"run_started","run_id":"r9"}'
# The first capture ends at once; the next waits to be told, or for the
# test's directory to go, so a test that fails first leaves nothing running.
if [ -e '${finish}.first' ]; then while [ ! -e '${finish}' ] && [ -d '${dir}' ]; do sleep 0.1; done; else : > '${finish}.first'; fi
echo '{"event":"result","status":"ok","run_id":"r9","script_path":"/root/.reverse-api/runs/scripts/r9/api_client.py"}'
`);
  chmodSync(path.join(bin, 'reverse-api-engineer'), 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { env: { HOME: home, PATH: `${bin}:${process.env.PATH}` }, finish: () => writeFileSync(finish, '') };
}

/**
 * @typedef {object} Server
 * @property {string} name
 * @property {(t: import('node:test').TestContext) => Promise<{ server: ReturnType<typeof stdio>, finish?: (ask: ReturnType<typeof stdio>['ask']) => Promise<void>, done?: (ask: ReturnType<typeof stdio>['ask'], said: any) => Promise<void> }>} start
 *   `finish` ends the work an MCP task follows, and returns once it has; `done` does that and holds the MCP task to what it then says
 * @property {'isError'|number} unknownTool   what an unknown tool is answered with
 * @property {{ name: string, arguments: any }} slow  a call that takes long enough to cancel
 * @property {{ name: string, arguments: any }|null} task  a call answered with an MCP task, where one is
 * @property {(ask: ReturnType<typeof stdio>['ask'], plain: any) => Promise<void>} [settle]  waits out what the plain call of the task began, where it began something the task call would meet
 * @property {string} [strictTool]  a tool that refuses an argument it does not declare, for the names below
 */

/**
 * NAMES EVERY PLAIN OBJECT ALREADY HAS. A method, a tool or an argument named
 * one of these was looked up on a table that inherits them: `constructor`
 * reached Object and was called with the client's params, which answered
 * them back as a result; `hasOwnProperty` and `__proto__` were a -32603; and
 * an argument called `constructor` passed a schema that does not declare it
 * (CodeQL, "Unvalidated dynamic method call", sandbox/mcp-wire.mjs). Each is
 * answered as the unknown name it is.
 */
const INHERITED = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', '__defineGetter__'];

/** @type {Server[]} */
const SERVERS = [
  {
    name: 'the fleet (bin/fleetwright-mcp)',
    start: async (t) => {
      const { base, token, c } = await fleet(t);
      const server = stdio(path.join(root, 'bin/fleetwright-mcp'), { FLEETWRIGHT_COORDINATOR_URL: base, FLEETWRIGHT_CREDENTIAL: token, FLEETWRIGHT_MCP_WATCH_SECONDS: '0' });
      t.after(() => server.close());
      // The box says the message was typed.
      const finish = () => c.core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'event', event: 'session.message-delivered', name: 'probe', by: 'fleet:owner@example.com', bytes: 5, waitedMs: 2000, confirmed: 'hook', messageId: 'msg-1' });
      return {
        server,
        finish,
        // And the MCP task ends, in the feed's words.
        done: async (ask, said) => {
          await finish();
          const r = await ask('tasks/get', { taskId: said.taskId, _meta: meta(true) });
          assert.equal(r.result.status, 'completed', JSON.stringify(r));
          assert.match(r.result.result.content[0].text, /was typed at its prompt after waiting 2 seconds, and the session took it\.$/);
        },
      };
    },
    // A DELIBERATE DEVIATION, recorded in docs/mcp.md: the spec says -32602,
    // and this server answers a tool result that names the lift.
    unknownTool: 'isError',
    strictTool: 'fleet_status',
    slow: { name: 'fleet_await', arguments: { name: 'probe', seconds: 300 } },
    task: { name: 'fleet_send', arguments: { name: 'probe', text: 'hello' } },
  },
  {
    name: 'a session’s tool for starting sessions (sandbox/session-fleet-mcp.mjs)',
    start: async (t) => {
      const { sock, child } = await sessionSocket(t);
      const server = stdio(path.join(root, 'sandbox/session-fleet-mcp.mjs'), { AGENT_SESSION_HOOK_SOCKET: sock });
      t.after(() => server.close());
      return {
        server,
        finish: async () => {
          child.state = 'ready';
        },
        // The child comes back to its prompt: the next poll says so.
        done: async (ask, said) => {
          child.state = 'ready';
          const r = await ask('tasks/get', { taskId: said.taskId, _meta: meta(true) });
          assert.equal(r.result.status, 'completed', JSON.stringify(r));
          assert.match(r.result.result.content[0].text, /^kid-2 on box-c is back at its prompt after working\./);
        },
      };
    },
    unknownTool: -32602,
    strictTool: 'fleet_session_list',
    slow: { name: 'fleet_session_wait', arguments: { name: 'kid-2', seconds: 600 } },
    task: { name: 'fleet_session_start', arguments: { task: 'write the docs' } },
  },
  {
    name: 'the reverse API, in the browser image (sandbox/reverse-api-mcp.mjs)',
    start: async (t) => {
      const world = reverseApiWorld(t);
      const server = stdio(path.join(root, 'sandbox/reverse-api-mcp.mjs'), world.env);
      t.after(() => server.close());
      return {
        server,
        // The job ends, and has, once the server's own status says Finished.
        finish: async (ask) => {
          world.finish();
          /** @type {any} */
          let r = null;
          for (let i = 0; i < 100 && !/\nFinished\./.test(r?.result?.content?.[0]?.text ?? ''); i++) {
            if (r) await new Promise((resolve) => setTimeout(resolve, 100));
            r = await ask('tools/call', { name: 'reverse_api_status', arguments: {}, _meta: meta() });
          }
          assert.match(r.result.content[0].text, /\nFinished\./, JSON.stringify(r).slice(0, 300));
        },
        // The job ends with a client: the next poll says so, as status would.
        done: async (ask, said) => {
          assert.match(said.taskId, /^job-[0-9a-f-]{36}$/, 'a job id an MCP task can use is unguessable');
          world.finish();
          /** @type {any} */
          let r = null;
          for (let i = 0; i < 50 && r?.result?.status !== 'completed'; i++) {
            r = await ask('tasks/get', { taskId: said.taskId, _meta: meta(true) });
            if (r.result?.status !== 'completed') await new Promise((resolve) => setTimeout(resolve, 100));
          }
          assert.equal(r.result.status, 'completed', JSON.stringify(r));
          assert.match(r.result.result.content[0].text, /Finished\./);
          assert.equal(r.result.result.isError, undefined);
        },
      };
    },
    // ONE JOB AT A TIME, as before MCP tasks: the plain capture below starts
    // a job and returns, and the capture as a task is refused while that job
    // runs. The stand-in's first job ends at once, but "at once" is a process
    // starting and writing, which a loaded runner can stretch past the next
    // call. So the plain job is waited out, through the server's own status,
    // which says Finished exactly when start stops counting the job.
    settle: async (ask, plain) => {
      const job = /Started (job-[0-9a-f-]{36})/.exec(plain.result.content[0].text)?.[1];
      assert.ok(job, JSON.stringify(plain).slice(0, 300));
      /** @type {any} */
      let r = null;
      for (let i = 0; i < 100 && !/\nFinished\./.test(r?.result?.content?.[0]?.text ?? ''); i++) {
        if (r) await new Promise((resolve) => setTimeout(resolve, 100));
        r = await ask('tools/call', { name: 'reverse_api_status', arguments: { job }, _meta: meta() });
      }
      assert.match(r.result.content[0].text, /\nFinished\./, JSON.stringify(r).slice(0, 300));
    },
    unknownTool: -32602,
    slow: { name: 'reverse_api_runs', arguments: {} },
    task: { name: 'reverse_api_capture', arguments: { goal: 'open roles' } },
  },
];

test('a session’s tool: a handle it did not make is unknown', async (t) => {
  // A handle was the child's name, its box and a time, in base64, beside
  // random bits nothing checked: anybody could write one for any name. Now
  // the bits are a MAC under a key the server made when it started.
  const { sock } = await sessionSocket(t);
  const server = stdio(path.join(root, 'sandbox/session-fleet-mcp.mjs'), { AGENT_SESSION_HOOK_SOCKET: sock });
  t.after(() => server.close());
  const facts = Buffer.from(JSON.stringify({ n: 'kid-2', h: 'box-c', t: Date.now() })).toString('base64url');
  const forged = `fst_${facts}.${'A'.repeat(22)}`;
  const f = await server.ask('tasks/get', { taskId: forged, _meta: meta(true) });
  assert.equal(f.error?.code, -32602, `a handle this server did not make: ${JSON.stringify(f).slice(0, 200)}`);
});

test('a session’s tool: an MCP task whose child has left the list ends, saying it cannot tell how', async (t) => {
  // It was "no such task", as if the handle had never been made, when what
  // is true is that the box no longer says (C-5).
  const { sock, child } = await sessionSocket(t);
  const server = stdio(path.join(root, 'sandbox/session-fleet-mcp.mjs'), { AGENT_SESSION_HOOK_SOCKET: sock });
  t.after(() => server.close());
  const made = await server.ask('tools/call', { name: 'fleet_session_start', arguments: { task: 'write the docs' }, _meta: meta(true) });
  assert.equal(made.result.resultType, 'task');
  child.gone = true;
  const gone = await server.ask('tasks/get', { taskId: made.result.taskId, _meta: meta(true) });
  assert.equal(gone.result?.status, 'completed', JSON.stringify(gone).slice(0, 300));
  assert.match(gone.result.result.content[0].text, /^kid-2 on box-c is no longer in this tree’s list, so the fleet cannot tell how it ended\./);
});

test('a session’s tool: an MCP task that has ended says the same from then on, and a cancel stays, until its time is up', async (t) => {
  // Every poll read the box's list afresh, and the two-hour check came
  // before it: a child that was back at its prompt, then given more work,
  // read `working` again, and two hours on a completed result was rewritten
  // to say the box never said it stopped working, which it had. And a
  // cancel was forgotten two hours after it was made, or past 4096 others,
  // and the handle read as the child then was. The first end seen is the
  // answer from then on (SEP-2663: a terminal status is final), and a
  // handle past its `ttlMs` is unknown, as the spec lets it be, never
  // another answer. The clock is moved at the process boundary.
  const { sock, child } = await sessionSocket(t);
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = path.join(dir, 'ahead');
  writeFileSync(clock, '0');
  const server = stdio(path.join(root, 'sandbox/session-fleet-mcp.mjs'), { AGENT_SESSION_HOOK_SOCKET: sock, FLEETWRIGHT_TEST_CLOCK_FILE: clock }, ['--import', path.join(root, 'test/helpers/clock-file.mjs')]);
  t.after(() => server.close());
  const start = async () => (await server.ask('tools/call', { name: 'fleet_session_start', arguments: { task: 'write the docs' }, _meta: meta(true) })).result;
  const get = async (/** @type {string} */ taskId) => (await server.ask('tasks/get', { taskId, _meta: meta(true) })).result;
  const done = await start();
  const followed = await start();
  assert.deepEqual([done.resultType, followed.resultType], ['task', 'task']);
  await server.ask('tasks/cancel', { taskId: followed.taskId, _meta: meta(true) });
  child.state = 'ready';
  const first = await get(done.taskId);
  assert.equal(first.status, 'completed', JSON.stringify(first).slice(0, 300));
  assert.match(first.result.content[0].text, /^kid-2 on box-c is back at its prompt after working\./);
  // Given more work: still the answer it was.
  child.state = 'running';
  assert.deepEqual(await get(done.taskId), first);
  // Two hours and a minute on, past the two hours a working child is followed.
  writeFileSync(clock, String(2 * 3_600_000 + 60_000));
  child.state = 'ready';
  assert.deepEqual(await get(done.taskId), first);
  // A later cancel, which is when cancels were let go of, and the first is still cancelled.
  await server.ask('tasks/cancel', { taskId: (await start()).taskId, _meta: meta(true) });
  const still = await get(followed.taskId);
  assert.equal(still.status, 'cancelled', JSON.stringify(still).slice(0, 300));
  // Past its ttlMs it is unknown, never a different end.
  writeFileSync(clock, String(first.ttlMs + 60_000));
  const gone = await server.ask('tasks/get', { taskId: done.taskId, _meta: meta(true) });
  assert.equal(gone.error?.code, -32602, JSON.stringify(gone).slice(0, 300));
});

for (const s of SERVERS) {
  test(`${s.name}: the legacy handshake answers a version it supports, never an echo`, async (t) => {
    const { server } = await s.start(t);
    const known = await server.ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
    assert.equal(known.result.protocolVersion, '2025-06-18');
    assert.ok(known.result.capabilities.tools);
    assert.equal(known.result.resultType, undefined, 'a legacy result carries no resultType');
    const unknown = await server.ask('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
    assert.equal(unknown.result.protocolVersion, '2025-11-25', 'it claimed a version it does not speak');
  });

  test(`${s.name}: the 2026-07-28 revision, its discover, its errors and resultType on every result`, async (t) => {
    const { server } = await s.start(t);
    const d = await server.ask('server/discover', { _meta: meta() });
    assert.equal(d.result.resultType, 'complete');
    assert.ok(d.result.supportedVersions.includes(MODERN) && d.result.supportedVersions.includes('2025-11-25'));
    assert.ok(d.result.capabilities.tools);
    assert.ok(d.result.ttlMs >= 0 && ['public', 'private'].includes(d.result.cacheScope));
    assert.equal(typeof d.result._meta['io.modelcontextprotocol/serverInfo'].name, 'string');
    assert.equal(Boolean(d.result.capabilities.extensions?.['io.modelcontextprotocol/tasks']), Boolean(s.task));
    const list = await server.ask('tools/list', { _meta: meta() });
    assert.deepEqual([list.result.resultType, list.result.cacheScope, typeof list.result.ttlMs], ['complete', 'private', 'number']);
    assert.ok(list.result.tools.every((/** @type {any} */ x) => x.annotations && typeof x.annotations.readOnlyHint === 'boolean'), 'a tool with no annotations');
    // Refused with EVERY version it speaks, as discover lists them, so the
    // client can choose again from all of them.
    const old = await server.ask('tools/list', { _meta: { ...meta(), 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } });
    assert.deepEqual([old.error.code, old.error.data.supported], [-32022, d.result.supportedVersions]);
    assert.equal((await server.ask('ping', { _meta: meta() })).error.code, -32601, 'ping is not a method of the modern revision');
    assert.equal((await server.ask('nonesuch/method', { _meta: meta() })).error.code, -32601);
    assert.equal((await server.ask('nonesuch/method')).error.code, -32601);
    const tool = await server.ask('tools/call', { name: 'nonesuch_tool', arguments: {}, _meta: meta() });
    if (s.unknownTool === 'isError') assert.equal(tool.result.isError, true);
    else assert.equal(tool.error.code, s.unknownTool);
  });

  test(`${s.name}: a method, a tool or an argument named for what every object inherits is unknown, in both eras`, async (t) => {
    const { server } = await s.start(t);
    await server.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
    for (const [era, extra] of /** @type {const} */ ([['legacy', {}], ['modern', { _meta: meta(true) }]])) {
      for (const name of INHERITED) {
        const said = `${era} ${name}`;
        const method = await server.ask(name, { ...extra });
        assert.equal(method.error?.code, -32601, `${said} as a method: ${JSON.stringify(method).slice(0, 200)}`);
        assert.ok(method.error.message.includes(name), `${said}: ${method.error.message}`);
        const tool = await server.ask('tools/call', { name, arguments: {}, ...extra });
        if (s.unknownTool === 'isError') {
          assert.equal(tool.result?.isError, true, `${said} as a tool: ${JSON.stringify(tool).slice(0, 200)}`);
          assert.match(tool.result.content[0].text, new RegExp(`^No such tool: ${name}\\.`), said);
        } else {
          assert.equal(tool.error?.code, s.unknownTool, `${said} as a tool: ${JSON.stringify(tool).slice(0, 200)}`);
        }
        if (s.strictTool && name !== '__proto__') {
          // `__proto__` as a key in JSON is an own property, but an object
          // literal here would set the prototype instead; it is sent as text.
          const arg = await server.ask('tools/call', { name: s.strictTool, arguments: { [name]: 'x' }, ...extra });
          assert.equal(arg.result?.isError, true, `${said} as an argument: ${JSON.stringify(arg).slice(0, 200)}`);
          assert.match(arg.result.content[0].text, new RegExp(`takes no parameter \`${name}\``), said);
        }
      }
      if (s.strictTool) {
        const id = era === 'legacy' ? 77 : 78;
        server.send(`{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${s.strictTool}","arguments":{"__proto__":"x"}${era === 'modern' ? `,"_meta":${JSON.stringify(meta(true))}` : ''}}}`);
        const proto = await server.next((m) => m.id === id);
        assert.match(proto.result?.content?.[0]?.text ?? '', /takes no parameter `__proto__`/, `${era} __proto__ as an argument: ${JSON.stringify(proto).slice(0, 200)}`);
      }
    }
  });

  test(`${s.name}: a message with no jsonrpc, a line that is not JSON, and a batch by era`, async (t) => {
    const { server } = await s.start(t);
    server.send({ id: 7, method: 'tools/list' });
    assert.equal((await server.next((m) => m.id === 7)).error.code, -32600);
    server.send('this is not json');
    assert.equal((await server.next((m) => m.id === null && m.error?.code === -32700)).error.code, -32700);
    // Before any version is agreed, a batch is answered as one, which is what
    // every server here did.
    server.send([{ jsonrpc: '2.0', id: 8, method: 'ping' }, { jsonrpc: '2.0', id: 9, method: 'tools/list' }]);
    const batch = await server.next((m) => Array.isArray(m));
    assert.deepEqual(batch.map((/** @type {any} */ m) => m.id), [8, 9]);
    // A modern batch is not: batches were removed in 2025-06-18.
    server.send([{ jsonrpc: '2.0', id: 10, method: 'tools/list', params: { _meta: meta() } }]);
    assert.equal((await server.next((m) => !Array.isArray(m) && m.id === null && m.error?.code === -32600)).error.code, -32600);
    // Nor once a conversation has agreed 2025-06-18 or later.
    await server.ask('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'c', version: '1' } });
    const before = server.lines.length;
    server.send([{ jsonrpc: '2.0', id: 11, method: 'ping' }]);
    const refused = await server.next((m) => server.lines.indexOf(m) >= before && !Array.isArray(m) && m.id === null);
    assert.equal(refused.error.code, -32600);
  });

  test(`${s.name}: a cancel ends a slow call, which answers nothing, and a ping is answered while it runs`, async (t) => {
    const { server } = await s.start(t);
    server.send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: s.slow });
    await new Promise((r) => setTimeout(r, 300));
    const ping = await server.ask('ping');
    assert.deepEqual(ping.result, {});
    server.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 20, reason: 'Esc' } });
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(server.lines.some((m) => m.id === 20), false, 'a cancelled request was answered');
  });

  if (s.task) {
    const task = s.task;
    test(`${s.name}: an MCP task round trip, offered only to a request that declared the extension`, async (t) => {
      const { server, done } = await s.start(t);
      const plain = await server.ask('tools/call', { ...task, _meta: meta(false) });
      assert.equal(plain.result.resultType, 'complete', 'a handle for a request that did not declare MCP tasks');
      await s.settle?.(server.ask, plain);
      const handle = await server.ask('tools/call', { ...task, _meta: meta(true) });
      assert.equal(handle.result.resultType, 'task', JSON.stringify(handle).slice(0, 300));
      assert.equal(handle.result.status, 'working');
      assert.ok(handle.result.pollIntervalMs >= 250 && handle.result.pollIntervalMs <= 30_000);
      const polled = await server.ask('tasks/get', { taskId: handle.result.taskId, _meta: meta(true) });
      assert.equal(polled.result.taskId, handle.result.taskId);
      // A CLIENT THAT DID NOT DECLARE THE EXTENSION is told which capability
      // it is missing, for every MCP task method (SEP-2663, MUST).
      for (const method of ['tasks/get', 'tasks/update', 'tasks/cancel']) {
        const r = await server.ask(method, { taskId: handle.result.taskId, _meta: meta(false) });
        assert.equal(r.error?.code, -32021, `${method}: ${JSON.stringify(r).slice(0, 200)}`);
        assert.deepEqual(r.error.data, { requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } } }, method);
      }
      // An update to one it knows is acknowledged, and with nothing else.
      const updated = await server.ask('tasks/update', { taskId: handle.result.taskId, inputResponses: {}, _meta: meta(true) });
      assert.deepEqual(Object.keys(updated.result ?? {}).filter((k) => k !== '_meta'), ['resultType'], JSON.stringify(updated).slice(0, 200));
      assert.equal(updated.result.resultType, 'complete');
      await done?.(server.ask, handle.result);
      const unknown = await server.ask('tasks/get', { taskId: 'nonesuch', _meta: meta(true) });
      assert.equal(unknown.error.code, -32602);
      assert.equal((await server.ask('tasks/result', { taskId: handle.result.taskId, _meta: meta(true) })).error.code, -32601);
    });

    test(`${s.name}: a cancel is acknowledged with an empty result, and a cancelled MCP task stays cancelled when the work ends`, async (t) => {
      // SEP-2663: "the server MUST acknowledge the request with an empty
      // result", and a `tasks/get` on a cancelled task MUST say `cancelled`.
      // Answering the cancel with the task, and then letting the work's own
      // end overwrite it, told a client two different things.
      const { server, finish } = await s.start(t);
      // Where the server's plain call begins something the MCP task's call
      // would meet (one job at a time), it is begun and waited out first.
      if (s.settle) await s.settle(server.ask, await server.ask('tools/call', { ...task, _meta: meta(false) }));
      const handle = await server.ask('tools/call', { ...task, _meta: meta(true) });
      assert.equal(handle.result.resultType, 'task', JSON.stringify(handle).slice(0, 300));
      const cancelled = await server.ask('tasks/cancel', { taskId: handle.result.taskId, _meta: meta(true) });
      assert.deepEqual(Object.keys(cancelled.result ?? {}).filter((k) => k !== '_meta'), ['resultType'], JSON.stringify(cancelled).slice(0, 300));
      assert.equal(cancelled.result.resultType, 'complete');
      assert.equal((await server.ask('tasks/get', { taskId: handle.result.taskId, _meta: meta(true) })).result.status, 'cancelled');
      await finish?.(server.ask);
      const after = await server.ask('tasks/get', { taskId: handle.result.taskId, _meta: meta(true) });
      assert.equal(after.result?.status, 'cancelled', JSON.stringify(after).slice(0, 300));
      assert.equal(after.result.result, undefined, 'a cancelled MCP task was given a result');
    });
  }
}
