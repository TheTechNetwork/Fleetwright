#!/usr/bin/env node
// The tool a session that may start sessions asks the fleet with
// (docs/session-trees.md): a small MCP server on stdio, for Claude Code
// inside a session's container, that puts each ask to the session's own box
// over the session's own hook socket.
//
// STANDALONE ON PURPOSE, but for one file. Node and nothing else, no import
// from the repository but sandbox/mcp-wire.mjs, the MCP protocol's plumbing
// the fleet's own servers share (docs/mcp.md, "Two eras"): the box mounts
// both files, read-only, side by side, into the containers of sessions in a
// tree (src/core/claude.js), and the image knows nothing of either.
//
// IT HOLDS NOTHING AND DECIDES NOTHING. It names no session, no tree, no
// depth and no person: which session asks is which socket the ask arrives
// on, and whether it may, in which tree and how deep, are the box's record
// and the fleet's grant (src/core/hook-socket.js, FleetAsks). A session that
// rewrote this file in its own container (it cannot: the mount is read-only)
// or spoke to the socket directly could ask nothing more than this asks.
//
// AN MCP TASK HOLDS ALMOST NOTHING EITHER. Where the session's Claude Code
// declares MCP tasks, a start, or a wait on a child still going, is answered
// with a handle, and the parent session is told in a turn of its own when the
// child is no longer working. The handle is the child's name, its box and
// when it was asked for, with a MAC beside them under a key this server made
// when it started, so a handle it did not make is an unknown one; and every
// poll reads the box's own `list`, which the box limits to this session's
// tree by the socket it arrives on. What it keeps is how each MCP task
// ended, the first time it was seen to: completed, cancelled, or past its
// time, answered the same from then on (SEP-2663: an end is final). A
// restarted server has a new key and knows none of its old handles, which a
// client is told as it is told of any unknown one; the children are
// untouched.
//
// Every answer is the box's or the fleet's own words, passed on as they came.
//
// MCP over stdio is JSON-RPC 2.0, one message to a line.

import { request } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { serveMcp, McpError, CODES } from './mcp-wire.mjs';

const SOCKET = process.env.AGENT_SESSION_HOOK_SOCKET || '/run/hub/hub.sock';
const ROUTE = '/internal/fleet';
/** The box holds an ask up to 130 s; a little past that, and the box's words win. */
const ASK_MS = 135_000;
/** How often fleet_session_wait asks for the list, and for how long at most. */
const WAIT_EVERY_MS = 5_000;
const WAIT_MAX_S = 600;

