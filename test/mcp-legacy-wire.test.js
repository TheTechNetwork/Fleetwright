// A legacy MCP client gets today's bytes, at the wire, on both transports.
//
// THE PROMISE THE DUAL-ERA WORK RESTS ON (docs/mcp.md, "Two eras"). The
// server learned to answer the 2026-07-28 revision: `server/discover`,
// per-request `_meta`, `resultType`, MCP tasks. A client that speaks
// `initialize` must not see any of it, and "any of it" is checked here byte
// for byte rather than field by field, because a field-by-field test passes
// a new key nobody asserted on.
//
// THE FIXTURE WAS RECORDED FROM THE SERVER BEFORE THE CHANGE, with
// `MCP_RECORD_LEGACY_WIRE=1 node --test test/mcp-legacy-wire.test.js`, on the
// commit this file was added in, and never by hand. Recording it again from
// the new code would prove only that the code agrees with itself; a change to
// legacy bytes is a decision, and it belongs in the fixture's diff where a
// reviewer reads it.
//
// The one legacy change the dual-era work makes on purpose, `logging/setLevel`
// being honoured, is not in this conversation: it is tested on its own in
// test/mcp.test.js, because before it the level was stored and ignored.
//
//   node --test test/mcp-legacy-wire.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mcpRoutes } from '../src/mcp/routes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(root, 'test/fixtures/mcp-legacy-wire.json');
const RECORD = process.env.MCP_RECORD_LEGACY_WIRE === '1';

/**
 * A stand-in for the coordinator, answering in the shapes the real one does:
 * `start` with the session record, `send` queued behind work, and `status`
 * running until the message has been sent and stopped after, so the
 * watcher's notification lands at one known point in the conversation.
 */
function fleet() {
  let sent = false;
  /** @param {any} body */
  const answer = (body) => {
    if (body.verb === 'start') return { ok: true, text: 'Started probe in /work.', hostId: 'deb132', sessions: [{ name: 'probe', hostId: 'deb132', status: 'running', createdAt: 1 }] };
    if (body.verb === 'send') {
      sent = true;
      return { ok: true, sent: 'queued', position: 1, queuedMessages: 1, why: 'working', text: '"probe" is working, so nothing was typed. Your message is next in line and is typed when it is back at its prompt.' };
    }
    if (body.verb === 'status') return { ok: true, text: 'probe', sessions: [{ name: 'probe', hostId: 'deb132', status: sent ? 'stopped' : 'running', createdAt: 1, createdBy: 'fleet:owner@example.com' }] };
    if (body.verb === 'list') return { ok: true, text: 'probe on deb132, running.' };
    return { ok: false, text: `unexpected ${body.verb}` };
  };
  /** @param {string} url @param {any} [init] */
  const call = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/me') return Response.json({ email: 'owner@example.com' });
    if (pathname === '/api/intent') return Response.json(answer(JSON.parse(String(init.body))));
    return Response.json({ ok: false }, { status: 404 });
  };
  return { call };
}

/** The legacy conversation, one request at a time, as Claude Code before 2.1.292 held it. */
const STDIO = [
  { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'claude-code', version: '2.1.251' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fleet_start', arguments: { name: 'probe', task: 'run the tests and report what failed' } } },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fleet_send', arguments: { name: 'probe', text: 'LEGACY-WIRE-MESSAGE-TEXT' } } },
  { jsonrpc: '2.0', id: 4, method: 'ping' },
  // The watcher's notification arrives between here and the next request.
  { wait: 'notifications/message' },
  { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'fleet_nonesuch', arguments: {} } },
  { jsonrpc: '2.0', id: 6, method: 'resources/list' },
  { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'fleet_list', arguments: {} } },
];

