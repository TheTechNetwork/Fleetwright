// THE REVERSE API TOOLS, STARTED IN THE BUILT BROWSER IMAGE, WITH NO NETWORK.
// Run by sandbox.yml as `docker run --network none … fleetwright-session:web
// node /reverse-api-smoke.mjs`, through the image's own entrypoint, which is
// what lays the skill and the CLI's home out.
//
// test/reverse-api-mcp.test.js holds what the MCP server does with a
// stand-in CLI. This is the rest, which only the image can answer:
//
//   1. the CLI the image installed starts;
//   2. the MCP server is registered for every session, answers, and reaches
//      that CLI;
//   3. the skill is where Claude Code reads skills;
//   4. THE BROWSER HALF OF A CAPTURE: the Playwright MCP server the CLI
//      starts, started the way the CLI starts it (its arguments, from
//      auto_engineer.py) in the environment the MCP server gives the CLI
//      (cliEnv, imported from the image's own copy), drives the image's
//      Chromium to a page on loopback whose script calls an API, and that
//      call is in the recording the CLI would hand its model. With no
//      network, so the npx cache the image prepared is the only way it
//      could have started.
//
// NOT HERE: the model's half. Writing a client needs a provider and a
// signed-in account, and nothing in CI is either.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const RUN_ID = 'fleetwright-smoke';
const step = (/** @type {string} */ s) => console.log(`\n--- ${s}`);
const die = (/** @type {string} */ s) => {
  console.error(`FAILED: ${s}`);
  process.exit(1);
};

/**
 * An MCP client over a child's stdio.
 * @param {string} command @param {string[]} args @param {NodeJS.ProcessEnv} [env]
 */
function mcp(command, args, env = process.env) {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  /** @type {Map<number, (m: any) => void>} */
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (l) => {
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      return;
    }
    waiting.get(m.id)?.(m);
  });
  let next = 1;
  /** @param {string} method @param {any} [params] @param {number} [ms] @returns {Promise<any>} */
  const rpc = (method, params, ms = 60_000) => new Promise((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => reject(new Error(`${command} did not answer ${method} in ${ms / 1000}s`)), ms);
    waiting.set(id, (m) => {
      clearTimeout(timer);
      if (m.error) reject(new Error(`${method}: ${m.error.message}`));
      else resolve(m.result);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const start = async () => {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fleetwright-smoke', version: '1' } }, 120_000);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  };
  return { child, rpc, start };
}

step('1. the CLI the image installed starts');
const version = spawnSync('reverse-api-engineer', ['--version'], { encoding: 'utf8' });
if (version.status !== 0) die(`reverse-api-engineer --version exited ${version.status}: ${version.stderr}`);
console.log(version.stdout.trim());
// ONE CLAUDE CODE: the Agent SDK's own copy was removed when the image was
// built, so the one it starts is the image's pinned CLI on PATH.
const bundled = spawnSync('/opt/fleetwright-reverse-api/venv/bin/python', ['-c', 'import claude_agent_sdk, pathlib; print(pathlib.Path(claude_agent_sdk.__file__).parent / "_bundled")'], { encoding: 'utf8' }).stdout.trim();
if (!bundled || existsSync(bundled)) die(`the Agent SDK still carries a Claude Code of its own at ${bundled}`);
if (spawnSync('claude', ['--version'], { encoding: 'utf8' }).status !== 0) die('no claude on PATH for the Agent SDK to start');

step('2. the MCP server is registered for every session, and answers');
const registered = JSON.parse(readFileSync('/root/.claude.json', 'utf8')).mcpServers?.['reverse-api'];
if (registered?.command !== 'fleetwright-reverse-api-mcp') die(`/root/.claude.json registers ${JSON.stringify(registered)}`);
const server = mcp('fleetwright-reverse-api-mcp', []);
await server.start();
const tools = (await server.rpc('tools/list')).tools.map((/** @type {any} */ t) => t.name);
console.log(tools.join(', '));
if (!tools.includes('reverse_api_capture')) die('the server offers no capture tool');
const runs = await server.rpc('tools/call', { name: 'reverse_api_runs', arguments: {} });
if (runs.isError) die(`reverse_api_runs: ${runs.content[0].text}`);
console.log(`reverse_api_runs: ${runs.content[0].text.slice(0, 200)}`);
server.child.kill();

step('2b. the 2026-07-28 revision, and an MCP task from start to end, with no model');
// As Claude Code speaks to it from 2.1.292: server/discover first, and every
// request with its version and the client's capabilities in `_meta`
// (docs/mcp.md, "Two eras"). A job for a run that does not exist ends at
// once, without a client, which is an MCP task's whole round trip and asks
// no model anything.
const modern = mcp('fleetwright-reverse-api-mcp', []);
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } };
const discovered = await modern.rpc('server/discover', { _meta: meta }, 120_000);
if (!discovered.supportedVersions?.includes('2026-07-28') || !discovered.capabilities?.extensions?.['io.modelcontextprotocol/tasks']) die(`server/discover answered ${JSON.stringify(discovered).slice(0, 300)}`);
const handle = await modern.rpc('tools/call', { name: 'reverse_api_engineer', arguments: { run_id: 'fleetwright-smoke-no-such-run', goal: 'nothing' }, _meta: meta });
if (handle.resultType !== 'task' || !/^job-[0-9a-f-]{36}$/.test(String(handle.taskId))) die(`reverse_api_engineer answered ${JSON.stringify(handle).slice(0, 300)}, not an MCP task`);
/** @type {any} */
let polled = null;
for (let i = 0; i < 120 && polled?.status !== 'completed'; i++) {
  polled = await modern.rpc('tasks/get', { taskId: handle.taskId, _meta: meta });
  if (polled.status !== 'completed') await new Promise((r) => setTimeout(r, 500));
}
if (polled?.status !== 'completed' || polled.result?.isError !== true) die(`the MCP task for a job that cannot work ended as ${JSON.stringify(polled).slice(0, 300)}`);
console.log(`an MCP task ${handle.taskId}: working, then completed: ${polled.result.content[0].text.split('\n').slice(0, 2).join(' ')}`);
modern.child.kill();

step('3. the skill is where Claude Code reads skills, and the CLI\'s home is in the session\'s volume');
if (!existsSync('/root/.claude/skills/reverse-api-engineer/SKILL.md')) die('no ~/.claude/skills/reverse-api-engineer/SKILL.md');
if (readFileSync('/root/.claude/skills/reverse-api-engineer/SKILL.md', 'utf8').split('\n')[1] !== 'name: reverse-api-engineer') die('the skill has no name line');
const home = path.join(os.homedir(), '.reverse-api');
if (realpathSync(home) !== '/root/.claude/reverse-api') die(`~/.reverse-api is ${realpathSync(home)}, not in the session's volume`);
const config = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'));
if (config.agent_provider !== 'auto') die(`the CLI's provider is ${config.agent_provider}, which drives a desktop Chrome`);
console.log(`~/.reverse-api -> /root/.claude/reverse-api, agent_provider ${config.agent_provider}`);

step('4. the browser half of a capture, recorded, with no network');
// A page whose script calls an API, which is the traffic a capture exists for.
const site = http.createServer((req, res) => {
  if (req.url === '/api/items') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ items: ['fleetwright-smoke-item'] }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>shop</title><ul id="l"></ul><script>fetch("/api/items").then(r => r.json()).then(d => { document.getElementById("l").innerHTML = d.items.map(i => "<li>" + i + "</li>").join(""); });</script>');
});
await new Promise((resolve) => site.listen(0, '127.0.0.1', () => resolve(null)));
const port = /** @type {import('node:net').AddressInfo} */ (site.address()).port;

