// MCP tasks, end to end in one process: the real MCP server, the real
// coordinator core and its routes, and machines that answer as a sidecar does
// (docs/mcp.md, "MCP tasks"; src/fleet/coordinator/mcp-tasks.js).
//
//   node --test test/mcp-tasks.test.js
//
// Asked for as: "How to send a notification to the mcp caller when its
// requested action was completed?" The spec's answer is the tasks extension,
// and what has to hold for it here is narrow and worth holding exactly:
//
//  - only a modern request that declared the extension is ever given a
//    handle, and every other caller gets today's answer;
//  - a handle exists on the coordinator before it is given out;
//  - it ends on the events the coordinator already receives, or on the same
//    evidence fleet_await reads, in fleet_await's words, and never `failed`
//    for a session that failed;
//  - a message's words are in nothing an MCP task says;
//  - every poll is the person's own, and a task of one person is invisible
//    to another, in the answer an unknown id gets.
//
// The machines are stand-ins, as in test/send-coordinator.test.js: the
// coordinator, the routes and the server are the product.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { mcpTasksRoute, MCP_TASK_WORK_MS, MCP_TASK_TTL_MS } from '../src/fleet/coordinator/mcp-tasks.js';
import { tasksRoute } from '../src/fleet/coordinator/org-tasks.js';
import { OrgMembers } from '../src/fleet/coordinator/org-members.js';
import { McpServer } from '../src/mcp/server.js';
import { PROTOCOL_VERSION, MESSAGE_ID_PROTOCOL } from '../src/fleet/protocol/intents.js';
import { NO_SUCH_TASK } from '../sandbox/mcp-wire.mjs';

const QUIET = { info() {}, warn() {}, error() {}, debug() {} };
const NINA = { email: 'nina@example.test', admin: false };
const KIM = { email: 'kim@example.test', admin: false };

/** Words sent to a session. Never to be found in anything an MCP task says. */
const WORDS = 'MCP-TASK-MESSAGE-MARKER: rebase onto main and run the tests';

/** A modern request's `_meta`, with the MCP tasks extension or without it. @param {boolean} [tasks] */
const meta = (tasks = true) => ({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.346' },
  'io.modelcontextprotocol/clientCapabilities': { roots: { listChanged: true }, ...(tasks ? { extensions: { 'io.modelcontextprotocol/tasks': {} } } : {}) },
});
/** @param {number} id @param {string} method @param {Record<string, any>} [params] @param {boolean} [tasks] */
const modern = (id, method, params = {}, tasks = true) => ({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta(tasks) } });
/** @param {number} id @param {string} name @param {Record<string, any>} args @param {boolean} [tasks] */
const call = (id, name, args, tasks = true) => modern(id, 'tools/call', { name, arguments: args }, tasks);

/**
 * A coordinator with two machines: `ops` at this protocol, `old` at the one
 * before message ids. Each answers `send` the way its test says, `status`
 * from `records`, and `start` as a sidecar does.
 */
async function fleet({ now = () => Date.now() } = {}) {
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: QUIET, now });
  for (const who of [NINA, KIM]) core.clients.clients.set(`c-${who.email}`, /** @type {any} */ ({ id: `c-${who.email}`, admin: who.admin }));
  /** What `status` says of each session, by name. @type {Record<string, any>} */
  const records = {
    ninas: { name: 'ninas', status: 'running', createdBy: `fleet:${NINA.email}`, createdAt: 1_000 },
    olds: { name: 'olds', status: 'running', createdBy: `fleet:${NINA.email}`, createdAt: 1_000 },
  };
  /**
   * What `send` answers: queued, unless a test says otherwise. `early`, when
   * a test sets it, is what the box reports about the message before its
   * reply arrives, given the id it gave the message: a box types a message
   * the moment its session is back at its prompt, which can be before the
   * coordinator has the reply that said it had to wait.
   */
  const answer = {
    send: /** @type {any} */ ({ ok: true, text: '"ninas" is working, so nothing was typed. Your message is next in line and is typed when it is back at its prompt.', sent: 'queued', position: 1, queuedMessages: 1, why: 'working' }),
    early: /** @type {((messageId: string) => Array<Record<string, any>>)|null} */ (null),
  };
  /** Every intent a machine was sent. @type {any[]} */
  const sent = [];
  let messages = 0;
  for (const [id, protocol] of /** @type {Array<[string, number]>} */ ([['ops', PROTOCOL_VERSION], ['old', MESSAGE_ID_PROTOCOL - 1]])) {
    core.hostConnected(id, (/** @type {any} */ msg) => {
      if (msg.kind !== 'intent') return;
      sent.push({ host: id, ...msg });
      const mine = Object.values(records).filter((r) => (id === 'ops' ? r.name !== 'olds' : r.name === 'olds'));
      /** @type {any} */
      let reply;
      if (msg.verb === 'list') reply = { ok: true, text: 'a listing', sessions: mine };
      else if (msg.verb === 'status') reply = { ok: true, text: 'status', sessions: mine.filter((r) => !msg.params?.name || r.name === msg.params.name) };
      else if (msg.verb === 'start') {
        // A start that names nothing is named by the box, as a hub does.
        const name = String(msg.params.name ?? 'cc-quiet-otter');
        records[name] = { name, status: 'running', createdBy: `fleet:${msg.actor}`, createdAt: 2_000 };
        // With its creator, as the hub's record of a session has it.
        reply = { ok: true, text: `Started ${name} in /work.`, sessions: [{ name, hostId: id, status: 'running', createdBy: `fleet:${msg.actor}` }] };
      } else if (msg.verb === 'send') {
        // The hub's id for the message, from 36 on (protocol 36).
        reply = { ...answer.send, ...(protocol >= MESSAGE_ID_PROTOCOL && answer.send.sent ? { messageId: `msg-${++messages}` } : {}) };
      } else reply = { ok: true, text: 'done' };
      const before = msg.verb === 'send' && answer.early && reply.messageId ? answer.early(reply.messageId) : [];
      queueMicrotask(async () => {
        for (const e of before) await core.onHostMessage(id, { v: protocol, kind: 'event', ...e });
        await core.onHostMessage(id, { v: protocol, kind: 'reply', id: msg.id, ...reply });
      });
    });
    await core.onHostMessage(id, {
      v: protocol, kind: 'health', hostId: id,
      health: { hostId: id, protocol, labels: [], maxSessions: 5, running: 1, free: 4, resumable: [], sessions: Object.values(records).filter((r) => (id === 'ops' ? r.name !== 'olds' : r.name === 'olds')), loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true },
    });
  }
  /** A box's report about a session or a message. @param {string} host @param {Record<string, any>} event */
  const says = (host, event) => core.onHostMessage(host, { v: PROTOCOL_VERSION, kind: 'event', ...event });
  /** `ops`'s next health frame, listing what it holds now, as a box sends one every fifteen seconds. */
  const health = () => core.onHostMessage('ops', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops', health: { hostId: 'ops', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 9, running: 1, free: 8, resumable: [], sessions: Object.values(records).filter((r) => r.name !== 'olds'), loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true } });
  return { core, records, answer, sent, says, health };
}

