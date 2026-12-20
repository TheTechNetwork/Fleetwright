// The remote MCP endpoint, through a REAL coordinator.
//
// test/mcp-oauth.test.js already covers PKCE, redirect safety, single-use codes
// and the rest, by calling mcpRoutes() directly. Everything there passed while
// nothing served the endpoint at all — the route table was written, tested, and
// wired into neither coordinator, so `POST /mcp` was a 401 from the token gate
// with no `WWW-Authenticate` header and no way for a client to get further.
//
// That is this repository's recurring failure in its usual costume: TRUE WHERE
// IT WAS WRITTEN, QUIETLY FALSE ONE LAYER UP. So these tests go through the
// coordinator's own HTTP server, over a socket, exactly as a client would.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Coordinator } from './helpers/node-coordinator.js';
import worker from '../worker/src/worker.js';
import { isMcpPath } from '../src/mcp/routes.js';
import { s256 } from '../src/mcp/oauth.js';

/**
 * A coordinator with sign-in configured, on a loopback port.
 *
 * No admin token: these routes have to work on a coordinator whose only
 * credentials are per-person, which is every real one.
 *
 * @param {import('node:test').TestContext} t
 */
async function coordinator(t) {
  const before = { ...process.env };
  process.env.FLEETWRIGHT_AUTH_ISSUERS = 'https://accounts.google.com';
  process.env.FLEETWRIGHT_AUTH_AUDIENCES = '123-abc.apps.googleusercontent.com,network.thetech.fleetwright';
  process.env.FLEETWRIGHT_AUTH_ALLOW = 'owner@example.com';
  const c = new Coordinator();
  const port = await c.listen(0, '127.0.0.1');
  t.after(async () => {
    await c.close();
    process.env = before;
  });
  return { c, base: `http://127.0.0.1:${port}` };
}

// --- discovery, which happens before anybody has a credential ---------------

test('a client with no credential can discover how to get one', async (t) => {
  const { base } = await coordinator(t);

  // THE 401 IS THE ENTRY POINT. Without the header, a client reports the
  // endpoint as broken rather than as protected and never looks for the rest.
  const refused = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(refused.status, 401);
  const challenge = String(refused.headers.get('www-authenticate'));
  assert.match(challenge, /^Bearer /);
  assert.match(challenge, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);

  // And the document it names exists, and names the authorization server.
  const resource = await fetch(`${base}/.well-known/oauth-protected-resource`);
  assert.equal(resource.status, 200);
  const meta = /** @type {any} */ (await resource.json());
  // The RESOURCE is the endpoint, not the origin (RFC 9728) — a client sends
  // this back as the `resource` parameter, and the origin would not match.
  assert.equal(meta.resource, `${base}/mcp`);
  assert.deepEqual(meta.authorization_servers, [base]);

  const server = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(server.status, 200);
  const as = /** @type {any} */ (await server.json());
  assert.equal(as.registration_endpoint, `${base}/oauth/register`);
  // PKCE, advertised. A client that cannot see S256 here may not send one.
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
});

// --- the flow, end to end ---------------------------------------------------

test('register, sign in, spend the code, and talk MCP', async (t) => {
  const { c, base } = await coordinator(t);

  const registered = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:51000/callback'], client_name: 'a test client' }),
  });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = /** @type {any} */ (await registered.json());
  assert.match(clientId, /^mcp_/);

  // The page. Its content is tested in mcp-oauth.test.js; what matters here is
  // that a browser reaches it at all, and gets HTML rather than a JSON refusal.
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = await s256(verifier);
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: 'http://127.0.0.1:51000/callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    response_type: 'code',
  });
  const page = await fetch(`${base}/oauth/authorize?${q}`);
  assert.equal(page.status, 200);
  assert.match(String(page.headers.get('content-type')), /text\/html/);
  const html = await page.text();
  // The Google client id out of the audience list, and no Apple button, because
  // no Services ID is configured. An Apple button that cannot work is worse
  // than none: it fails at Apple with `invalid_client` and explains nothing.
  //
  // Matched WHERE IT IS USED, not merely present somewhere in the page. A bare
  // includes() of a hostname passes if the string turns up in a comment, and
  // CodeQL flags the shape for the same reason it is a weak assertion.
  assert.match(html, /client_id: "123-abc\.apps\.googleusercontent\.com"/);
  assert.equal(/appleid/.test(html), false);

  // Signing in for real needs Google to sign something, so the ID token is the
  // one thing stubbed — issueCode is what the POST would have called.
  const issued = c.core.mcpAuthorizations.issueCode({
    email: 'owner@example.com',
    name: 'The Owner',
    clientId,
    redirectUri: 'http://127.0.0.1:51000/callback',
    challenge,
  });
  assert.equal(issued.ok, true);

  // FORM-ENCODED, because RFC 6749 says so and clients do it. This is the step
  // that fails if a coordinator reads only JSON — at the very end of a flow the
  // person has already completed.
  const token = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: /** @type {any} */ (issued).code,
      client_id: clientId,
      redirect_uri: 'http://127.0.0.1:51000/callback',
      code_verifier: verifier,
    }),
  });
  assert.equal(token.status, 200);
  const grant = /** @type {any} */ (await token.json());
  assert.equal(grant.token_type, 'Bearer');
  assert.match(grant.access_token, /^fwk_/);
  // AN ACCESS TOKEN IS A DEVICE CREDENTIAL, in the same list as every phone,
  // revocable the same way. That is the whole reason there are no refresh
  // tokens: there is only one kind of credential to reason about.
  const named = c.core.clients.list().find((/** @type {any} */ r) => r.name.includes('an MCP client'));
  assert.ok(named, 'the credential should be listed as what it is');
  assert.equal(named.email, 'owner@example.com');

  // And it works.
  const talk = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${grant.access_token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    }),
  });
  assert.equal(talk.status, 200);
  const reply = /** @type {any} */ (await talk.json());
  // The version the client asked for, not a hardcoded one. Claude Code 2.1.251
  // opens with 2025-11-25 and reported "server does not advertise tools
  // capability" when this was pinned to 2024-11-05 — while 32 unit tests passed.
  assert.equal(reply.result.protocolVersion, '2025-11-25');
  assert.ok(reply.result.capabilities.tools);

  // A code is single use. Spending it twice is what a stolen one looks like.
  const again = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: /** @type {any} */ (issued).code,
      client_id: clientId,
      redirect_uri: 'http://127.0.0.1:51000/callback',
      code_verifier: verifier,
    }),
  });
  assert.equal(again.status, 400);
});

test('a batch is a list, and a batch of notifications gets 202 with no body', async (t) => {
  const { c, base } = await coordinator(t);
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'a test');

  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]),
  });
  // 202 and NOTHING. `[]` is a JSON-RPC error, and a body with no id is one the
  // client cannot match to anything.
  assert.equal(res.status, 202);
  assert.equal(await res.text(), '');
});

