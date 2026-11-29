// Ending a runner before its minutes run out (`endrunner`, protocol 23).
//
//   node --test test/end-runner.test.js
//
// A runner is a GitHub Actions job asleep for the minutes it was asked for, and
// the fleet ends one early by cancelling that run with its owner's own GitHub
// connection. The coordinator's half is what these drive: whose runner it is,
// which run it is (from the enrolment, never the caller), and which box asks
// GitHub. Then the call itself, and the MCP server making it from a person's
// own computer. Driven through the real coordinator core, with the boxes and
// GitHub stood in.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { cancelRunner } from '../src/core/runners.js';
import { generateKeyPair } from '../src/fleet/crypto.js';

const ELI = { email: 'eli@example.com', admin: false };
const RUNNER = 'gha-me-runners-4242-1';
const json = (/** @type {number} */ status, /** @type {any} */ body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A coordinator with permanent boxes speaking the protocols named, and Eli's
 * runner enrolled the way the Actions route enrols one, and connected. What
 * each box answers is `answers`, and what was sent to which is `sent`.
 *
 * @param {{ boxes?: Array<[string, number]>, answers?: Record<string, any> }} [o]
 */
async function fleetWithRunner({ boxes = [['deb14', 23]], answers = {} } = {}) {
  const core = new CoordinatorCore({ runnerRepo: 'me/runners' });
  for (const [id, protocol] of boxes) {
    core.registry.connect(id, () => {});
    core.registry.recordHealth(id, { hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, labels: [], protocol });
  }
  const enrolled = await core.hostIds.enrol({
    hostId: RUNNER, publicJwk: (await generateKeyPair()).publicJwk, enrolledBy: 'actions:me/runners',
    owner: ELI.email, ephemeral: true, admittedBy: 'ticket', actorId: '515151', runId: '4242',
  });
  assert.equal(enrolled.ok, true);
  core.registry.connect(RUNNER, () => {}, { ephemeral: true });
  core.registry.recordHealth(RUNNER, { hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, labels: [], protocol: 23 });
  /** @type {Array<{ host: string, params: any }>} */
  const sent = [];
  core.send = async (host, spec) => {
    sent.push({ host: host.hostId, params: spec.params });
    return answers[host.hostId] ?? { ok: true, text: `${host.hostId} asked GitHub to cancel it` };
  };
  return { core, sent };
}

test('a runner is ended by a box with its owner’s connection, on the run its enrolment names', async () => {
  const { core, sent } = await fleetWithRunner();
  const r = await core.dispatch({
    verb: 'endrunner',
    // A RUN AND A REPOSITORY OF THE CALLER'S, which buy nothing: they are
    // the coordinator's, from what GitHub's job token said at enrolment.
    params: { runner: RUNNER, repo: 'someone/else', run: '1' },
    requester: ELI,
    actor: ELI.email,
  });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(sent, [{ host: 'deb14', params: { runner: RUNNER, repo: 'me/runners', run: '4242' } }], 'never the runner itself');
  // Who asked and which runner, for an audit.
  assert.ok(core.events.some((e) => e.event === 'intent' && e.verb === 'endrunner' && e.actor === ELI.email && /asked for endrunner gha-me-runners-4242-1$/.test(String(e.text))));
  assert.ok(!JSON.stringify(core.events).includes('someone/else'), 'what the caller tried to name as the run is not written down as if it were');
});

test('somebody else’s runner, a name that is no runner, and one that has gone are refused in the same words', async () => {
  const { core, sent } = await fleetWithRunner();
  // A permanent box with a runner's shape of name, and a runner of Eli's that
  // has since gone (a retired runner is revoked).
  await core.hostIds.enrol({ hostId: 'gha-me-box-1-1', publicJwk: (await generateKeyPair()).publicJwk, enrolledBy: 'eli@example.com' });
  await core.hostIds.enrol({
    hostId: 'gha-me-runners-77-1', publicJwk: (await generateKeyPair()).publicJwk, enrolledBy: 'actions:me/runners',
    owner: ELI.email, ephemeral: true, runId: '77',
  });
  core.hostIds.revoke('gha-me-runners-77-1');

  /** @type {Array<[string, any, string]>} */
  const cases = [
    ['somebody else’s', { email: 'mallory@example.com', admin: false }, RUNNER],
    // AN ADMIN IS NOT THE OWNER, and gets nothing an outsider does not.
    ['an admin’s ask of somebody else’s', { email: 'root@example.com', admin: true }, RUNNER],
    ['never enrolled', ELI, 'gha-me-runners-5-1'],
    ['not a runner', ELI, 'gha-me-box-1-1'],
    ['gone', ELI, 'gha-me-runners-77-1'],
  ];
  const words = new Set();
  for (const [why, requester, runner] of cases) {
    const r = await core.dispatch({ verb: 'endrunner', params: { runner }, requester, actor: requester.email });
    assert.equal(r.error?.code, 'unknown_host', why);
    words.add(String(r.text).replace(runner, '<runner>'));
    // And prepareRunnerCancel, which a device asks, says the same.
    const plan = await core.prepareRunnerCancel(requester, { runner });
    assert.deepEqual([plan.error?.code, plan.text], ['unknown_host', r.text], why);
  }
  assert.equal(words.size, 1, [...words].join(' | '));
  assert.deepEqual(sent, [], 'nothing was sent for any of them');
});

test('a box older than 23 is refused by name and sent nothing, alone or among others', async () => {
  for (const boxes of /** @type {Array<Array<[string, number]>>} */ ([[['deb14', 22]], [['deb14', 22], ['deb15', 21]]])) {
    const { core, sent } = await fleetWithRunner({ boxes });
    const r = await core.dispatch({ verb: 'endrunner', params: { runner: RUNNER }, requester: ELI, actor: ELI.email });
    assert.equal(r.error?.code, 'host_outdated', r.text);
    assert.match(r.text, boxes.length === 1 ? /deb14 is too old to end a runner\. It speaks protocol 22, and this needs 23\./ : /deb14 \(needs updating\), deb15 \(needs updating\)\. It needs protocol 23\./);
    assert.doesNotMatch(r.text, /Connect GitHub/, 'no box was asked about GitHub, so it is not said to be missing');
    assert.deepEqual(sent, []);
  }
});

test('a box without the owner’s GitHub connection is passed over, and the next one is asked', async () => {
  const { core, sent } = await fleetWithRunner({
    boxes: [['deb13', 22], ['deb14', 23], ['deb15', 23]],
    answers: { deb14: { ok: false, needsConnection: 'github', text: 'Your vault gives this box no GitHub sign-in.' } },
  });
  const r = await core.dispatch({ verb: 'endrunner', params: { runner: RUNNER }, requester: ELI, actor: ELI.email });
  assert.equal(r.ok, true, r.text);
  assert.equal(r.hostId, 'deb15');
  assert.deepEqual(sent.map((s) => s.host), ['deb14', 'deb15'], 'the older box was never sent it');
});

test('a device is told which run to cancel, only for its owner’s runner, and nothing in it is a credential', async () => {
  const { core, sent } = await fleetWithRunner();
  const plan = await core.prepareRunnerCancel(ELI, { runner: RUNNER, repo: 'someone/else', run: '1' });
  assert.equal(plan.ok, true, plan.text);
  assert.deepEqual(Object.keys(plan).sort(), ['ok', 'repo', 'run', 'runner', 'text']);
  assert.deepEqual([plan.runner, plan.repo, plan.run], [RUNNER, 'me/runners', '4242']);
  assert.deepEqual(sent, [], 'no box is asked');

  assert.equal((await core.prepareRunnerCancel(null, { runner: RUNNER })).error?.code, 'not_signed_in');
  assert.equal((await core.prepareRunnerCancel(ELI, { runner: 'deb14' })).error?.code, 'bad_params');

  // HERS, AND NOT ENDABLE FROM HERE: a runner that joined before the run was
  // kept. Said as that, to her alone, and not as a runner that does not exist.
  await core.hostIds.enrol({ hostId: 'gha-me-runners-8-1', publicJwk: (await generateKeyPair()).publicJwk, enrolledBy: 'actions:me/runners', owner: ELI.email, ephemeral: true });
  const old = await core.prepareRunnerCancel(ELI, { runner: 'gha-me-runners-8-1' });
  assert.equal(old.error?.code, 'no_run');
  assert.match(old.text, /cannot be ended from here\. Cancel its run on github\.com in me\/runners/);
});

// --- the call to GitHub -------------------------------------------------------

/** @param {number} status */
function github(status) {
  /** @type {Array<{ url: string, init: any }>} */
  const calls = [];
  const fetchImpl = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    calls.push({ url: String(url), init });
    return new Response(status === 202 ? '{}' : JSON.stringify({ message: 'nope' }), { status });
  });
  return { calls, fetchImpl };
}