/**
 * The MCP server, as `who`, reaching the coordinator in-process the way the
 * hosted one does (localFetch): /api/intent, /api/me, /api/tasks and
 * /api/mcp/tasks, each as that person. `revoked` makes every request a 401,
 * as a credential revoked from the app gets.
 *
 * @param {CoordinatorCore} core @param {{ email: string, admin: boolean }} who
 */
function serverAs(core, who, { revoked = false, now = () => Date.now() } = {}) {
  /** @type {any[]} */
  const written = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: `fwk_${who.email}`,
    watchMs: 0,
    now,
    sleep: async () => {},
    write: (/** @type {string} */ line) => written.push(JSON.parse(line)),
    fetch: async (/** @type {string} */ url, /** @type {any} */ init = {}) => {
      if (revoked) return Response.json({ ok: false }, { status: 401 });
      const u = new URL(url);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (u.pathname === '/api/me') return Response.json({ email: who.email });
      if (u.pathname === '/api/intent') {
        return Response.json(await core.dispatch({ verb: body.verb, params: body.params ?? {}, actor: who.email, requester: who, preferHost: body.host }));
      }
      if (u.pathname.startsWith('/api/mcp/tasks')) {
        const a = await mcpTasksRoute(core, method, u.pathname, who, async () => body);
        return a ? Response.json(a.body, { status: a.status }) : Response.json({}, { status: 404 });
      }
      if (u.pathname.startsWith('/api/tasks')) {
        const a = await tasksRoute(core, method, u.pathname, u.searchParams, who, async () => body);
        return a ? Response.json(a.body, { status: a.status }) : Response.json({}, { status: 404 });
      }
      return Response.json({ ok: false }, { status: 404 });
    },
  });
  return { server, written, ask: (/** @type {any} */ m) => server.handleMessage(m) };
}

test('a queued fleet_send from a client that declared MCP tasks is a handle, made before it is given out, and ends when the box says the message was typed', async () => {
  const { core, says } = await fleet();
  const { ask } = serverAs(core, NINA);
  const reply = await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }));
  assert.equal(reply.result.resultType, 'task', JSON.stringify(reply).slice(0, 400));
  const { taskId } = reply.result;
  assert.match(taskId, /^mcpt_[a-z2-7]{26}$/);
  assert.equal(reply.result.status, 'working');
  assert.equal(reply.result.pollIntervalMs, 5000);
  // ON THE COORDINATOR BEFORE THE HANDLE WAS WRITTEN: the answer above was
  // produced after the store held it, so it is there now with nothing else run.
  assert.equal(core.mcpTasks.byId.get(taskId)?.status, 'working');

  // The box says where it is in line, then that it was typed.
  await says('ops', { event: 'session.message-queued', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, position: 1, messageId: 'msg-1' });
  const waiting = await ask(modern(2, 'tasks/get', { taskId }));
  assert.equal(waiting.result.status, 'working');
  assert.match(waiting.result.statusMessage, /is waiting to be typed, next in line\./);
  await says('ops', { event: 'session.message-delivered', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, waitedMs: 4000, interrupted: false, confirmed: 'hook', messageId: 'msg-1' });
  const done = await ask(modern(3, 'tasks/get', { taskId }));
  assert.equal(done.result.status, 'completed');
  assert.equal(done.result.resultType, 'complete');
  assert.deepEqual(done.result.result.content[0].text.split('\n\n'), [
    'Your message to ninas, which had to wait:',
    `A message of ${WORDS.length} bytes from nina@example.test was typed at its prompt after waiting 4 seconds, and the session took it.`,
  ]);
  // THE WORDS ARE NOWHERE: not in the handle, a poll, the result, or what
  // the coordinator keeps.
  for (const said of [reply, waiting, done, core.mcpTasks.serialise(), core.events]) assert.ok(!JSON.stringify(said).includes('MCP-TASK-MESSAGE-MARKER'), JSON.stringify(said).slice(0, 300));
});