test('an unknown client is refused before anybody signs in', async (t) => {
  const { base } = await coordinator(t);
  // issueCode already refuses this — but only AFTER a person has handed their
  // password to Google, which is the one failure this flow must not have. A
  // coordinator that has forgotten a registration says so first.
  const q = new URLSearchParams({
    client_id: 'mcp_neverseen',
    redirect_uri: 'http://127.0.0.1:51000/callback',
    code_challenge: 'x'.repeat(43),
    code_challenge_method: 'S256',
  });
  const page = await fetch(`${base}/oauth/authorize?${q}`);
  assert.equal(page.status, 400);
  assert.match(await page.text(), /register itself/);
});

// --- the bug this wiring nearly shipped -------------------------------------

test('wiring MCP in did not eat every other POST body', async (t) => {
  const { base } = await coordinator(t);
  // The first version of the dispatch read the request body to decide whether
  // the route was one of its own. That consumes the stream, so every handler
  // below it received an empty request — not a 404, but a route that silently
  // gets nothing. `/api/session` reading its idToken is the proof it still has
  // a body to read.
  const res = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ idToken: 'not.a.jwt' }),
  });
  assert.equal(res.status, 401);
  const body = /** @type {any} */ (await res.json());
  assert.equal(body.error.code, 'unauthorised');
  // The reason names the token, which it can only do having read one.
  assert.match(body.text, /JWT/i);
});

// --- ownership, when the fleet chose the name -------------------------------

test('a session the fleet named is still yours to stop', async () => {
  // `start` with no name records the name the FLEET chose. This read
  // `params.name || reply.name`, and a reply has no `name` — it carries
  // `sessions: [record]`, the same shape that made fleet_await blind. So an
  // unnamed start recorded nothing and its session was unstoppable for the
  // rest of the conversation, refused with "not started in this conversation"
  // about a session started seconds earlier.
  //
  // An agent worked this out from behaviour alone — the named session stopped,
  // the auto-named one never did — and left an idle session holding a slot.
  const { McpServer } = await import('../src/mcp/server.js');
  /** @type {string[]} */
  const verbs = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async (/** @type {any} */ _url, /** @type {any} */ init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      verbs.push(body.verb);
      return {
        status: 200,
        json: async () => ({
          ok: true,
          text: `${body.verb} ok`,
          // The fleet names it when the caller does not.
          sessions: [{ name: 'cc-tough-stoat', status: 'running' }],
        }),
      };
    },
  });
  /** @param {string} name @param {any} args */
  const call = (name, args) =>
    server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });

  await call('fleet_start', { brief: 'a note' });
  const stopped = await call('fleet_stop', { name: 'cc-tough-stoat' });
  assert.equal(stopped.result.isError, undefined, String(stopped.result.content[0].text));
  assert.ok(verbs.includes('stop'), 'the stop never reached the fleet');
});

test('a started session is placeable before the next health frame', async () => {
  // The registry learns sessions only from health frames, so `start` answered
  // "Started X" and an await one call later was refused with "No host reports a
  // session named X. It may exist on a host that is currently offline" — about
  // a session the same host had just confirmed creating. Pushing health after
  // start narrowed that window; the frame still has to travel.
  const { HostRegistry } = await import('../src/fleet/coordinator/registry.js');
  const reg = new HostRegistry({ now: () => 1000 });
  reg.connect('deb13-staging', {});
  reg.recordHealth('deb13-staging', {
    hostId: 'deb13-staging',
    protocol: 2,
    labels: [],
    maxSessions: 5,
    running: 0,
    free: 5,
    resumable: [],
    sessions: [{ name: 'older', status: 'stopped' }],
    loadavg: [0, 0, 0],
    loggedIn: true,
    claudeAccounts: 1,
    hub: { reachable: true },
  });
  assert.deepEqual(reg.findSessions('fresh'), []);

  reg.noteSessions('deb13-staging', [{ name: 'fresh', status: 'running' }]);
  assert.equal(reg.findSessions('fresh').length, 1);
  // MERGED, NOT REPLACED. A start reply describes one session; treating it as
  // the whole truth would erase every other session on that box.
  assert.equal(reg.findSessions('older').length, 1);
});

test('read_log says to collect the output before stopping', async () => {
  // "Survives the session ending, so this is how you collect a result" — but a
  // STOP removes the container, and with it the output. An agent followed the
  // documented order, stopped the session, and was told "no container and no
  // pane" by the tool that had promised to survive.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const tools = toolsFor();
  const read = tools.find((t) => t.name === 'fleet_read_log');
  assert.match(String(read?.description), /BEFORE YOU STOP/);
  const stop = tools.find((t) => t.name === 'fleet_stop');
  assert.match(String(stop?.description), /fleet_read_log FIRST/);
});

// --- parameters that quietly do nothing ------------------------------------

test('brief says it is not the task', async () => {
  // An agent read `brief` as the work to run — reasonably: the schema was
  // `{type:'string', maxLength:500}` and said nothing else. It started a
  // session, waited for a result, and got a REPL at an empty prompt with
  // nothing having failed anywhere. Silence looks like success, which makes a
  // no-op parameter the worst shape a parameter can have.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const start = toolsFor().find((t) => t.name === 'fleet_start');
  const brief = String(start?.inputSchema.properties.brief.description || '');
  assert.match(brief, /NOT the task/);
  assert.match(brief, /never given to the model/);
  // And the tool itself says the session arrives idle, so a plan is not built
  // around handing it work.
  assert.match(String(start?.description), /COMES UP IDLE/);
});

test('every text parameter carries its own words', async () => {
  // The generated schema dropped `describe` on the floor for `text` params, so
  // the two prose fields on `start` arrived with a length limit and no meaning.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const start = toolsFor().find((t) => t.name === 'fleet_start');
  for (const param of ['title', 'brief']) {
    assert.ok(
      String(start?.inputSchema.properties[param].description || '').length > 20,
      `${param} has no description, so a caller has to guess what it does`,
    );
  }
});