test('GitHub taking the cancel, and a run that had already ended, are each said as what they are', async () => {
  const took = github(202);
  const r = await cancelRunner({ repo: 'me/runners', run: '4242', token: 'ghu_secret', fetchImpl: took.fetchImpl });
  assert.deepEqual([r.ok, /** @type {any} */ (r).state], [true, 'cancelling']);
  assert.equal(took.calls.length, 1);
  assert.equal(took.calls[0].url, 'https://api.github.com/repos/me/runners/actions/runs/4242/cancel');
  assert.equal(took.calls[0].init.method, 'POST');
  assert.equal(took.calls[0].init.headers.authorization, 'Bearer ghu_secret');
  assert.doesNotMatch(r.message, /ghu_secret/);

  // 409: no longer running. Nothing was cancelled, and it does not say so.
  const ended = await cancelRunner({ repo: 'me/runners', run: '4242', token: 'ghu_secret', fetchImpl: github(409).fetchImpl });
  assert.deepEqual([ended.ok, /** @type {any} */ (ended).state], [true, 'ended']);
  assert.match(ended.message, /had already ended/);
  assert.doesNotMatch(ended.message, /cancelled/);
});

test('a refusal says what to do and never the token, and a run that is not digits never reaches a URL', async () => {
  const refused = await cancelRunner({ repo: 'me/runners', run: '4242', token: 'ghu_secret', fetchImpl: github(403).fetchImpl });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /\(403\)\. The connection is missing Actions write on that repository/);
  assert.doesNotMatch(refused.message, /ghu_secret/);

  for (const [repo, run] of [['me/runners', '42/../../dispatches'], ['me/runners', '12a'], ['../x', '4242']]) {
    const asked = github(202);
    const r = await cancelRunner({ repo, run, token: 'ghu_secret', fetchImpl: asked.fetchImpl });
    assert.equal(r.ok, false, `${repo} ${run}`);
    assert.equal(asked.calls.length, 0, `${repo} ${run} was sent`);
  }
});