test('a message that was dropped ends its MCP task as a tool error, never as `failed`, with the reason', async () => {
  const { core, says } = await fleet();
  const { ask } = serverAs(core, NINA);
  const { result: { taskId } } = await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }));
  await says('ops', { event: 'session.message-dropped', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, why: 'restart', messageId: 'msg-1' });
  const r = await ask(modern(2, 'tasks/get', { taskId }));
  assert.equal(r.result.status, 'completed');
  assert.equal(r.result.result.isError, true);
  assert.match(r.result.result.content[0].text, /was never typed: its machine’s session manager restarted, and a waiting message is kept in memory only\. It is not typed late; send it again if it is still wanted\.$/);
  // Another box's id, or another message's, ends nothing.
  const { result: second } = await ask(call(3, 'fleet_send', { name: 'ninas', text: WORDS }));
  await says('ops', { event: 'session.message-delivered', name: 'ninas', by: `fleet:${NINA.email}`, bytes: 3, waitedMs: 0, confirmed: 'hook', messageId: 'msg-1' });
  assert.equal((await ask(modern(4, 'tasks/get', { taskId: second.taskId }))).result.status, 'working');
});

test('a message typed at once, a client that did not declare MCP tasks, and a box under 36 all get today’s answer and no handle', async () => {
  const { core, answer } = await fleet();
  const { ask } = serverAs(core, NINA);
  const today = '"ninas" is working, so nothing was typed. Your message is next in line and is typed when it is back at its prompt.';
  // No extension declared: today's words, as a modern result.
  const plain = await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }, false));
  assert.deepEqual([plain.result.resultType, plain.result.content[0].text], ['complete', today]);
  // A box at 35 says no id, so nothing could tell this message apart: today's answer.
  const older = await ask(call(2, 'fleet_send', { name: 'olds', text: WORDS }));
  assert.equal(older.result.resultType, 'complete');
  assert.equal(older.result.content[0].text, today);
  // Typed at once: today's answer, though the client takes MCP tasks.
  answer.send = { ok: true, text: 'Typed at its prompt, and the session took it.', sent: 'delivered', position: 0, queuedMessages: 0 };
  const typed = await ask(call(3, 'fleet_send', { name: 'ninas', text: WORDS }));
  assert.deepEqual([typed.result.resultType, typed.result.content[0].text], ['complete', 'Typed at its prompt, and the session took it.']);
  assert.equal(core.mcpTasks.byId.size, 0, 'an MCP task was made for a call that was answered');
});

test('fleet_start on work is a handle, and ends in fleet_await’s words: back at its prompt, waiting for a person, ended, failed', async () => {
  const { core, records, says, health } = await fleet();
  const { ask } = serverAs(core, NINA);
  /** @param {string} name */
  const start = async (name) => {
    const handle = (await ask(call(1, 'fleet_start', { name, task: 'run the tests and report what failed', host: 'ops' }))).result;
    await health();
    return handle;
  };

  // From an event: back at its prompt.
  const ready = await start('probe-a');
  assert.equal(ready.resultType, 'task', JSON.stringify(ready).slice(0, 300));
  assert.equal(ready.pollIntervalMs, 10000);
  await says('ops', { event: 'session.ready', name: 'probe-a', text: 'is back at its prompt', tasked: true });
  const a = (await ask(modern(2, 'tasks/get', { taskId: ready.taskId }))).result;
  assert.equal(a.status, 'completed');
  const [lead, words] = a.result.content[0].text.split('\n\n');
  assert.equal(lead, 'Started probe-a in /work.\nOn ops.');
  assert.match(words, /^probe-a is back at its prompt after working\. That is as much "done" as the fleet can see: it stopped working, not that it did what you asked\./);

  // From the evidence on a poll, where no event came: waiting for a person.
  const asking = await start('probe-b');
  records['probe-b'] = { ...records['probe-b'], awaitingSince: Date.now() - 5_000, prompt: { question: 'Do you want to proceed?' } };
  const b = (await ask(modern(3, 'tasks/get', { taskId: asking.taskId }))).result;
  assert.equal(b.status, 'completed');
  assert.match(b.result.content[0].text, /probe-b is waiting for an answer, and its box reports the question as “Do you want to proceed\?”\./);

  // Failed: a tool error in a completed task, NEVER `failed`, which is for a
  // JSON-RPC error and nothing else (SEP-2663).
  const failing = await start('probe-c');
  records['probe-c'] = { ...records['probe-c'], status: 'error' };
  const c = (await ask(modern(4, 'tasks/get', { taskId: failing.taskId }))).result;
  assert.deepEqual([c.status, c.result.isError], ['completed', true]);
  assert.match(c.result.content[0].text, /probe-c has failed\. Its output is still readable with fleet_read_log/);

  // Still going: working, and says where and how long, from the same read.
  const going = await start('probe-d');
  records['probe-d'] = { ...records['probe-d'], idleSince: Date.now() - 120_000, atRest: false };
  const d = (await ask(modern(5, 'tasks/get', { taskId: going.taskId }))).result;
  assert.equal(d.status, 'working');
  assert.match(d.statusMessage, /^probe-d is working on ops, less than a minute so far\. The pane has been unchanged for 2 minutes, and is not at a prompt\.$/);

  // An idle start has nothing to come back from: answered at once.
  const idle = (await ask(call(6, 'fleet_start', { name: 'probe-e', host: 'ops' }))).result;
  assert.equal(idle.resultType, 'complete');
  assert.match(idle.content[0].text, /IT STARTED IDLE/);
});