test('fleet_health answers with capacity, not the word ok', async () => {
  // `health` replies `{ ok: true, text: 'ok', health: {…} }` and the server
  // rendered `text` alone — so a tool described as "capacity and load" returned
  // the single word "ok". The interesting half was fetched, sent across the
  // fleet, and dropped at the last hop.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => ({
        ok: true,
        text: 'ok',
        health: {
          running: 2,
          maxSessions: 5,
          free: 3,
          loadavg: [0.1, 0.2, 0.3],
          cpus: 3,
          labels: ['linux'],
          // THE ORDINARY STATE OF EVERY BOX under one-account-per-person: no
          // Claude account of its own, and two people who have linked theirs.
          loggedIn: false,
          claudeAccounts: 2,
          hostId: 'deb13-staging',
          // The countdown a tester learned from `verify` out of desperation,
          // and the drift they met as "does not know that command".
          credential: { state: 'valid', expiresAt: Date.now() + 11 * 60_000 },
          updates: { appBehind: 2 },
        },
      }),
    }),
  });
  const reply = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_health', arguments: {} },
  });
  const text = String(reply.result.content[0].text);
  assert.notEqual(text, 'ok');
  // WHICH BOX. This was #311, which I closed on the strength of a commit that
  // only fixed the login banner beside it — caught by running the tool rather
  // than by re-reading the diff.
  assert.match(text, /^deb13-staging/m);
  assert.match(text, /2\/5 sessions running/);
  assert.match(text, /tags: linux/);
  // ON HOW MANY CORES: 20 is a quiet eight-core box or a three-core runner at
  // the start of a simulator boot, and the line said only the 20.
  assert.match(text, /load 0\.1 0\.2 0\.3 on 3 cores/);
  // AND IT DOES NOT CALL A HEALTHY HOST BROKEN. This asserted `/NOT LOGGED IN/`
  // and so pinned the bug in place: `loggedIn: false` is the ordinary state of
  // every box now, and two beta testers read that banner and concluded the
  // fleet was dead while `fleet_start` worked on the same machine.
  assert.equal(/NOT LOGGED IN/.test(text), false, 'a healthy host is being reported as broken');
  assert.match(text, /2 logins here/);
  // Both facts travelled on every health frame and only `fleet_verify` and
  // `fleetwright update` ever looked at them.
  assert.match(text, /11 minutes left/);
  assert.match(text, /2 commits behind/);
  assert.match(text, /fleetwright update --restart/);
});

test('a host nobody has linked an account on says so, and says how to fix it', async () => {
  // The fact that actually decides whether a session can do anything, and the
  // remedy in the same sentence — a refusal that names no next step is what
  // ended one tester's first run.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => ({ ok: true, text: 'ok', health: { running: 0, maxSessions: 5, free: 5, claudeAccounts: 0 } }),
    }),
  });
  const reply = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_health', arguments: {} },
  });
  const text = String(reply.result.content[0].text);
  assert.match(text, /NOBODY’S VAULT GIVES THIS HOST A CLAUDE LOGIN/);
  assert.match(text, /approve this machine from its page/);
});

test('a runner with nobody linked says what its sessions run on, not that they cannot run', async () => {
  // Nobody links an account on a GitHub job, so every runner reported "NOBODY
  // HAS LINKED AN ACCOUNT — a session started here cannot do anything" beside
  // a session that was running on the repository's API key.
  const { McpServer } = await import('../src/mcp/server.js');
  /** @param {string} runnerAuth */
  const healthOf = async (runnerAuth) => {
    const server = new McpServer({
      coordinator: 'https://fleet.example',
      credential: 'fwk_a_b',
      write: () => {},
      watchMs: 0,
      fetch: async () => ({
        status: 200,
        json: async () => ({ ok: true, text: 'ok', health: { running: 1, maxSessions: 5, free: 4, claudeAccounts: 0, runnerAuth } }),
      }),
    });
    const reply = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_health', arguments: {} } });
    return String(reply.result.content[0].text);
  };
  for (const [kind, said] of /** @type {const} */ ([
    ['owner', /Claude login its owner keeps for runners/],
    ['key', /sessions run on the runner repository’s API key/],
    ['none', /no ANTHROPIC_API_KEY, so sessions will not start/],
  ])) {
    const text = await healthOf(kind);
    assert.match(text, said, `${kind}: ${text}`);
    assert.doesNotMatch(text, /NOBODY’S VAULT GIVES/, `${kind}: a runner was reported as unable to run anything`);
  }
});

test('an older host that cannot answer is not reported as broken', async () => {
  // claudeAccounts absent means CANNOT TELL. A fleet that flags every older
  // host as broken teaches people to ignore the flag.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => ({ ok: true, text: 'ok', health: { running: 0, maxSessions: 5, free: 5, loggedIn: false } }),
    }),
  });
  const reply = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_health', arguments: {} },
  });
  assert.equal(/NOT LOGGED IN|NOBODY’S VAULT GIVES/.test(String(reply.result.content[0].text)), false);
});

test('tag says it places work rather than filtering a list', async () => {
  // A tag on `list` is silently ignored — reads fan out across the fleet — so
  // an agent filtering by "macos" got everything back and believed it.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const list = toolsFor().find((t) => t.name === 'fleet_list');
  assert.match(String(list?.inputSchema.properties.tag.description), /does not filter what you are shown/);
});

// --- the reply shape the fleet actually sends --------------------------------
//
// Every test here answers `{ ok, text, sessions: [record] }`, which is what
// `/status <name>` returns (src/adapters/commands.js). The previous tests, and
// the conformance harness, answered `{ session: {...} }` — a key no layer of
// this fleet produces. Everything passed and nothing worked.

test('fleet_await sees a session end, in the shape the coordinator sends', async () => {
  const { McpServer } = await import('../src/mcp/server.js');
  let polls = 0;
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    sleep: async () => {},
    fetch: async () => ({
      status: 200,
      json: async () => {
        // Loud rather than endless: an await that cannot read the reply keeps
        // polling until its own deadline, which with a no-op sleep is a spin.
        if (polls > 20) throw new Error('fleet_await polled 20 times without noticing the session ended');
        return {
        ok: true,
        text: 'job3 — stopped',
        // Running twice, then stopped. An await that cannot read this polls to
        // its own timeout and reports "still running" about a finished job —
        // measured on a real fleet, on both transports.
        sessions: [{ name: 'job3', status: ++polls > 2 ? 'stopped' : 'running' }],
        };
      },
    }),
  });
  // A blind await does not fail, it SPINS — sleep is a no-op here and the
  // deadline is five minutes away, so the old code hung the test runner rather
  // than failing it. A hang is a bad signal: it looks like an infrastructure
  // problem and gets retried. This makes the blindness loud.
  const guard = setTimeout(() => {}, 0);
  clearTimeout(guard);
  const reply = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_await', arguments: { name: 'job3', seconds: 300 } },
  });
  const text = String(reply.result.content[0].text);
  assert.equal(/still running/.test(text), false, 'it waited out the clock on a finished session');
  assert.match(text, /job3/);
  assert.ok(polls <= 4, `it should stop polling once the session ended, not ${polls} times`);
});