const TOOLS = [
  {
    name: 'fleet_session_start',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    description:
      'Start a session of your own on a machine in the fleet, with a task: the words it starts working on. ' +
      'It runs as you do, in your mode and on what the fleet set for sessions started by sessions. Answers with what the fleet said.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'A few words a person reads in the list.' },
        task: { type: 'string', description: 'What the new session is to do, as its first message.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_session_list',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description: 'List the sessions in this session’s tree: each one’s name, machine, depth and state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fleet_session_read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description: 'Read the end of what a session this one started, or one those started, has on its screen.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The session, as fleet_session_list names it.' },
        lines: { type: 'integer', minimum: 1, maximum: 500, description: 'How many lines, from the end.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_session_stop',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    description: 'Stop a session this one started, or one those started.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The session, as fleet_session_list names it.' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'fleet_session_wait',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description: `Wait until a session this one started is no longer running, asking every ${WAIT_EVERY_MS / 1000} seconds, for at most the seconds given (${WAIT_MAX_S} at most). Answers with the list as it was last read.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The session, as fleet_session_list names it.' },
        seconds: { type: 'integer', minimum: 1, maximum: WAIT_MAX_S },
      },
      required: ['name', 'seconds'],
      additionalProperties: false,
    },
  },
];

/**
 * One ask to the box, answered with what it said: `{ ok, text, ... }`.
 * A box that cannot be reached is said to be that, in the box's own words
 * for a machine that is not connected (H9): nothing was sent.
 *
 * @param {string} op @param {Record<string, unknown>} params
 * @returns {Promise<{ ok: boolean, text: string, sessions?: Array<{ name: string, state: string }> }>}
 */
function ask(op, params) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ op, params });
    const req = request(
      { socketPath: SOCKET, method: 'POST', path: ROUTE, timeout: ASK_MS,
        headers: { 'content-type': 'application/json', host: 'hub', 'content-length': Buffer.byteLength(body) } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          try {
            const a = JSON.parse(text);
            resolve({ ...a, ok: a.ok === true, text: typeof a.text === 'string' ? a.text : String(a.error ?? '') });
          } catch {
            resolve({ ok: false, text: `The box answered with something that is not an answer (HTTP ${res.statusCode}).` });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({
      ok: false,
      text: e.message === 'timeout'
        ? 'The fleet did not answer in time, so it is not known whether that was done. fleet_session_list shows what this session has started.'
        : 'This machine is not connected to the fleet right now, so nothing was sent.',
    }));
    req.end(body);
  });
}

const pause = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** How long an MCP task follows a child still working: the longest a child in a tree is expected to work, and the hour after. */
const TASK_WORK_MS = 2 * 3_600_000;
/** And how long after that what it ended with is kept, so a client back late still collects it. */
const TASK_KEEP_MS = 3_600_000;
/** The whole of it, from when the handle was made, as the spec's `ttlMs` says: past it a handle is unknown. */
const TASK_TTL_MS = TASK_WORK_MS + TASK_KEEP_MS;
/** How often the client is asked to poll: the pace fleet_session_wait asks at. */
const TASK_POLL_MS = WAIT_EVERY_MS;

/**
 * The words the parent is told when a child is no longer working, by the
 * state the box's list gives it (core.js treeState), or null while it is.
 *
 * @param {{ name: string, hostId: string, state: string }} child
 * @returns {{ text: string, isError: boolean }|null}
 */
function settled(child) {
  const at = `${child.name} on ${child.hostId}`;
  switch (child.state) {
    case 'ready':
      return { text: `${at} is back at its prompt after working. That is as much "done" as the fleet can see: it stopped working, not that it did what was asked. fleet_session_read shows what it did.`, isError: false };
    case 'awaiting':
      return { text: `${at} is waiting for an answer and will not go further without one. fleet_session_read shows what it is asking.`, isError: false };
    case 'stopped':
      return { text: `${at} has ended.`, isError: false };
    case 'error':
      return { text: `${at} has failed.`, isError: true };
    case 'running':
      return null;
    default:
      return { text: `${at} is ${child.state}, which is not working.`, isError: false };
  }
}

/**
 * The key this server's handles are signed with, made when it starts and
 * never written anywhere. The bits beside a handle's facts were random and
 * nothing checked them, so anybody could write a handle for any name, at any
 * time; they are a MAC now.
 */
const HANDLE_KEY = randomBytes(32);
/** And a nonce in each, so two handles for one child at one millisecond still differ. */
const HANDLE_NONCE = 8;

/** @param {string} signed @returns {Buffer} 128 bits of HMAC-SHA256 over the handle's own text */
const macOf = (signed) => createHmac('sha256', HANDLE_KEY).update(signed).digest().subarray(0, 16);

/**
 * A handle for a child: its name, its box, when it was asked for and a
 * nonce, and a MAC over them. tasks/get reads the facts back out, once the
 * MAC says this server wrote them, and asks the box.
 *
 * @param {string} name @param {string} hostId @param {number} at
 */
function handleFor(name, hostId, at) {
  const facts = Buffer.from(JSON.stringify({ n: name, h: hostId, t: at, r: randomBytes(HANDLE_NONCE).toString('base64url') })).toString('base64url');
  return `fst_${facts}.${macOf(facts).toString('base64url')}`;
}

/** The facts a handle carries, or null for one this server did not make. @param {string} id */
function readHandle(id) {
  const m = /^fst_([A-Za-z0-9_-]{1,600})\.([A-Za-z0-9_-]{22})$/.exec(id);
  if (!m) return null;
  const said = Buffer.from(m[2], 'base64url');
  if (said.length !== 16 || !timingSafeEqual(said, macOf(m[1]))) return null;
  try {
    const f = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    return typeof f?.n === 'string' && typeof f?.h === 'string' && Number.isSafeInteger(f?.t) ? { name: f.n, hostId: f.h, at: f.t } : null;
  } catch {
    return null;
  }
}

/**
 * What each MCP task ended with, by its handle, the first time it was seen
 * to end: the child no longer working, the child gone from the list, a
 * cancel, or the two hours up. Answered as it was from then on (SEP-2663: a
 * task in a terminal status stays in it, with its result).
 *
 * IT WAS WORKED OUT AGAIN ON EVERY POLL, from the list as it then was and
 * after the two-hour check: a child back at its prompt and then given more
 * work read `working` again, a completed result was rewritten two hours on
 * to say the box never said it stopped working, and a cancel was let go of
 * two hours after it was made and read as the child then was.
 *
 * Kept as long as the handle's `ttlMs`, past which a handle is unknown, as
 * the spec lets it be; and bounded by count, oldest first. A handle whose
 * end was let go of for the count is unknown too (`forgotThrough`), never
 * worked out again into a different answer.
 *
 * @type {Map<string, { at: number, task: Record<string, unknown> }>}
 */
const ended = new Map();
const ENDED_KEPT = 4096;
/** The newest handle, by when it was made, whose end was let go of for the count. */
let forgotThrough = -Infinity;

/**
 * Keep what an MCP task ended with, and answer it.
 *
 * @template {Record<string, unknown>} T
 * @param {string} taskId @param {{ at: number }} facts @param {T} task
 * @returns {T}
 */
function settle(taskId, facts, task) {
  const now = Date.now();
  for (const [id, e] of ended) if (now - e.at > TASK_TTL_MS) ended.delete(id);
  ended.set(taskId, { at: facts.at, task });
  while (ended.size > ENDED_KEPT) {
    const [id, e] = /** @type {[string, { at: number }]} */ (ended.entries().next().value);
    forgotThrough = Math.max(forgotThrough, e.at);
    ended.delete(id);
  }
  return task;
}

/**
 * An MCP task as the spec writes it, for a child, from the box's list.
 *
 * @param {string} taskId @param {{ name: string, hostId: string, at: number }} facts
 * @param {{ name: string, hostId: string, state: string }} child @param {string} listed  the list, as the box wrote it
 */
function taskOf(taskId, facts, child, listed) {
  const done = settled(child);
  return {
    taskId,
    status: done ? 'completed' : 'working',
    ...(done ? {} : { statusMessage: `${child.name} is working on ${child.hostId}.` }),
    createdAt: new Date(facts.at).toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
    ...(done ? { result: { content: [{ type: 'text', text: `${done.text}\n\n${listed}` }], ...(done.isError ? { isError: true } : {}) } } : {}),
  };
}

/**
 * An MCP task that has ended without the box's word for how the child is:
 * past its time, or its child gone from the list. Completed, because the
 * handle is ours and was real, with words that say what is known, which is
 * that the fleet cannot tell (C-5). It was "no such task", as if the handle
 * had never been made.
 *
 * @param {string} taskId @param {{ name: string, hostId: string, at: number }} facts @param {string} text
 */
function endedUnknown(taskId, facts, text) {
  return {
    taskId,
    status: /** @type {const} */ ('completed'),
    createdAt: new Date(facts.at).toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_MS,
    result: { content: [{ type: 'text', text }] },
  };
}

/**
 * An MCP task as `tasks/get` answers it, or null for a handle this server
 * did not make (sandbox/mcp-wire.mjs NO_SUCH_TASK), or one past its time.
 * Once it has ended, what it ended with (`ended`); until then, what the
 * box's list says, and the child's own end is believed over the two hours
 * being up: only a child still working is followed for two hours.
 *
 * @param {string} taskId
 */
async function lookUp(taskId) {
  const facts = readHandle(taskId);
  if (!facts) return null;
  const age = Date.now() - facts.at;
  if (age > TASK_TTL_MS) return null;
  const was = ended.get(taskId);
  if (was) return was.task;
  if (facts.at <= forgotThrough) return null;
  const at = `${facts.name} on ${facts.hostId}`;
  const over = age > TASK_WORK_MS;
  const r = await ask('list', {});
  /** @param {string} why */
  const late = (why) => settle(taskId, facts, endedUnknown(taskId, facts, `This MCP task stopped following ${at} after two hours, ${why}. fleet_session_list says how it is now.`));
  if (!r.ok) {
    if (over) return late('and the box could not be asked how it is');
    throw new McpError(CODES.internal, r.text);
  }
  const child = /** @type {{ name: string, hostId: string, state: string }|undefined} */ ((r.sessions ?? []).find((s) => s.name === facts.name && /** @type {any} */ (s).hostId === facts.hostId));
  if (!child) return settle(taskId, facts, endedUnknown(taskId, facts, `${at} is no longer in this tree’s list, so the fleet cannot tell how it ended. fleet_session_list says what the tree holds now.`));
  const task = taskOf(taskId, facts, child, r.text);
  if (task.status !== 'working') return settle(taskId, facts, task);
  return over ? late('while the box still listed it as working') : task;
}

/**
 * The arguments, held to the tool's own schema before anything is asked of
 * the box: required, no others, and each of the type and within the bounds
 * the schema says. A tool error, not a protocol one, so the model reads why.
 * They were passed on as they came, for the box to refuse.
 *
 * @param {typeof TOOLS[number]} tool @param {Record<string, any>} args
 * @returns {string|null}
 */
function invalid(tool, args) {
  const props = /** @type {Record<string, any>} */ (tool.inputSchema.properties);
  // OWN PROPERTIES ONLY: `in` also finds what every object inherits, so an
  // argument named `constructor` passed as declared and went on to the hub.
  for (const key of Object.keys(args)) if (!Object.hasOwn(props, key)) return `${tool.name} takes no parameter \`${key}\`. It takes: ${Object.keys(props).join(', ')}.`;
  for (const need of /** @type {string[]} */ (/** @type {any} */ (tool.inputSchema).required ?? [])) {
    if (args[need] === undefined || args[need] === '') return `${tool.name} needs \`${need}\`, and none was given.`;
  }
  for (const [key, value] of Object.entries(args)) {
    const want = props[key];
    if (want.type === 'string' && typeof value !== 'string') return `\`${key}\` is words, in quotes.`;
    if (want.type === 'integer') {
      if (!Number.isSafeInteger(value)) return `\`${key}\` is a whole number.`;
      if ((want.minimum !== undefined && value < want.minimum) || (want.maximum !== undefined && value > want.maximum)) {
        return `\`${key}\` is between ${want.minimum ?? 'any'} and ${want.maximum ?? 'any'}.`;
      }
    }
  }
  return null;
}

/**
 * @param {string} name @param {Record<string, any>} args
 * @param {import('./mcp-wire.mjs').CallContext} ctx
 * @returns {Promise<any>}
 */
async function call(name, args, ctx) {
  switch (name) {
    case 'fleet_session_start': {
      const r = await ask('start', { task: args.task, ...(args.title !== undefined ? { title: args.title } : {}) });
      // A CHILD THAT STARTED, to a client that takes MCP tasks: a handle.
      const started = /** @type {any} */ (r).started;
      if (ctx.tasks && r.ok && started?.name && started?.hostId) return { task: handleFor(started.name, started.hostId, Date.now()), text: r.text };
      return r;
    }
    case 'fleet_session_list':
      return ask('list', {});
    case 'fleet_session_read': {
      const r = await ask('peek', { name: args.name, ...(args.lines !== undefined ? { lines: args.lines } : {}) });
      return r.ok && typeof /** @type {any} */ (r).lines === 'string' ? { ...r, text: /** @type {any} */ (r).lines } : r;
    }
    case 'fleet_session_stop':
      return ask('stop', { name: args.name });
    case 'fleet_session_wait': {
      const until = Date.now() + Math.min(Math.max(Number(args.seconds) || 0, 1), WAIT_MAX_S) * 1000;
      for (let first = true; ; first = false) {
        // A CANCEL ENDS THE WAIT: the client stopped waiting for it, and the
        // box is asked nothing more on its account.
        if (ctx.signal.aborted) return { ok: false, text: 'cancelled' };
        const r = await ask('list', {});
        if (!r.ok) return r;
        const it = /** @type {any} */ ((r.sessions ?? []).find((s) => s.name === args.name));
        if (!it || it.state !== 'running' || Date.now() + WAIT_EVERY_MS > until) return r;
        // STILL WORKING, to a client that takes MCP tasks: a handle now, and
        // the answer in a turn of its own when it is not.
        if (first && ctx.tasks) return { task: handleFor(it.name, it.hostId, Date.now()), text: r.text };
        await Promise.race([pause(WAIT_EVERY_MS), new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }))]);
      }
    }
    default:
      return null;
  }
}