test('fleet_await on a session still going is a handle over the record its start made, and ends the same way', async () => {
  const { core, says, health } = await fleet();
  const { ask } = serverAs(core, NINA);
  const started = (await ask(call(1, 'fleet_start', { name: 'probe', task: 'go', host: 'ops' }))).result;
  await health();
  const awaited = (await ask(call(2, 'fleet_await', { name: 'probe' }))).result;
  assert.equal(awaited.resultType, 'task');
  assert.equal(awaited.taskId, started.taskId, 'fleet_await made a second MCP task for the same session');
  await says('ops', { event: 'session.ended', name: 'probe' });
  const r = (await ask(modern(3, 'tasks/get', { taskId: awaited.taskId }))).result;
  assert.match(r.result.content[0].text, /probe has ended\. Its output is still readable with fleet_read_log/);
  // A legacy fleet_await: today's loop, and no handle. Its clock jumps, so
  // the five seconds it is asked for pass at once.
  let clock = 0;
  const legacyServer = serverAs(core, NINA, { now: () => (clock += 3_000) });
  const legacy = await legacyServer.ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fleet_await', arguments: { name: 'ninas', seconds: 5 } } });
  assert.equal(legacy.result.resultType, undefined);
  assert.match(legacy.result.content[0].text, /^ninas is still running after 5s/);
});