test('the watcher notifies from the same shape', async () => {
  const { McpServer } = await import('../src/mcp/server.js');
  /** @type {any[]} */
  const written = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: (/** @type {string} */ line) => written.push(JSON.parse(line)),
    watchMs: 1,
    sleep: async () => {},
    // unref'd, or the watcher's timer keeps the test runner alive forever —
    // which is the same 'stdio server that will not exit' the watcher's own
    // shutdown logic exists to avoid.
    setTimer: (/** @type {() => void} */ fn) => setTimeout(fn, 1).unref?.(),
    fetch: async (/** @type {any} */ _url, /** @type {any} */ init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.verb === 'status') {
        return {
          status: 200,
          json: async () => ({
            ok: true,
            sessions: [{ name: 'probe', status: 'running', awaitingSince: 1, prompt: { question: 'needs an answer' } }],
          }),
        };
      }
      return { status: 200, json: async () => ({ ok: true, text: 'started probe' }) };
    },
  });
  await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_start', arguments: { name: 'probe', brief: 'x' } },
  });
  await new Promise((r) => setTimeout(r, 60));
  const notes = written.filter((m) => m.method === 'notifications/message');
  assert.ok(notes.length > 0, 'the watcher emitted nothing — it could not read the status reply');
  assert.match(String(notes[0].params.data.message), /needs an answer/);
});

test('over HTTP, an agent can stop what it started one request earlier', async () => {
  // A new McpServer per request meant the ownership set was always empty, so
  // `stop` refused the caller's OWN session — "it belongs to somebody who is
  // probably still using it", which was false twice over. The instructions
  // delivered over that same transport say to clean up.
  const { handleMcpRequest } = await import('../src/mcp/http.js');
  const credential = `fwk_${Math.random().toString(16).slice(2)}_stopscope`;
  /** @type {string[]} */
  const verbs = [];
  const fetchStub = async (/** @type {any} */ _url, /** @type {any} */ init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    verbs.push(body.verb);
    return { status: 200, json: async () => ({ ok: true, text: `${body.verb} ok` }) };
  };
  /** @param {string} name @param {any} args */
  const call = (name, args) =>
    handleMcpRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      credential,
      coordinator: 'https://fleet.example',
      fetch: /** @type {any} */ (fetchStub),
    });

  await call('fleet_start', { name: 'job1', brief: 'do a thing' });
  const stopped = await call('fleet_stop', { name: 'job1' });
  assert.equal(stopped.body.result.isError, undefined, String(stopped.body.result.content[0].text));
  assert.ok(verbs.includes('stop'), 'the stop never reached the fleet');

  // And the scoping still holds: somebody else's session is still refused.
  const other = await call('fleet_stop', { name: 'not-mine' });
  assert.equal(other.body.result.isError, true);
  assert.match(String(other.body.result.content[0].text), /not yours to stop/);
});

test('a stop survives the memory being lost, when the fleet records the session as the caller\'s', async () => {
  // The map above is one Worker isolate's memory. A deploy emptied it, and
  // `stop` refused two sessions the same agent had started an hour earlier on
  // a runner billed by the minute — "not started in this conversation", about
  // the sessions this conversation started. The coordinator had recorded who
  // started them all along, so that record is what the server now asks for.
  const { handleMcpRequest } = await import('../src/mcp/http.js');
  /** @type {string[]} */
  const stops = [];
  /** @param {{ me: any, creators: Record<string, string|null> }} fleet */
  const fleetWith = ({ me, creators }) => async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (String(url).endsWith('/api/me')) {
      return me === null ? { status: 404, json: async () => ({}) } : { status: 200, json: async () => ({ ok: true, ...me }) };
    }
    const body = JSON.parse(String(init?.body || '{}'));
    const name = String(body.params?.name || '');
    if (body.verb === 'stop') stops.push(name);
    return { status: 200, json: async () => ({ ok: true, text: `${body.verb} ok`, sessions: [{ name, status: 'running', createdBy: creators[name] ?? null }] }) };
  };
  /** @param {any} fleet @param {string} name */
  const stop = async (fleet, name) => {
    const r = await handleMcpRequest({
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_stop', arguments: { name } } },
      // A credential nothing was started under: the memory holds nothing,
      // exactly as after a deploy.
      credential: `fwk_${Math.random().toString(16).slice(2)}_fresh`,
      coordinator: 'https://fleet.example',
      fetch: fleet,
    });
    return { refused: r.body.result.isError === true, text: String(r.body.result.content[0].text) };
  };
  const creators = { 'cc-glad-walrus': 'fleet:pat@example.com', theirs: 'fleet:sam@example.com', nobodys: null };

  // Recorded as the caller's: allowed, and the stop reaches the fleet. The
  // address is cased differently on purpose; identities compare as emails do.
  const pat = fleetWith({ me: { email: 'Pat@Example.com', admin: true }, creators });
  const mine = await stop(pat, 'cc-glad-walrus');
  assert.equal(mine.refused, false, mine.text);
  assert.deepEqual(stops, ['cc-glad-walrus']);

  // Somebody else's, even to an admin: the coordinator would let an admin
  // stop it, and this server still does not stop the org's other work from
  // an agent.
  const theirs = await stop(pat, 'theirs');
  assert.equal(theirs.refused, true);
  assert.match(theirs.text, /not yours to stop/);
  // Unattributed is the fleet's, not the caller's.
  assert.equal((await stop(pat, 'nobodys')).refused, true);
  // A coordinator too old to say who is asking leaves the memory as the only
  // evidence, and here it holds nothing.
  assert.equal((await stop(fleetWith({ me: null, creators }), 'cc-glad-walrus')).refused, true);
  assert.deepEqual(stops, ['cc-glad-walrus'], 'a refused stop must not reach the fleet');
});

test('a batch over stdio is answered, not silently dropped', async () => {
  // handleLine handed the ARRAY to handleMessage, where `array.id` is
  // undefined — so it was treated as a notification, answered with nothing, and
  // the error swallowed. No reply, no stderr. HTTP handled the same batch
  // correctly, which made "the identical conversation in a different envelope"
  // false in the one place it is written down.
  const { McpServer } = await import('../src/mcp/server.js');
  /** @type {any[]} */
  const written = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: (/** @type {string} */ line) => written.push(JSON.parse(line)),
    watchMs: 0,
  });
  await server.handleLine(
    JSON.stringify([
      { jsonrpc: '2.0', id: 12, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 13, method: 'tools/list' },
    ]),
  );
  assert.equal(written.length, 1, 'a batch gets one array reply');
  assert.ok(Array.isArray(written[0]));
  // Two replies, not three: the notification is not answered.
  assert.deepEqual(written[0].map((/** @type {any} */ m) => m.id), [12, 13]);

  // An all-notifications batch is answered with nothing at all.
  written.length = 0;
  await server.handleLine(JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }]));
  assert.equal(written.length, 0);
});

test('the seconds ceiling advertised is the one the caller gets', async () => {
  // 900 was advertised on both transports while HTTP capped a wait at 25s. An
  // agent could ask for two minutes, plan around it, and be answered in
  // twenty-five seconds — legible afterwards from the prose, invisible before.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const capped = toolsFor({ maxWaitSeconds: 25 }).find((t) => t.name === 'fleet_await');
  assert.equal(capped?.inputSchema.properties.seconds.maximum, 25);
  assert.match(String(capped?.inputSchema.properties.seconds.description), /call again/);
  const uncapped = toolsFor().find((t) => t.name === 'fleet_await');
  assert.equal(uncapped?.inputSchema.properties.seconds.maximum, 900);
});