// --- the MCP server on a person's own computer --------------------------------

test('the MCP server ends a runner from this computer with a token here, and sends the verb when it cannot', async () => {
  const { McpServer } = await import('../src/mcp/server.js');
  /** @type {Array<{ url: string, body: any, auth: string }>} */
  let sent = [];
  let cancelRoute = true;
  const fakeFetch = async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const u = new URL(String(url));
    sent.push({ url: u.href, body: init.body ? JSON.parse(String(init.body)) : null, auth: String(init.headers?.authorization || '') });
    if (u.pathname === '/api/runners/cancel') {
      return cancelRoute ? json(200, { ok: true, runner: RUNNER, repo: 'me/runners', run: '4242', text: 'cancel it' }) : json(404, {});
    }
    if (u.pathname === '/api/intent') return json(200, { ok: true, text: 'deb14 asked GitHub to cancel it' });
    if (u.href === 'https://api.github.com/repos/me/runners/actions/runs/4242/cancel') return new Response(null, { status: 202 });
    return json(404, {});
  };
  /** @param {any} githubToken */
  const call = async (githubToken) => {
    /** @type {any[]} */
    const written = [];
    const server = new McpServer({
      coordinator: 'https://fleet.example', credential: 'fwk_test', fetch: /** @type {any} */ (fakeFetch), watchMs: 0, githubToken,
      write: (line) => written.push(JSON.parse(line)),
    });
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_endrunner', arguments: { runner: RUNNER } } }));
    return String(written[0]?.result?.content?.[0]?.text);
  };

  // WITH A TOKEN HERE: the fleet says which run, and GitHub is asked from
  // this computer, as the person. Said as asked and taken, never as gone.
  const text = await call(() => 'gho_mine');
  assert.match(text, /Asked GitHub to cancel gha-me-runners-4242-1's run \(4242 in me\/runners\), as you, from this computer, and GitHub took it\. It goes within about a minute, and every session on it goes with it\./);
  // THE WHOLE ADDRESS, not a part of one: the token is the person's, and a
  // test that passed for any host with "api.github.com" somewhere in it would
  // pass for the token going somewhere else.
  assert.equal(sent.find((s) => s.url === 'https://api.github.com/repos/me/runners/actions/runs/4242/cancel')?.auth, 'Bearer gho_mine');
  for (const s of sent.filter((x) => new URL(x.url).hostname === 'fleet.example')) {
    assert.ok(!JSON.stringify(s).includes('gho_mine'), 'the GitHub token never goes to the fleet');
  }
  assert.ok(!sent.some((s) => s.url.endsWith('/api/intent')), 'no box was asked');

  // WITHOUT ONE, or against a coordinator too old for the route, the verb goes
  // to the fleet and a box with the person's connection does it.
  for (const [token, route] of /** @type {Array<[any, boolean]>} */ ([[() => null, true], [() => 'gho_mine', false]])) {
    sent = [];
    cancelRoute = route;
    assert.equal(await call(token), 'deb14 asked GitHub to cancel it');
    assert.deepEqual(sent.find((s) => s.url.endsWith('/api/intent'))?.body, { verb: 'endrunner', params: { runner: RUNNER } });
    assert.ok(!sent.some((s) => new URL(s.url).hostname === 'api.github.com'), 'GitHub was not asked from here');
  }
});