test('a poll is the person’s own: another person, a revoked credential and somebody who can no longer see the session get what an unknown id gets', async () => {
  const { core, records, health } = await fleet();
  const nina = serverAs(core, NINA);
  const { taskId } = (await nina.ask(call(1, 'fleet_start', { name: 'probe', task: 'go', host: 'ops' }))).result;
  await health();
  const unknown = await nina.ask(modern(2, 'tasks/get', { taskId: 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa' }));
  assert.deepEqual(unknown.error, { code: -32602, message: NO_SUCH_TASK });

  // KIM, who knows the id, and is somebody else.
  const kim = serverAs(core, KIM);
  assert.deepEqual((await kim.ask(modern(3, 'tasks/get', { taskId }))).error, unknown.error);
  assert.deepEqual((await kim.ask(modern(4, 'tasks/cancel', { taskId }))).error, unknown.error);
  // Nina's credential, revoked from the app.
  const revoked = serverAs(core, NINA, { revoked: true });
  assert.deepEqual((await revoked.ask(modern(5, 'tasks/get', { taskId }))).error, unknown.error);
  // Nina, once the session is somebody else's to steer: a box's list now
  // names Kim as its creator.
  records.probe = { ...records.probe, createdBy: `fleet:${KIM.email}` };
  await health();
  assert.deepEqual((await nina.ask(modern(6, 'tasks/get', { taskId }))).error, unknown.error);
  // `tasks/result` and `tasks/list` are not methods of this revision.
  assert.equal((await nina.ask(modern(7, 'tasks/result', { taskId }))).error.code, -32601);
  assert.equal((await nina.ask(modern(8, 'tasks/list'))).error.code, -32601);
});

test('an MCP task is made only over a session its person may act on, and the refusal is the same whether or not the session exists', async () => {
  // A NAME IS NOT A CLAIM. Nina could make a run's MCP task over a session
  // nobody had yet, `deploy` on ops, because a name the registry did not
  // list was taken as hers; Kim's `deploy`, started later on that box, then
  // ended Nina's MCP task with Kim's question in it. And the two answers,
  // made for a name that is listed and refused for one that is not, told
  // anybody which sessions a box holds.
  const { core, records, health } = await fleet();
  records.kims = { name: 'kims', status: 'running', createdBy: `fleet:${KIM.email}`, createdAt: 1_000 };
  await health();
  /** @param {string} session */
  const make = async (session) => {
    const a = await mcpTasksRoute(core, 'POST', '/api/mcp/tasks', NINA, async () => ({ kind: 'run', session, hostId: 'ops' }));
    return { status: a?.status, ok: a?.body?.ok, text: String(a?.body?.text ?? '').replace(session, '<name>') };
  };
  const theirs = await make('kims');
  const nobodys = await make('deploy');
  assert.equal(nobodys.ok, false, 'an MCP task was made over a session nobody holds');
  assert.deepEqual(nobodys, theirs, 'a session that exists and one that does not were answered differently');
  assert.equal(core.mcpTasks.byId.size, 0);
  // Her own is followed, as before.
  assert.equal((await make('ninas')).ok, true);
});

test('a box’s event ends only the MCP tasks of people who may act on the session it is about', async () => {
  // Nina's MCP task follows `probe` on ops, which was hers when it was made.
  // ops now lists a `probe` that is Kim's, and says it is waiting on a
  // question: that is Kim's session and Kim's question, and Nina's MCP task
  // is told nothing of it.
  const { core, records, says, health } = await fleet();
  const nina = serverAs(core, NINA);
  const { taskId } = (await nina.ask(call(1, 'fleet_start', { name: 'probe', task: 'go', host: 'ops' }))).result;
  assert.match(taskId, /^mcpt_/);
  records.probe = { ...records.probe, createdBy: `fleet:${KIM.email}` };
  await health();
  await says('ops', { event: 'session.awaiting-input', name: 'probe', prompt: { question: 'KIMS-OWN-QUESTION: deploy to production?' } });
  const rec = core.mcpTasks.byId.get(taskId);
  assert.equal(rec?.status, 'working', 'another person’s session ended this MCP task');
  assert.doesNotMatch(JSON.stringify(core.mcpTasks.serialise()), /KIMS-OWN-QUESTION/);
  // The same event about her own session ends it.
  records.probe = { ...records.probe, createdBy: `fleet:${NINA.email}` };
  await health();
  await says('ops', { event: 'session.awaiting-input', name: 'probe', prompt: { question: 'Do you want to proceed?' } });
  assert.equal(core.mcpTasks.byId.get(taskId)?.status, 'completed');
});

test('a session its box stopped listing still ends what follows it: a message dropped, a session ended, and a poll that finds it gone', async () => {
  // A session stopped, or its machine restarted, and the box's next health
  // no longer listed it. Then the box said the message waiting for it was
  // never typed, because the session ended first (watcher.js says that
  // again after a restart, as the one thing a restart did), or that the
  // session ended. With no claim left in the registry those events told
  // nobody, and a poll of a run found nothing to ask, so both MCP tasks
  // stayed working for a day. Whose each was had been settled when it was
  // made; an end tells that person of their own session's end, and a
  // question, which is somebody's words, still tells nobody.
  const { core, records, says, health } = await fleet();
  const { ask } = serverAs(core, NINA);
  const send = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  const ended = (await ask(call(2, 'fleet_start', { name: 'probe', task: 'go', host: 'ops' }))).result;
  const asking = (await ask(call(3, 'fleet_start', { name: 'probe-q', task: 'go', host: 'ops' }))).result;
  const gone = (await ask(call(4, 'fleet_start', { name: 'probe-g', task: 'go', host: 'ops' }))).result;
  for (const r of [send, ended, asking, gone]) assert.equal(r.resultType, 'task', JSON.stringify(r).slice(0, 200));
  for (const name of ['ninas', 'probe', 'probe-q', 'probe-g']) delete records[name];
  await health();
  await says('ops', { event: 'session.message-dropped', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, why: 'ended', messageId: 'msg-1' });
  await says('ops', { event: 'session.ended', name: 'probe' });
  await says('ops', { event: 'session.awaiting-input', name: 'probe-q', prompt: { question: 'SOMEBODYS-QUESTION: deploy?' } });
  const s = (await ask(modern(5, 'tasks/get', { taskId: send.taskId }))).result;
  assert.deepEqual([s.status, s.result?.isError], ['completed', true], JSON.stringify(s).slice(0, 300));
  assert.match(s.result.content[0].text, /was never typed: the session ended first\. It is not typed late; send it again if it is still wanted\.$/);
  assert.equal(core.mcpTasks.byId.get(ended.taskId)?.status, 'completed');
  assert.match(String(core.mcpTasks.byId.get(ended.taskId)?.result?.content[0].text), /probe has ended\. Its output is still readable with fleet_read_log/);
  assert.equal(core.mcpTasks.byId.get(asking.taskId)?.status, 'working', 'a question about a session nobody holds ended an MCP task');
  assert.doesNotMatch(JSON.stringify(core.mcpTasks.serialise()), /SOMEBODYS-QUESTION/);
  // No event came for probe-g: the poll reads the box's own list, which a
  // health frame after the MCP task was made no longer has it in.
  const g = (await ask(modern(6, 'tasks/get', { taskId: gone.taskId }))).result;
  assert.equal(g.status, 'completed', JSON.stringify(g).slice(0, 300));
  assert.match(g.result.content[0].text, /probe-g is no longer on ops: its box’s list of sessions does not have it, so it has ended\./);
});

test('a send’s MCP task is made and ended only for the person who sent the message, as the box records the send', async () => {
  // The memory of what boxes said of messages was keyed by box, message and
  // session and not by sender, and the follow rule was "may act on the
  // session": manages as well as starts as. So Kim, who manages Debbie,
  // could follow Nina's message to a session running as Debbie, and a box
  // naming somebody else as its sender ended Nina's. The feed shows a
  // message's events to its session's person and an admin, and a drop's
  // push goes to its sender; an MCP task about a message is its sender's.
  const { core, records, says, health } = await fleet();
  const ELI = { email: 'eli@example.test', admin: true };
  const org = new OrgMembers({ now: () => Date.now() });
  for (const [id, m] of /** @type {Array<[string, any]>} */ ([
    ['eli', { name: 'Eli', kind: 'person', email: ELI.email, role: 'owner' }],
    ['kim', { name: 'Kim', kind: 'person', email: KIM.email, role: 'team lead', reportsTo: 'eli' }],
    ['nina', { name: 'Nina', kind: 'person', email: NINA.email, role: 'engineer', reportsTo: 'eli' }],
    ['debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer', reportsTo: 'kim' }],
  ])) assert.equal(org.set(ELI, id, m).ok, true, id);
  core.org = org;
  core.memberCustody = new Map([['debbie', [NINA.email]]]);
  records.loosies = { name: 'loosies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: 'fleet:gone@example.test', createdAt: 1_000 };
  await health();
  // Nina may start as Debbie, so the fleet sends for her to a session
  // running as Debbie that somebody else started (send-coordinator.test.js).
  const sent = await core.dispatch({ verb: 'send', params: { name: 'loosies', text: WORDS }, actor: NINA.email, requester: NINA });
  assert.equal(sent.messageId, 'msg-1', JSON.stringify(sent).slice(0, 300));
  /** @param {any} who */
  const make = (who) => mcpTasksRoute(core, 'POST', '/api/mcp/tasks', who, async () => ({ kind: 'send', session: 'loosies', hostId: 'ops', messageId: 'msg-1' }));
  // Kim may read and stop loosies, as Debbie's manager, and did not send
  // msg-1: no MCP task over it is hers, in the words a session she may
  // not follow gets.
  const kims = await make(KIM);
  assert.deepEqual([kims?.status, kims?.body?.ok, kims?.body?.text], [400, false, 'No session named loosies on ops is yours to follow.']);
  const made = await make(NINA);
  assert.equal(made?.body?.ok, true, made?.body?.text);
  const mine = made?.body?.task;
  // A box that says somebody else sent msg-1 ends nothing of Nina's.
  await says('ops', { event: 'session.message-delivered', name: 'loosies', by: `fleet:${KIM.email}`, bytes: 3, waitedMs: 0, confirmed: 'hook', messageId: 'msg-1' });
  assert.equal(core.mcpTasks.byId.get(mine.taskId)?.status, 'working', 'a message another person sent ended this MCP task');
  // Nor one that names nobody, on a session whose person is not Nina: the
  // drop's push would tell its person, Gus, and nobody else.
  await says('ops', { event: 'session.message-delivered', name: 'loosies', by: null, bytes: 3, waitedMs: 0, confirmed: 'hook', messageId: 'msg-1' });
  assert.equal(core.mcpTasks.byId.get(mine.taskId)?.status, 'working', 'a message that names no sender ended an MCP task its session’s person did not make');
  // Nina's own word ends it.
  await says('ops', { event: 'session.message-delivered', name: 'loosies', by: `fleet:${NINA.email}`, bytes: WORDS.length, waitedMs: 0, confirmed: 'hook', messageId: 'msg-1' });
  assert.equal(core.mcpTasks.byId.get(mine.taskId)?.status, 'completed');
});

test('a box’s word about a message ends a send’s MCP task only while its person may still send to that session, and only the session it was said of', async () => {
  // Two guards nothing held before: an event about a session that is now
  // somebody else's, and what a box said early of a message under another
  // session's name, each end nothing.
  const { core, records, says, health, answer } = await fleet();
  const { ask } = serverAs(core, NINA);
  const handed = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  records.ninas = { ...records.ninas, createdBy: `fleet:${KIM.email}` };
  await health();
  await says('ops', { event: 'session.message-delivered', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, waitedMs: 0, confirmed: 'hook', messageId: 'msg-1' });
  assert.equal(core.mcpTasks.byId.get(handed.taskId)?.status, 'working', 'a session that is now Kim’s ended Nina’s MCP task');
  records.ninas = { ...records.ninas, createdBy: `fleet:${NINA.email}` };
  await health();
  answer.early = (messageId) => [{ event: 'session.message-delivered', name: 'olds', by: `fleet:${NINA.email}`, bytes: WORDS.length, waitedMs: 1000, confirmed: 'hook', messageId }];
  const early = (await ask(call(2, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  assert.equal(early.resultType, 'task');
  assert.equal(core.mcpTasks.byId.get(early.taskId)?.status, 'working', 'what was said of another session ended this MCP task');
});

test('a message typed before its MCP task was made ends that MCP task when it is made', async () => {
  // The box answered "queued", and typed the message a moment later, and
  // its event reached the coordinator before the MCP server asked for the
  // MCP task. It stayed `working` for a day and then said the message was
  // "still waiting", which nothing said: null is cannot tell, never
  // nothing (C-5).
  const { core, answer } = await fleet();
  const { ask } = serverAs(core, NINA);
  answer.early = (messageId) => [{ event: 'session.message-delivered', name: 'ninas', by: `fleet:${NINA.email}`, bytes: WORDS.length, waitedMs: 1000, confirmed: 'hook', messageId }];
  const early = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  const got = (await ask(modern(2, 'tasks/get', { taskId: early.taskId }))).result;
  assert.equal(got.status, 'completed', JSON.stringify(got).slice(0, 300));
  assert.match(got.result.content[0].text, /was typed at its prompt after waiting 1 second, and the session took it\.$/);
});

test('fleet_await on a session that has nothing to come back from is answered as it always was, with no MCP task', async () => {
  // AN IDLE SESSION NEVER COMES BACK TO ITS PROMPT, because it never left
  // it: an MCP task over one would never end.
  const { core, records } = await fleet();
  records.ninas = { ...records.ninas, atRest: true, idleSince: Date.now() - 60_000 };
  let clock = 0;
  const { ask } = serverAs(core, NINA, { now: () => (clock += 3_000) });
  const idle = (await ask(call(1, 'fleet_await', { name: 'ninas', seconds: 5 }))).result;
  assert.equal(idle.resultType, 'complete', JSON.stringify(idle).slice(0, 300));
  assert.match(idle.content[0].text, /^ninas is still running after 5s/);
  assert.equal(core.mcpTasks.byId.size, 0);
});

test('fleet_start with no name is answered at once, with the name the fleet gave and the box', async () => {
  // A handle for a start the fleet named hid the name and the box until it
  // ended, which is everything the caller needs to read or stop it meanwhile.
  const { core } = await fleet();
  const { ask } = serverAs(core, NINA);
  const unnamed = (await ask(call(2, 'fleet_start', { task: 'run the tests', host: 'ops' }))).result;
  assert.equal(unnamed.resultType, 'complete', JSON.stringify(unnamed).slice(0, 300));
  assert.match(unnamed.content[0].text, /^Started cc-quiet-otter in \/work\.\nOn ops\./);
  assert.equal(core.mcpTasks.byId.size, 0);
});

test('a coordinator that fails a poll is an internal error, and only one that will not show the MCP task is “no such task”', async () => {
  // A 502 from in front of the coordinator, or a 500 from inside it, says
  // nothing about the MCP task, and a client told -32602 gives up on it.
  /** @type {number} */
  let status = 502;
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_poll',
    watchMs: 0,
    write: () => {},
    fetch: async () => Response.json({ ok: false }, { status }),
  });
  const taskId = 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa';
  for (const s of [500, 502, 503]) {
    status = s;
    const r = await server.handleMessage(modern(1, 'tasks/get', { taskId }));
    assert.equal(r.error?.code, -32603, `${s}: ${JSON.stringify(r)}`);
  }
  for (const s of [401, 403, 404]) {
    status = s;
    assert.deepEqual((await server.handleMessage(modern(2, 'tasks/get', { taskId }))).error, { code: -32602, message: NO_SUCH_TASK }, String(s));
  }
});

test('cancelling an MCP task stops following it and touches nothing: no stop is sent, and a waiting message still waits', async () => {
  const { core, sent } = await fleet();
  const { ask } = serverAs(core, NINA);
  const { taskId } = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  const before = sent.length;
  const r = await ask(modern(2, 'tasks/cancel', { taskId }));
  // AN EMPTY ACKNOWLEDGEMENT, as the extension says (SEP-2663).
  assert.deepEqual(Object.keys(r.result).filter((k) => k !== '_meta'), ['resultType']);
  const got = (await ask(modern(3, 'tasks/get', { taskId }))).result;
  assert.equal(got.status, 'cancelled');
  assert.match(got.statusMessage, /It is still in line, and is typed when the session is next back at its prompt\./);
  assert.deepEqual(sent.slice(before), [], 'cancelling an MCP task sent something to a machine');
});

test('a day on, an MCP task stops following work it has heard nothing of, says it cannot tell, and an hour after that it is gone', async () => {
  let clock = Date.now();
  const { core } = await fleet({ now: () => clock });
  const { ask } = serverAs(core, NINA, { now: () => clock });
  const { taskId } = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  clock += MCP_TASK_WORK_MS + 1;
  const late = (await ask(modern(2, 'tasks/get', { taskId }))).result;
  assert.equal(late.status, 'completed');
  // NOT "STILL WAITING", which nothing said: a day with no word of the
  // message is a day the fleet cannot tell what became of it (C-5).
  assert.doesNotMatch(late.result.content[0].text, /still waiting/);
  assert.match(late.result.content[0].text, /no word in a day of what became of the message to ninas.*This MCP task has stopped following it/s);
  clock += MCP_TASK_TTL_MS;
  assert.deepEqual((await ask(modern(3, 'tasks/get', { taskId }))).error, { code: -32602, message: NO_SUCH_TASK });
});

test('a coordinator rebuilt from what it saved answers for an MCP task made before', async () => {
  const { core, says } = await fleet();
  const { ask } = serverAs(core, NINA);
  const { taskId } = (await ask(call(1, 'fleet_send', { name: 'ninas', text: WORDS }))).result;
  // What the Durable Object writes, one row each, and the Node state file's one value.
  const rows = new Map(Object.entries(core.mcpTasks.takeChanges().put));
  assert.deepEqual([...rows.keys()], [`mcptasks:${taskId}`]);
  const again = await fleet();
  again.core.mcpTasks.restore(rows);
  const before = await serverAs(again.core, NINA).ask(modern(2, 'tasks/get', { taskId }));
  assert.equal(before.result.status, 'working');
  await again.says('ops', { event: 'session.message-dropped', name: 'ninas', by: `fleet:${NINA.email}`, bytes: 3, why: 'restart', messageId: 'msg-1' });
  assert.equal((await serverAs(again.core, NINA).ask(modern(3, 'tasks/get', { taskId }))).result.result.isError, true);
  void says;
});

test('a delegation is a handle, and ends with the result the fleet task came back with', async () => {
  const { core } = await fleet();
  const { ask } = serverAs(core, NINA);
  const made = core.createTask(NINA, { title: 'Probe', brief: 'Find what failed.', assignee: null });
  assert.equal(made.ok, true, made.text);
  const id = made.task.id;
  const handle = (await ask(call(1, 'fleet_delegate', { task: id }))).result;
  assert.equal(handle.resultType, 'task', JSON.stringify(handle).slice(0, 300));
  // Settled with nobody holding it: no result is coming, and it says so.
  const r = (await ask(modern(2, 'tasks/get', { taskId: handle.taskId }))).result;
  assert.equal(r.status, 'completed');
  assert.match(r.result.content[0].text, new RegExp(`^${id} is open and no session holds it`));
});

test('a modern client is told nothing unsolicited: no watcher, no logging capability, and the instructions say not to wait twice', async () => {
  const written = [];
  const timers = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_modern',
    watchMs: 1000,
    setTimer: (/** @type {() => void} */ fn) => timers.push(fn),
    write: (/** @type {string} */ l) => written.push(JSON.parse(l)),
    fetch: async () => Response.json({ ok: true, text: 'Started probe.', hostId: 'ops', sessions: [{ name: 'probe', hostId: 'ops', status: 'stopped' }] }),
  });
  const discover = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta() } });
  assert.deepEqual(discover.result.capabilities, { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } });
  assert.match(discover.result.instructions, /comes back as an MCP task: you are told when it\nends, with the same words fleet_await would have said\. Do not also call fleet_await on it\./);
  await server.handleMessage(call(2, 'fleet_start', { name: 'probe' }, false));
  assert.deepEqual(timers, [], 'a modern start started the watcher');
  // The same start from a legacy client still does, as it always did.
  await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fleet_start', arguments: { name: 'probe' } } });
  assert.equal(timers.length, 1);
  assert.deepEqual(written, []);
});