// --- the dead end, made legible while the fix is undecided -------------------

test('start says whether the session has anything to do', async () => {
  // Started with no profile, the loop these instructions teach — start, await,
  // read_log — produces an idle REPL, an empty log and no error anywhere. A
  // beta tester followed it exactly and lost the session to it; on a paid
  // runner that loop burns money until the budget deadline.
  //
  // v3 gave `start` a `profile`, so there is now a right answer to point at
  // rather than only a dead end to name. BOTH branches are asserted, because
  // "started" reads as "working" either way and only one of them is.
  const { McpServer } = await import('../src/mcp/server.js');
  /** @param {Record<string, unknown>} args */
  const start = async (args) => {
    const server = new McpServer({
      coordinator: 'https://fleet.example',
      credential: 'fwk_a_b',
      write: () => {},
      watchMs: 0,
      fetch: async () => ({ status: 200, json: async () => ({ ok: true, text: 'Started "beta1".', hostId: 'deb132' }) }),
    });
    const r = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_start', arguments: { name: 'beta1', ...args } },
    });
    return String(r.result.content[0].text);
  };

  const idle = await start({ brief: 'list the files' });
  assert.match(idle, /STARTED IDLE/);
  assert.match(idle, /start it again with a `task`/, 'names the dead end without naming the way out of it');
  // And where it landed, which was its own finding (#327).
  assert.match(idle, /On deb132/);

  // With a profile the session is working, and saying "it started idle" here
  // would be worse than saying nothing: an agent that believes it must find a
  // person stops watching work that is actually running.
  const working = await start({ profile: 'reviewer' });
  assert.equal(/STARTED IDLE/.test(working), false);
  assert.match(working, /"reviewer" profile/);
  assert.match(working, /read_log BEFORE you stop it/i);
  assert.match(working, /On deb132/);

  const tasked = await start({ task: 'Run the tests and say which failed.' });
  assert.equal(/STARTED IDLE/.test(tasked), false);
  assert.match(tasked, /working on the task you gave it/);
});

// --- the evidence a caller was told to gather by hand ------------------------

test('status publishes what the watcher observed, not a verdict', async () => {
  // "await detects ended-or-errored only, a finished session looks exactly like
  // an idle one, and I peeked in a loop like everyone will. The same watcher
  // could publish its OBSERVATION. Judgement stays mine; today even the
  // evidence is manual." — beta report, ranked as hitting every session.
  //
  // idleSince and atRest have travelled on every reply since idle tracking
  // shipped. Nothing rendered them.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => ({
        ok: true,
        text: 'job — running',
        sessions: [{ name: 'job', status: 'running', idleSince: Date.now() - 9 * 60_000, atRest: true }],
      }),
    }),
  });
  const r = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_status', arguments: { name: 'job' } },
  });
  const text = String(r.result.content[0].text);
  assert.match(text, /unchanged for 9 minutes/);
  assert.match(text, /ready prompt/);
  // NOT A VERDICT. Deciding a session is finished is the caller's, which is
  // docs/mcp.md's whole argument — so it names both readings.
  assert.match(text, /can also mean it is wedged/);
});

test('a session with no idle evidence says nothing rather than guessing', async () => {
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => ({ ok: true, text: 'job — running', sessions: [{ name: 'job', status: 'running' }] }),
    }),
  });
  const r = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_status', arguments: { name: 'job' } },
  });
  assert.equal(String(r.result.content[0].text).trim(), 'job — running');
});

// --- what a withheld verb tells the person who could allow it ---------------

test('a withheld verb names the lift, because the reader may be the operator', async () => {
  // This said "ask the person running it to allow that verb explicitly" — and
  // a beta tester WAS the person running it, with no way to learn a lift
  // existed or what it was called. A refusal that hides its remedy from the
  // one person who can apply it is worse than a flat no.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({ coordinator: 'https://fleet.example', credential: 'fwk_a_b', write: () => {}, watchMs: 0 });
  const r = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_purge', arguments: { name: 'x' } },
  });
  const text = String(r.result.content[0].text);
  assert.match(text, /FLEETWRIGHT_MCP_ALLOW=purge/);
  assert.match(text, /not a lock/);
});

test('forget is exposed and scoped, purge is not exposed at all', async () => {
  // The bin made `forget` recoverable, so withholding it only stopped people
  // clearing up after themselves — twelve stale sessions in one beta fleet.
  // `purge` is still permanent and still withheld.
  const { McpServer } = await import('../src/mcp/server.js');
  const started = new Set();
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    started,
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, text: 'ok', sessions: [{ name: 'mine' }] }) }),
  });
  /** @param {string} tool @param {any} args */
  const call = async (tool, args) => {
    const r = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } });
    return String(r.result.content[0].text);
  };

  // Somebody else's session is refused, exactly as `stop` refuses it.
  assert.match(await call('fleet_forget', { name: 'not-mine' }), /not yours to forget/);

  // One this conversation started is not.
  await call('fleet_start', { name: 'mine', brief: 'x' });
  assert.equal(/not yours/.test(await call('fleet_forget', { name: 'mine' })), false);
});

// --- the server enforcing its own schema ------------------------------------

test('a wrong parameter name is named, not forwarded', async () => {
  // The schema declared `required` and `additionalProperties: false` and the
  // server checked neither. A caller who wrote `session:` had it forwarded
  // silently and the missing `name` became the literal string "undefined"
  // inside a refusal — `No host reports a session named "undefined"` — which
  // sent a beta tester looking at the fleet and cost them their only trip to
  // the documentation.
  const { McpServer } = await import('../src/mcp/server.js');
  const reached = [];
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async (/** @type {any} */ _u, /** @type {any} */ init) => {
      reached.push(JSON.parse(String(init?.body || '{}')));
      return { status: 200, json: async () => ({ ok: true, text: 'ok' }) };
    },
  });
  /** @param {any} args */
  const call = async (args) => {
    const r = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_peek', arguments: args },
    });
    return String(r.result.content[0].text);
  };

  const wrong = await call({ session: 'x' });
  assert.match(wrong, /takes no parameter/);
  assert.match(wrong, /did you mean `name`/);
  assert.equal(/undefined/.test(wrong), false, 'the old "undefined" refusal is back');
  assert.deepEqual(reached, [], 'a malformed call was still sent to the fleet');

  const missing = await call({});
  assert.match(missing, /needs `name`/);
  assert.deepEqual(reached, [], 'a call with no required parameter was still sent');

  // And a correct call still goes through.
  await call({ name: 'job' });
  assert.equal(reached.length, 1);
});