const pkg = spawnSync('/opt/fleetwright-reverse-api/venv/bin/python', ['-c', 'from reverse_api.config import PLAYWRIGHT_MCP_PACKAGE as p; print(p)'], { encoding: 'utf8' }).stdout.trim();
if (!pkg) die('the CLI names no Playwright MCP package');
const { cliEnv } = await import('/usr/local/lib/fleetwright-reverse-api-mcp.mjs');
// The CLI's own arguments for it (auto_engineer.py, the `auto` provider).
const browser = mcp('npx', [pkg, 'run-mcp-server', '--run-id', RUN_ID, '--headless'], cliEnv());
await browser.start();
const went = await browser.rpc('tools/call', { name: 'browser_navigate', arguments: { url: `http://127.0.0.1:${port}/` } }, 120_000);
if (went.isError) die(`browser_navigate: ${JSON.stringify(went.content)}`);
const seen = await browser.rpc('tools/call', { name: 'browser_wait_for', arguments: { text: 'fleetwright-smoke-item' } }, 60_000);
if (seen.isError) die(`the page's API call never rendered: ${JSON.stringify(seen.content)}`);
await browser.rpc('tools/call', { name: 'browser_close', arguments: {} }, 60_000);
browser.child.kill();
site.close();

const har = path.join(home, 'runs', 'har', RUN_ID, 'recording.har');
for (let i = 0; i < 50 && !existsSync(har); i++) await new Promise((r) => setTimeout(r, 100));
if (!existsSync(har)) die(`no recording at ${har}`);
const entries = JSON.parse(readFileSync(har, 'utf8')).log.entries;
const api = entries.find((/** @type {any} */ e) => e.request.url.endsWith('/api/items'));
if (!api) die(`the recording has ${entries.length} entries and not the page's API call`);
console.log(`${pkg} drove Chromium to the page, and the recording holds ${api.request.method} ${new URL(api.request.url).pathname} -> ${api.response.status}`);

console.log('\nThe CLI starts, the MCP server answers and reaches it, the skill is in place, and the browser half of a capture records an API call, with no network.');