const wire = serveMcp({
  serverInfo: { name: 'fleetwright-session-fleet', version: '1' },
  // A legacy client's handshake is what it always was, but for the version,
  // which is now one this server speaks and never the client's echoed back.
  instructions: (era) =>
    era === 'legacy'
      ? null
      : 'This session may start sessions of its own on the fleet’s machines (docs/session-trees.md). fleet_session_start starts one with a task; ' +
        'fleet_session_list says what this session’s tree holds; fleet_session_wait waits for one to stop working. Where your client takes MCP tasks, ' +
        'a start and a wait on a child still working come back as an MCP task, and you are told when the child is no longer working: do not also wait on it.',
  tools: (era) => (era === 'legacy' ? TOOLS.map(({ annotations: _hints, ...tool }) => tool) : TOOLS),
  call: async (params, ctx) => {
    const name = String(params?.name ?? '');
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new McpError(CODES.invalidParams, `No tool called ${name}.`);
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const bad = invalid(tool, args);
    if (bad) return { content: [{ type: 'text', text: bad }], isError: true };
    const r = await call(name, args, ctx);
    if (r?.task) {
      const facts = /** @type {{ name: string, hostId: string, at: number }} */ (readHandle(r.task));
      return { resultType: 'task', ...taskOf(r.task, facts, { name: facts.name, hostId: facts.hostId, state: 'running' }, r.text) };
    }
    return { content: [{ type: 'text', text: r.text }], isError: !r.ok };
  },
  tasks: {
    get: (taskId) => lookUp(taskId),
    // NOTHING IS STOPPED: the handle is the caller's wait, and the child goes
    // on. Ending one is fleet_session_stop. What is remembered is that it was
    // cancelled, unless it had already ended, which a cancel does not undo.
    cancel: async (taskId) => {
      const found = await lookUp(taskId);
      if (!found || found.status !== 'working') return found;
      const facts = /** @type {{ name: string, hostId: string, at: number }} */ (readHandle(taskId));
      const { result: _none, ...task } = endedUnknown(taskId, facts, '');
      return settle(taskId, facts, { ...task, status: /** @type {const} */ ('cancelled'), statusMessage: `Stopped following ${facts.name}. It is untouched: fleet_session_stop ends it.` });
    },
  },
  unknownMethod: (method) => `${method} is not something this server does.`,
});

wire.attachStdio(process.stdin, { write: (line) => process.stdout.write(`${line}\n`) });