test('a body that will not parse is not reported as an outage', async () => {
  // `Unexpected token 'e', "error code: 1101" is not valid JSON` was reported
  // as "the fleet may be down; retrying is reasonable". The fleet was fine,
  // retrying could not work, and the advice burned one of the tester's calls.
  const { McpServer } = await import('../src/mcp/server.js');
  const server = new McpServer({
    coordinator: 'https://fleet.example',
    credential: 'fwk_a_b',
    write: () => {},
    watchMs: 0,
    fetch: async () => ({
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token \'e\', "error code: 1101" is not valid JSON');
      },
    }),
  });
  const r = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fleet_list', arguments: {} },
  });
  const text = String(r.result.content[0].text);
  assert.match(text, /not JSON/);
  assert.match(text, /1101/);
  assert.equal(/retrying is reasonable/.test(text), false, 'still advising a retry that cannot work');
});

// --- the Worker must not fetch its own hostname ------------------------------

test('a localFetch is used instead of going out to the network', async () => {
  // The MCP server speaks to the fleet over HTTP so the same code runs as a
  // stdio binary on a laptop. Served in-process that means the coordinator
  // calls itself — and on Cloudflare "itself" is its own public hostname, so
  // every tool call became a subrequest re-entering the Worker from outside.
  //
  // That is the one path the Node coordinator does not have, and where a beta
  // tester's `error code: 1101` appeared. Whether or not it is the cause, a
  // Worker fetching its own hostname to reach code it is already running is
  // worth removing: a subrequest, double the latency, and the reason there was
  // an SSRF surface here at all.
  const { mcpRoutes } = await import('../src/mcp/routes.js');
  /** @type {string[]} */
  const wentLocal = [];
  /** @type {string[]} */
  const wentOut = [];

  const deps = /** @type {any} */ ({
    authorizations: { knows: () => true },
    verifyCredential: async () => ({ email: 'e@x.com' }),
    verifyIdentity: async () => ({ ok: false, status: 401, text: 'no' }),
    issueCredential: async () => ({ token: 'fwk_x' }),
    save: () => {},
    signIn: {},
    selfOrigin: 'https://fleet.example',
    localFetch: async (/** @type {any} */ u) => {
      wentLocal.push(String(u));
      return { status: 200, json: async () => ({ ok: true, text: 'listed' }) };
    },
  });

  const globalFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {any} */ u) => {
      wentOut.push(String(u));
      return { status: 200, json: async () => ({ ok: true, text: 'from the network' }) };
    }
  );
  try {
    const r = await mcpRoutes(
      {
        method: 'POST',
        path: '/mcp',
        origin: 'https://fleet.example',
        query: new URLSearchParams(),
        body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_list', arguments: {} } },
        authorization: 'Bearer fwk_a_b',
      },
      deps,
    );
    assert.equal(r.status, 200);
    assert.match(String(r.json.result.content[0].text), /listed/);
  } finally {
    globalThis.fetch = globalFetch;
  }

  assert.equal(wentLocal.length, 1, 'the in-process route was not used');
  assert.deepEqual(wentOut, [], 'the Worker went out to the network to reach itself');
});

// --- SSRF: the Host header must not choose where we send things -------------

test('a spoofed Host cannot steer the coordinator\'s outbound request', async (t) => {
  const { c, base } = await coordinator(t);
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'a test');

  // Somewhere the coordinator must never be persuaded to send an intent. It
  // records any hit, and the assertion is that it stays empty.
  const { createServer } = await import('node:http');
  /** @type {string[]} */
  const hits = [];
  const trap = createServer((req, res) => {
    hits.push(String(req.url));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true,"text":"you reached the wrong machine"}');
  });
  await new Promise((r) => trap.listen(0, '127.0.0.1', () => r(null)));
  const trapPort = /** @type {any} */ (trap.address()).port;
  t.after(() => trap.close());

  // node:http rather than fetch, because undici refuses to let a caller set
  // Host — and an attacker is not using undici.
  const { request } = await import('node:http');
  const reply = await new Promise((resolve) => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_list', arguments: {} },
    });
    const req = request(
      {
        hostname: '127.0.0.1',
        port: Number(new URL(base).port),
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          authorization: `Bearer ${token}`,
          // THE ATTACK. If the outbound intent is built from this, the
          // coordinator makes a request to a machine the caller named — with
          // the coordinator's network position, from inside wherever it runs.
          host: `127.0.0.1:${trapPort}`,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve(text));
      },
    );
    req.end(body);
  });

  assert.deepEqual(hits, [], 'the Host header chose where the coordinator sent its intent');
  // And it answered — from the real fleet, which has no hosts connected.
  const parsed = JSON.parse(String(reply));
  assert.equal(/you reached the wrong machine/.test(JSON.stringify(parsed)), false);
});

test('the discovery documents DO follow the Host header, and should', async (t) => {
  const { base } = await coordinator(t);
  // The other half of the rule, and the reason this is two values rather than
  // one hardened one: a client must be pointed back at the address it actually
  // used, or the flow it is about to start goes somewhere it cannot reach. A
  // spoofed Host here only ever poisons the spoofer's own response.
  const { request } = await import('node:http');
  const doc = await new Promise((resolve) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: Number(new URL(base).port),
        path: '/.well-known/oauth-protected-resource',
        method: 'GET',
        headers: { host: 'fleet.example.test' },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve(text));
      },
    );
    req.end();
  });
  assert.equal(JSON.parse(String(doc)).resource, 'http://fleet.example.test/mcp');
});

// --- the crash that only the Worker had -------------------------------------

test('the global fetch is called with a receiver Cloudflare will accept', async () => {
  // `this.fetch = fetch` and then `this.fetch(...)` calls the global with an
  // McpServer as its receiver. Node's fetch does not care. Cloudflare's throws:
  //
  //     Illegal invocation: function called with incorrect `this` reference.
  //
  // So every tool call on the deployed Worker failed, identically, below the
  // layer that writes this server's careful refusals — an agent sent to use the
  // fleet concluded the whole fleet was down. Stdio worked. 1010 tests passed.
  //
  // This stands in for the Workers runtime by refusing the same receiver.
  const { McpServer } = await import('../src/mcp/server.js');
  const original = globalThis.fetch;
  /** @type {string} */
  let receiver = 'never called';
  globalThis.fetch = /** @type {any} */ (
    function (/** @type {any} */ _url, /** @type {any} */ _init) {
      // A real global sees `this` as undefined (module code is strict) or the
      // global object. Anything else is the bug.
      // @ts-expect-error - `this` is exactly what is under test
      const self = this;
      if (self !== undefined && self !== globalThis) {
        receiver = 'wrong';
        throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
      }
      receiver = 'ok';
      return Promise.resolve({ status: 200, json: async () => ({ ok: true, text: 'sunlit-harbor on deb132' }) });
    }
  );
  try {
    const server = new McpServer({
      coordinator: 'https://fleet.example',
      credential: 'fwk_a_b',
      write: () => {},
      watchMs: 0,
    });
    const reply = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_list', arguments: {} },
    });
    assert.equal(receiver, 'ok', 'the global fetch was called with the wrong `this`');
    assert.equal(reply.result.isError, undefined);
    assert.match(reply.result.content[0].text, /sunlit-harbor/);
  } finally {
    globalThis.fetch = original;
  }
});