/** Every line the real stdio binary writes, in order, for the conversation above. */
async function stdioWire() {
  const { call } = fleet();
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const answered = await call(`http://fleet${req.url}`, { method: req.method, body });
    res.writeHead(answered.status, { 'content-type': 'application/json' });
    res.end(await answered.text());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {any} */ (server.address()).port;
  const child = spawn(process.execPath, [path.join(root, 'bin/fleetwright-mcp')], {
    env: {
      PATH: process.env.PATH,
      FLEETWRIGHT_COORDINATOR_URL: `http://127.0.0.1:${port}`,
      FLEETWRIGHT_CREDENTIAL: 'fwk_legacy_wire',
      FLEETWRIGHT_MCP_WATCH_SECONDS: '1',
      FLEETWRIGHT_MCP_BUDGET_MINUTES: '15',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  /** @type {string[]} */
  const lines = [];
  /** @type {Array<(line: string) => void>} */
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
    waiting.shift()?.(line);
  });
  const next = () => new Promise((resolve) => waiting.push(resolve));
  try {
    for (const step of STDIO) {
      if ('wait' in step) {
        // Already here, or the next line.
        const have = lines.some((l) => l.includes(`"${step.wait}"`));
        if (!have) await next();
        continue;
      }
      const answered = 'id' in step ? next() : null;
      child.stdin.write(`${JSON.stringify(step)}\n`);
      if (answered) await answered;
    }
  } finally {
    child.kill();
    server.close();
  }
  return lines;
}

/** The same server over HTTP, through the routes both coordinators serve, as a legacy client posts to it. */
async function httpWire() {
  const { call } = fleet();
  const deps = /** @type {any} */ ({
    verifyCredential: async (/** @type {string} */ token) => (token === 'fwk_legacy_wire' ? { email: 'owner@example.com' } : null),
    selfOrigin: 'https://fleet.example',
    localFetch: call,
    authorizations: {},
  });
  /** @param {string} method @param {any} body @param {Record<string, string>} [headers] */
  const post = async (method, body, headers = {}) => {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const answer = await mcpRoutes(
      {
        method,
        path: '/mcp',
        origin: 'https://fleet.example',
        query: new URLSearchParams(),
        body,
        authorization: 'Bearer fwk_legacy_wire',
        headers: { get: (/** @type {string} */ name) => lower[name.toLowerCase()] ?? null },
      },
      deps,
    );
    return { status: answer?.status, json: answer?.json ?? null };
  };
  return [
    // 2025-03-26 and before: no MCP-Protocol-Version header on anything.
    await post('POST', { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'old', version: '1' } } }),
    await post('POST', { jsonrpc: '2.0', method: 'notifications/initialized' }),
    await post('POST', [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]),
    // 2025-06-18 and later send the header with the version they agreed.
    await post('POST', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-11-25' }),
    await post('POST', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'fleet_list', arguments: {} } }, { 'MCP-Protocol-Version': '2025-11-25' }),
    await post('POST', { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'fleet_nonesuch', arguments: {} } }, { 'MCP-Protocol-Version': '2025-11-25' }),
    await post('POST', { jsonrpc: '2.0', id: 6, method: 'nonesuch/method' }, { 'MCP-Protocol-Version': '2025-11-25' }),
    await post('GET', null),
  ];
}

test('a legacy client gets the same bytes it got before the dual-era change, on stdio and over HTTP', { timeout: 30_000 }, async () => {
  const stdio = await stdioWire();
  const http = (await httpWire()).map((r) => JSON.stringify(r));
  if (RECORD) {
    writeFileSync(FIXTURE, `${JSON.stringify({ stdio, http }, null, 1)}\n`);
    return;
  }
  const want = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.deepEqual(stdio, want.stdio, 'the stdio conversation changed for a legacy client');
  assert.deepEqual(http, want.http, 'the HTTP conversation changed for a legacy client');
  // And the words of a message are nowhere in it: the queued reply says
  // where it is in line, never what it says.
  assert.ok(!stdio.join('\n').includes('LEGACY-WIRE-MESSAGE-TEXT'));
});
