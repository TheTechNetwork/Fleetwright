#!/usr/bin/env node
// The tool a session that may start sessions asks the fleet with
// (docs/session-trees.md): a small MCP server on stdio, for Claude Code
// inside a session's container, that puts each ask to the session's own box
// over the session's own hook socket.
//
// STANDALONE ON PURPOSE. Node and nothing else, no import from the
// repository: the box mounts this one file, read-only, into the containers of
// sessions in a tree (src/core/claude.js), and the image knows nothing of it.
//
// IT HOLDS NOTHING AND DECIDES NOTHING. It names no session, no tree, no
// depth and no person: which session asks is which socket the ask arrives
// on, and whether it may, in which tree and how deep, are the box's record
// and the fleet's grant (src/core/hook-socket.js, FleetAsks). A session that
// rewrote this file in its own container (it cannot: the mount is read-only)
// or spoke to the socket directly could ask nothing more than this asks.
//
// Every answer is the box's or the fleet's own words, passed on as they came.
//
// MCP over stdio is JSON-RPC 2.0, one message to a line.

import { request } from 'node:http';
import { createInterface } from 'node:readline';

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
    description: 'List the sessions in this session’s tree: each one’s name, machine, depth and state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fleet_session_read',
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

/** @param {string} name @param {Record<string, any>} args */
async function call(name, args) {
  switch (name) {
    case 'fleet_session_start':
      return ask('start', { task: args.task, ...(args.title !== undefined ? { title: args.title } : {}) });
    case 'fleet_session_list':
      return ask('list', {});
    case 'fleet_session_read': {
      const r = await ask('peek', { name: args.name, ...(args.lines !== undefined ? { lines: args.lines } : {}) });
      return r.ok && typeof r.lines === 'string' ? { ...r, text: r.lines } : r;
    }
    case 'fleet_session_stop':
      return ask('stop', { name: args.name });
    case 'fleet_session_wait': {
      const until = Date.now() + Math.min(Math.max(Number(args.seconds) || 0, 1), WAIT_MAX_S) * 1000;
      for (;;) {
        const r = await ask('list', {});
        if (!r.ok) return r;
        const it = (r.sessions ?? []).find((s) => s.name === args.name);
        if (!it || it.state !== 'running' || Date.now() + WAIT_EVERY_MS > until) return r;
        await pause(WAIT_EVERY_MS);
      }
    }
    default:
      return null;
  }
}

/** @param {unknown} msg */
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

/** @param {any} msg */
async function handle(msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return;
  const reply = (/** @type {unknown} */ result) => { if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result }); };
  const fail = (/** @type {number} */ code, /** @type {string} */ message) => { if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code, message } }); };
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fleetwright-session-fleet', version: '1' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const r = await call(String(msg.params?.name ?? ''), msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {});
      if (!r) return fail(-32602, `No tool called ${String(msg.params?.name ?? '')}.`);
      return reply({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default:
      // A notification needs no answer; anything else asked is not here.
      if (msg.id !== undefined) fail(-32601, `${msg.method} is not something this server does.`);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'That line is not JSON.' } });
  }
  void handle(msg);
});