test('a bug in this server does not get reported as a fleet outage', async () => {
  // "Could not reach the fleet" was said for every failure, including a crash
  // inside this file. It is a claim about the network, and it sent a caller
  // looking at hosts, connectivity and their own credential — none of which
  // were involved. A caller can act on "retry" and on "tell the operator"; they
  // cannot act on a sentence naming the wrong layer.
  const { McpServer } = await import('../src/mcp/server.js');
  /** @param {Error} thrown */
  const textFor = async (thrown) => {
    const server = new McpServer({
      coordinator: 'https://fleet.example',
      credential: 'fwk_a_b',
      write: () => {},
      watchMs: 0,
      fetch: async () => {
        throw thrown;
      },
    });
    const reply = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'fleet_list', arguments: {} },
    });
    return String(reply.result.content[0].text);
  };

  const internal = await textFor(new TypeError('Illegal invocation: function called with incorrect `this` reference.'));
  assert.match(internal, /bug in the server/);
  assert.match(internal, /nothing you change/i);
  assert.equal(/Could not reach the fleet/.test(internal), false);

  const outage = await textFor(new Error('connect ECONNREFUSED 10.0.0.4:8791'));
  assert.match(outage, /Could not reach the fleet/);
  assert.match(outage, /retrying is reasonable/);
});

test('the two log tools ask different questions', async () => {
  // They both said "read a session's output, it survives the session ending",
  // and an agent testing this server reported them as near-duplicates it could
  // not choose between. It was right — nothing distinguished them.
  const { toolsFor } = await import('../src/mcp/tools.js');
  const tools = toolsFor();
  const journal = tools.find((t) => t.name === 'fleet_logs');
  const session = tools.find((t) => t.name === 'fleet_read_log');
  assert.ok(journal && session);

  // The service half and the session half, and neither offers the other's.
  assert.deepEqual(Object.keys(journal.inputSchema.properties).sort(), ['host', 'lines', 'machine', 'service', 'tag']);
  assert.deepEqual(Object.keys(session.inputSchema.properties).sort(), ['host', 'lines', 'name', 'tag']);
  // `name` is what fleet_read_log exists for. Narrowing the base tool before
  // the alias copied its properties took it away once.
  assert.deepEqual(session.inputSchema.required, ['name']);
});

// --- and the Worker serves the same list ------------------------------------

test('the Worker forwards every MCP path to the object, with no credential', async () => {
  // A path served in the object and not forwarded here is a 401 with no
  // explanation — the same drift that left `/api/devices` 404ing on one
  // coordinator for months.
  const paths = [
    '/mcp',
    '/oauth/register',
    '/oauth/authorize',
    '/oauth/token',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
  ];
  // The list this test walks IS the list the coordinators dispatch on, rather
  // than a copy of it that could fall behind.
  for (const p of paths) assert.equal(isMcpPath(p), true, p);

  /** @type {string[]} */
  const reached = [];
  const fleet = {
    idFromName: () => 'id',
    get: () => ({
      fetch: async (/** @type {Request} */ r) => {
        reached.push(new URL(r.url).pathname);
        return new Response('{}');
      },
    }),
  };
  // No sign-in configured either: these are forwarded before the Worker
  // checks it has a way in, because the object answers them itself.
  const env = /** @type {any} */ ({ FLEET: fleet });
  for (const p of paths) await worker.fetch(new Request(`https://fleet.example${p}`), env);
  assert.deepEqual(reached, paths);
});

test('a revoked credential on /mcp is told where to sign in again', async () => {
  // Above the credential check in the object, not merely above the routes. The
  // generic 401 carries no WWW-Authenticate, so a client that used to work
  // would have no way to discover it should sign in again.
  const src = await (await import('node:fs/promises')).readFile(
    new URL('../worker/src/fleet-do.js', import.meta.url),
    'utf8',
  );
  const mcp = src.indexOf('if (isMcpPath(url.pathname))');
  const credential = src.indexOf('const presented = credentialFrom(');
  assert.ok(mcp > 0 && credential > 0);
  assert.ok(mcp < credential, 'the MCP dispatch must come before the device-credential check');
});

// --- the 2026-07-28 revision over Streamable HTTP ---------------------------

/** A modern request's `_meta`, declaring MCP tasks. */
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } },
};