test('a cancel over stdio ends a fleet_await’s polling, and a ping is answered while one waits', async () => {
  let statuses = 0;
  const lines = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_stdio',
    watchMs: 0,
    // A real sleep, short: the point is that the await is still going.
    sleep: (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    write: (/** @type {string} */ l) => lines.push(JSON.parse(l)),
    fetch: async () => {
      statuses += 1;
      return Response.json({ ok: true, text: 'probe', sessions: [{ name: 'probe', status: 'running' }] });
    },
  });
  const input = new PassThrough();
  server.attach(input);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'fleet_await', arguments: { name: 'probe', seconds: 300 } } })}\n`);
  await new Promise((r) => setTimeout(r, 60));
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' })}\n`);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(lines.map((l) => l.id), [8], 'a ping waited behind a fleet_await');
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'Esc' } })}\n`);
  await new Promise((r) => setTimeout(r, 60));
  const after = statuses;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(statuses, after, 'a cancelled fleet_await kept asking the fleet');
  // And it answers nothing: the client stopped waiting for it.
  assert.deepEqual(lines.map((l) => l.id), [8]);
  input.end();
});

test('a legacy client that set its level to error is not sent the watcher’s info and warnings', async () => {
  const written = [];
  /** @type {Array<() => Promise<void>>} */
  const timers = [];
  let status = 'running';
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_level',
    watchMs: 1000,
    setTimer: (/** @type {any} */ fn) => timers.push(fn),
    write: (/** @type {string} */ l) => written.push(JSON.parse(l)),
    fetch: async (/** @type {string} */ url, /** @type {any} */ init) => {
      const body = JSON.parse(String(init.body));
      return Response.json(body.verb === 'start' ? { ok: true, text: 'Started probe.', sessions: [{ name: 'probe' }] } : { ok: true, text: 'probe', sessions: [{ name: 'probe', status }] });
    },
  });
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'logging/setLevel', params: { level: 'error' } }));
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fleet_start', arguments: { name: 'probe' } } }));
  written.length = 0;
  status = 'stopped';
  await timers.shift()?.();
  // Ended is `info`, under `error`: before this, it was sent all the same.
  assert.deepEqual(written, []);
});