// --- the box's half -----------------------------------------------------------

test('the sidecar hands the hub the run the coordinator named, and refuses one that names none', async (t) => {
  const { Sidecar } = await import('../src/fleet/host/sidecar.js');
  const { HubClient } = await import('../src/fleet/host/hub-client.js');
  const { startStubHub } = await import('./helpers/stub-hub.js');
  const { PROTOCOL_VERSION } = await import('../src/fleet/protocol/intents.js');
  const stub = await startStubHub({});
  t.after(() => stub.close());
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example', onMessage() {}, send() {}, start: async () => true, stop: async () => true }),
    hostId: 'deb14',
    healthIntervalMs: 0,
    watch: false,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  /** @param {string} id @param {Record<string, string>} params */
  const ask = (id, params) => sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id, verb: 'endrunner', params, issuedAt: Date.now(), actor: ELI.email });

  await ask('idem-end-0001', { runner: RUNNER, repo: 'me/runners', run: '4242' });
  assert.deepEqual(stub.commands, [`/endrunner me/runners 4242 ${RUNNER}`]);
  assert.equal(stub.bodies.at(-1).actor, `fleet:${ELI.email}`, 'as the person who asked, whose GitHub it is');

  // FROM A COORDINATOR THAT NAMED NO RUN: nothing to cancel, and nothing guessed.
  const r = /** @type {any} */ (await ask('idem-end-0002', { runner: RUNNER }));
  assert.equal(r.ok, false);
  assert.equal(stub.commands.length, 1, 'the hub was not asked');
});

test('the hub command cancels with the asker’s own GitHub sign-in, and says so when there is none here', async () => {
  const { COMMANDS } = await import('../src/adapters/commands.js');
  const { applyVault } = await import('../src/core/vault-store.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const args = ['me/runners', '4242', RUNNER];

  // NO CONNECTION FOR THIS PERSON HERE: said as data too, so the coordinator
  // asks the next box, and GitHub is not asked.
  const bare = { stateDir: mkdtempSync(join(tmpdir(), 'endrunner-')) };
  let asked = 0;
  const none = await COMMANDS.endrunner.run({ cfg: bare, actor: `fleet:${ELI.email}`, fetch: async () => { asked++; return new Response(null, { status: 202 }); } }, args);
  assert.deepEqual([none.ok, none.needsConnection], [false, 'github']);
  assert.equal(asked, 0);
  // The box's own row is never somebody's runner's to spend.
  const boxRow = await COMMANDS.endrunner.run({ cfg: bare, actor: 'telegram:12345' }, args);
  assert.match(boxRow.text, /Could not tell whose GitHub connection/);

  // WITH ONE, the cancel is made with it, and the reply is what GitHub said.
  const stateDir = mkdtempSync(join(tmpdir(), 'endrunner-'));
  applyVault({ stateDir }, { accounts: [{ email: ELI.email, items: [{ name: 'github', value: 'ghu_eli', expiresAt: Date.now() + 3_600_000 }] }] });
  for (const [status, words] of /** @type {Array<[number, RegExp]>} */ ([
    [202, /^Asked GitHub to cancel gha-me-runners-4242-1’s run \(4242 in me\/runners\) with your GitHub connection, and GitHub took it\. It goes within about a minute, and every session on it goes with it\.$/],
    [409, /^gha-me-runners-4242-1’s run \(4242 in me\/runners\) had already ended, so there was nothing to cancel\./],
  ])) {
    /** @type {string[]} */
    const auth = [];
    const r = await COMMANDS.endrunner.run({
      cfg: { stateDir }, actor: `fleet:${ELI.email}`,
      fetch: /** @type {any} */ (async (/** @type {any} */ _url, /** @type {any} */ init) => { auth.push(String(init.headers.authorization)); return new Response(null, { status }); }),
    }, args);
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, words);
    assert.deepEqual(auth, ['Bearer ghu_eli']);
    assert.doesNotMatch(r.text, /ghu_eli/);
  }
});