test('a modern request over HTTP is held to its headers, and answered with the statuses the revision gives', async (t) => {
  // SEP-2243: MCP-Protocol-Version, Mcp-Method and Mcp-Name say what the
  // body says, so something in front of the server can route by them, and a
  // request whose headers disagree is refused 400 with -32020 rather than
  // answered from the body. An unknown method is 404, an unsupported version
  // 400 with the versions that are, a batch 400, and a browser page on
  // another site 403. Through the coordinator's own HTTP server, over a
  // socket, as a client reaches it.
  const { c, base } = await coordinator(t);
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'a test');
  /** @param {any} body @param {Record<string, string>} [headers] */
  const post = async (body, headers = {}) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_META } };
  const right = { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' };

  const ok = await post(list, right);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.result.resultType, 'complete');
  assert.deepEqual([ok.json.result.ttlMs, ok.json.result.cacheScope], [0, 'private']);
  assert.deepEqual(ok.json.result.tools.find((/** @type {any} */ x) => x.name === 'fleet_stop').annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false });

  const noVersion = await post(list, { 'Mcp-Method': 'tools/list' });
  assert.deepEqual([noVersion.status, noVersion.json.error.code], [400, -32020]);
  const wrongMethod = await post(list, { ...right, 'Mcp-Method': 'tools/call' });
  assert.deepEqual([wrongMethod.status, wrongMethod.json.error.code], [400, -32020]);
  const wrongName = await post({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId: 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa', _meta: MODERN_META } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tasks/get', 'Mcp-Name': 'mcpt_bbbbbbbbbbbbbbbbbbbbbbbbbb' });
  assert.deepEqual([wrongName.status, wrongName.json.error.code], [400, -32020]);
  // Named right, it is answered in-band: an unknown MCP task is -32602 on 200.
  const unknown = await post({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: { taskId: 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa', _meta: MODERN_META } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tasks/get', 'Mcp-Name': 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.deepEqual([unknown.status, unknown.json.error.code], [200, -32602]);

  const nonesuch = await post({ jsonrpc: '2.0', id: 4, method: 'resources/list', params: { _meta: MODERN_META } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'resources/list' });
  assert.deepEqual([nonesuch.status, nonesuch.json.error.code], [404, -32601]);
  const future = { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' };
  const unsupported = await post({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: { _meta: future } }, { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' });
  assert.deepEqual([unsupported.status, unsupported.json.error.code, unsupported.json.error.data.supported], [400, -32022, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']]);
  // An MCP task method from a client that did not declare the extension:
  // -32021, which the revision says is 400 on HTTP, as the other
  // refusals of a request that could not be served as sent are.
  const undeclared = { ...MODERN_META, 'io.modelcontextprotocol/clientCapabilities': {} };
  const missing = await post({ jsonrpc: '2.0', id: 6, method: 'tasks/get', params: { taskId: 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa', _meta: undeclared } }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tasks/get', 'Mcp-Name': 'mcpt_aaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.deepEqual([missing.status, missing.json.error.code, missing.json.error.data?.requiredCapabilities], [400, -32021, { extensions: { 'io.modelcontextprotocol/tasks': {} } }]);
  const batch = await post([list], right);
  assert.deepEqual([batch.status, batch.json.error.code], [400, -32600]);
  // A legacy batch from a client that agreed 2025-06-18 or later is refused
  // too: batches were removed in that revision. One with no header is not.
  const lateBatch = await post([{ jsonrpc: '2.0', id: 6, method: 'ping' }], { 'MCP-Protocol-Version': '2025-11-25' });
  assert.equal(lateBatch.status, 400);

  // A page on another site, through the person's browser: 403, before
  // anything is believed. This server's own address is allowed, and no
  // Origin at all, which is every client that is not a browser.
  const elsewhere = await post(list, { ...right, Origin: 'https://evil.example' });
  assert.equal(elsewhere.status, 403);
  assert.equal((await post(list, { ...right, Origin: base })).status, 200);
});

/**
 * A coordinator, a credential, and a POST to its `/mcp` with the headers a
 * modern request carries.
 *
 * @param {import('node:test').TestContext} t
 */
async function modernPost(t) {
  const { c, base } = await coordinator(t);
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'a test');
  /** @param {any} body @param {Record<string, string>} [headers] */
  return async (body, headers = {}) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

test('Anthropic’s own clients may say where they come from, and a look-alike may not', async (t) => {
  const post = await modernPost(t);
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_META } };
  const right = { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' };
  // A claude.ai connector may send its Origin, and was refused 403 for
  // saying where it came from. Named exactly, so a look-alike is still a
  // page elsewhere.
  for (const from of ['https://claude.ai', 'https://claude.com', 'https://www.claude.com']) {
    assert.equal((await post(list, { ...right, Origin: from })).status, 200, from);
  }
  for (const from of ['https://claude.ai.evil.example', 'http://claude.ai', 'https://evil-claude.ai']) {
    assert.equal((await post(list, { ...right, Origin: from })).status, 403, from);
  }

});

test('an Mcp-Name is read the one way the revision writes one, so what reads the header and what reads the body agree', async (t) => {
  const post = await modernPost(t);
  // SEP-2243 gives a header value two forms: as it is, when every character
  // is one a header carries, or `=?base64?…?=`, lower case, with the UTF-8
  // in base64. A name it encodes right is the name it encodes. And nothing
  // else: this also read a percent-escape, and the markers in any case, so
  // a gateway that refuses `fleet_stop` by its header let `fleet_sto%70`
  // through to a server that read it as `fleet_stop` (SEP-2243, "Server
  // Validation", which exists to stop exactly that split).
  const named = (/** @type {string} */ name, /** @type {string} */ header) => post(
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: {}, _meta: MODERN_META } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': header },
  );
  const tool = 'fleet_list_ü';
  const encoded = await named(tool, `=?base64?${Buffer.from(tool).toString('base64')}?=`);
  assert.equal(encoded.status, 200, JSON.stringify(encoded.json).slice(0, 200));
  assert.notEqual(encoded.json.error?.code, -32020);
  for (const [name, header] of /** @type {Array<[string, string]>} */ ([
    // Another name, encoded right.
    [tool, `=?base64?${Buffer.from('fleet_stop').toString('base64')}?=`],
    // Percent-escapes, which the revision does not define.
    ['fleet_stop', 'fleet_sto%70'],
    [tool, encodeURIComponent(tool)],
    // The markers in another case, which the revision does not define.
    ['fleet_stop', `=?BASE64?${Buffer.from('fleet_stop').toString('base64')}?=`],
    // A character a header does not carry as it is, sent as it is.
    [tool, tool],
    // A wrapper that is not base64 of UTF-8.
    ['fleet_stop', '=?base64?/w==?='],
  ])) {
    const r = await named(name, header);
    assert.deepEqual([r.status, r.json?.error?.code], [400, -32020], `${JSON.stringify(header)} for ${name}`);
  }
});

test('a modern client over HTTP is given an MCP task, and polls it past the 25 seconds one request is allowed', async (t) => {
  // The cap is MAX_REMOTE_WAIT_MS: over HTTP a fleet_await answers "still
  // running, call again" before the platform cuts the request. With MCP
  // tasks each poll is a short request of its own, and the wait is as long
  // as the work.
  const { c, base } = await coordinator(t);
  const { token } = await c.core.issueClient({ email: 'owner@example.com', name: 'The Owner' }, 'a test');
  // One box, in the registry, holding the owner's session that is working.
  c.core.registry.connect('box', { send: () => {} });
  c.core.registry.recordHealth('box', { hostId: 'box', protocol: 36, labels: [], maxSessions: 5, running: 1, free: 4, resumable: [], sessions: [{ name: 'probe', status: 'running', createdBy: 'fleet:owner@example.com' }], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true } });
  const made = c.core.mcpTaskCreate({ email: 'owner@example.com', admin: false }, { kind: 'run', session: 'probe', hostId: 'box' });
  assert.equal(made.ok, true, made.text);
  const taskId = made.task.taskId;
  const get = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tasks/get', 'Mcp-Name': taskId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { taskId, _meta: MODERN_META } }),
  });
  assert.equal(get.status, 200);
  const r = /** @type {any} */ (await get.json());
  assert.deepEqual([r.result.resultType, r.result.taskId, r.result.status], ['complete', taskId, 'working']);
  // The box says the session came back to its prompt, and the next poll says so.
  c.core.onHostMessage('box', { v: 36, kind: 'event', event: 'session.ready', name: 'probe' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const after = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tasks/get', 'Mcp-Name': taskId },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId, _meta: MODERN_META } }),
  });
  const done = /** @type {any} */ (await after.json());
  assert.equal(done.result.status, 'completed');
  assert.match(done.result.result.content[0].text, /^probe is back at its prompt after working\./);
});
