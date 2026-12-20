// What the sidecar used to read and write in fleetwright's state directory,
// now asked of fleetwright over the loopback it already holds a token for.
//
//   node --test test/hub-host-routes.test.js
//
// Four file reads and two file writes crossed from the sidecar into the hub's
// state directory: labels, channel, variant and the house rules on every health
// frame; the commit-confirm evidence when the coordinator was reached; the
// connections store when a provider token was renewed. Every one of them
// worked because the two services ran as one user, and every one of them is
// what stops the sidecar — the process holding the coordinator socket — from
// running as a user that cannot read the hub's files (#270). These tests pin the
// routes that replace them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { addLabel } from '../src/core/labels.js';
import { writeChannel } from '../src/core/channel.js';
import { writeVariant } from '../src/core/sandbox-variant.js';
import { armConfirmation, evidencePath } from '../src/core/update-confirm.js';
import { requestRestart } from '../src/core/restart-watch.js';
import { defaultSocketDir } from '../src/core/hook-socket.js';
import { resolveUserns } from '../src/config.js';

/** @param {import('node:test').TestContext} t @param {Record<string, unknown>} [over] */
async function hub(t, over = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hostroutes-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const cfg = /** @type {any} */ ({
    stateDir,
    bind: '127.0.0.1',
    port: 0,
    token: '',
    hostname: 'testbox',
    workdir: path.join(stateDir, 'work'),
    maxSessions: 5,
    loginEnabled: true,
    sandbox: true,
    // Contained only under nomap. The cases that expect `sandboxed: true`
    // say so; a hub that leaves the namespace unset must not.
    sandboxUserns: 'nomap',
    sandboxCredentialsFile: '',
    // A tag this fleet publishes, so the variant is switchable and not pinned.
    sandboxImage: 'ghcr.io/example/fleetwright-session:latest',
    sandboxImagePinned: false,
    releaseChannel: '',
    rulesFile: path.join(stateDir, 'CLAUDE.md'),
    ...over,
  });
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });

  const token = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions, login, token });
  await adapter.start();
  const port = /** @type {any} */ (adapter.server).address().port;
  t.after(() => adapter.server?.close());

  const auth = { authorization: `Bearer ${token}` };
  return {
    cfg,
    stateDir,
    auth,
    state: async () => (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: auth })).json(),
    /** @param {string} p */
    get: (p) => fetch(`http://127.0.0.1:${port}${p}`, { headers: auth }),
    /** @param {string} p @param {unknown} body @param {Record<string,string>} [headers] */
    post: (p, body, headers = auth) =>
      fetch(`http://127.0.0.1:${port}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
  };
}

// --- the facts the health frame carries -------------------------------------

test('/api/state publishes what the sidecar used to read out of the state directory', async (t) => {
  const h = await hub(t);

  const before = await h.state();
  // A fresh box: nothing set, nothing pinned, no rules. The shapes the sidecar
  // sent from its own reads, so a frame built from this one is byte-identical.
  assert.deepEqual(before.labels.set, []);
  assert.ok(Array.isArray(before.labels.auto) && before.labels.auto.length > 0, 'the machine has facts about itself');
  assert.equal(before.channel, 'stable');
  assert.equal(before.channelPinned, false);
  assert.deepEqual(before.sandbox, { variant: 'minimal', image: 'ghcr.io/example/fleetwright-session:latest', pinned: false });
  assert.equal(before.houseRules, null);

  // Change every one of them the way the verbs do, without restarting anything.
  assert.ok(addLabel(h.cfg, 'noisy').ok);
  assert.ok(writeChannel(h.cfg, 'rolling').ok);
  assert.ok(writeVariant(h.cfg, 'browser').ok);
  writeFileSync(h.cfg.rulesFile, 'Always say why.\n');

  const after = await h.state();
  assert.deepEqual(after.labels.set, ['noisy']);
  assert.ok(after.labels.auto.includes('browser'), 'the auto labels follow the resolved image, not the configured one');
  assert.equal(after.channel, 'rolling');
  assert.deepEqual(after.sandbox, { variant: 'browser', image: 'ghcr.io/example/fleetwright-session:web', pinned: false });
  assert.equal(after.houseRules, 'Always say why.\n'.length);
});

test('a pin from the environment is reported as one, and no sandbox means no sandbox facts', async (t) => {
  // `:v3` is a tag this fleet has never published, so the variant is `custom`
  // — `:latest` would be minimal whoever built it, see variantOf.
  const pinned = await hub(t, { releaseChannel: 'rolling', sandboxImage: 'localhost/mine:v3', sandboxImagePinned: true });
  const s = await pinned.state();
  assert.equal(s.channel, 'rolling');
  assert.equal(s.channelPinned, true);
  assert.deepEqual(s.sandbox, { variant: 'custom', image: 'localhost/mine:v3', pinned: true });

  const plain = await hub(t, { sandbox: false });
  assert.equal((await plain.state()).sandbox, null);
});

test('/api/state says whether this machine can push checkpoints, so the fleet never sends a start with one on a guess', async (t) => {
  // Protocol 35 (src/core/checkpoint.js): the fleet sends a start with a
  // checkpoint only to a machine that says `true` here, and refuses one that
  // says nothing. A machine with git, whether or not its sessions are
  // contained, can; the reasons it cannot are test/checkpoint-host.test.js's.
  for (const over of [{}, { sandbox: false }]) {
    const state = await (await hub(t, over)).state();
    assert.deepEqual([state.checkpoints, 'checkpointsWhy' in state], [true, false], JSON.stringify(over));
  }
});

test('/api/state says whether a session here is contained, and why not when it is not', async (t) => {
  // The coordinator lets a member's session onto a box they do not administer
  // only on `sandboxed: true` (docs/security.md G8), so it is said only when it
  // is so, and beside a `false` the box says why, because each reason is
  // opened by a different setting (scheduler.js NOT_CONTAINED). A sandbox the
  // operator let `--privileged` through is not one, and neither is the host
  // user namespace: container root is this process's uid, or real root on a
  // root-run hub. The namespace comes from resolveUserns as loadConfig takes
  // it, so a root service and a docker engine are the downgrades it really
  // makes. A box with two reasons gives both, and that is
  // test/not-contained-end-to-end.test.js; each here gives one, and the
  // rest of the list is empty.
  /** @param {ReturnType<typeof resolveUserns>} u */
  const ns = (u) => ({ sandboxUserns: u.mode, sandboxUsernsForcedBy: u.forcedBy, sandboxUsernsBlockedBy: u.blockedBy });
  /** @type {Array<[string, Record<string, unknown>, boolean, string|null]>} */
  const cases = [
    ['contained', ns(resolveUserns('nomap', 'podman', { uid: 1000 })), true, null],
    ['an extra arg that adjusts the sandbox is still one', { sandboxExtraArgs: ['--device=/dev/kvm'] }, true, null],
    ['no sandbox', { sandbox: false }, false, 'off'],
    ['--privileged let through', { sandboxExtraArgs: ['--privileged'], sandboxAllowUnsafeArgs: true }, false, 'unsafe_args'],
    ['a root service, with the sandbox on', ns(resolveUserns('nomap', 'podman', { uid: 0 })), false, 'userns_root'],
    ['a docker engine', ns(resolveUserns('nomap', 'docker', { uid: 1000 })), false, 'userns_docker'],
    ['host asked for', ns(resolveUserns('host', 'podman', { uid: 1000 })), false, 'userns_host'],
    // loadConfig always sets one; a config built without it has not said
    // nomap, and is not called contained.
    ['a config that names no namespace', { sandboxUserns: undefined }, false, 'userns_host'],
  ];
  for (const [what, over, sandboxed, why] of cases) {
    const state = await (await hub(t, over)).state();
    assert.equal(state.sandboxed, sandboxed, what);
    assert.equal(state.sandboxedWhy, why, what);
    assert.deepEqual(state.sandboxedAlso, [], what);
  }
});

test('a reader that fails leaves a null, not a default', async (t) => {
  // C-5, in the two shapes it takes here. A rules path that exists and is not
  // a file is REFUSED by readHouseRules and reported as 0 — the house rules
  // are not in use, and that is known. A state directory the process cannot
  // ask about at all is a null, because "no labels" is a claim.
  const refused = await hub(t);
  rmSync(refused.cfg.rulesFile, { force: true });
  mkdirSync(refused.cfg.rulesFile);
  assert.equal((await refused.state()).houseRules, 0);

  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hostroutes-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const token = ensureApiToken(/** @type {any} */ ({ stateDir }));
  // A config whose state directory cannot even be named — the shape an EACCES
  // on the way in takes once the sidecar and the hub are different users and
  // somebody points one at the other's directory.
  const cfg = /** @type {any} */ ({
    // The token is configured here, not generated: start() names the token
    // file — under the state directory — only when none is.
    bind: '127.0.0.1', port: 0, token, hostname: 'testbox', workdir: '/nonexistent', maxSessions: 1,
    loginEnabled: false, sandbox: false, releaseChannel: '', rulesFile: '',
    get stateDir() { throw new Error('EACCES: permission denied'); },
  });
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: false }), isPending: () => false, pending: null });
  const adapter = new HttpAdapter(cfg, { sessions, login, token });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  const r = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200, 'one unreadable fact does not take /api/state down');
  const s = await r.json();
  assert.equal(s.labels, null);
  assert.equal(s.houseRules, null);
  // Nor "nobody is signed in to an engine here", about a record it could not read.
  assert.equal(s.engineSignins, null);
  // Nor "Claude Code alone", about a box that cannot tell which image it runs
  // or what its admins turned off (engine-box.js, engineReport).
  assert.deepEqual([s.engines, s.enginesImage, s.enginesOff], [null, null, null]);
  // readChannel's own contract is that an unreadable file means stable — it
  // catches its read inside — so this one is the reader's answer, not the
  // route's. Pinned so a change to either shows up here.
  assert.equal(s.channel, 'stable');
});

test("the updater's restart request rides on /api/state, for a sidecar that cannot read the marker", async (t) => {
  const h = await hub(t);
  assert.equal((await h.state()).restartRequestedAt, null, 'a box that has never updated has no request');
  assert.ok(requestRestart({ head: 'abc1234', stateDir: h.stateDir }));
  const at = (await h.state()).restartRequestedAt;
  assert.equal(typeof at, 'number');
  assert.ok(Date.now() - at < 5_000, 'the time the updater wrote, not the time asked');
});

// --- the two writes ------------------------------------------------------------

test('the coordinator half of the update evidence is recorded on request', async (t) => {
  const h = await hub(t);

  // Nothing on trial: recorded as not noted, with the reason, and no file.
  let r = await h.post('/api/update-evidence', { which: 'coord' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, noted: false, why: 'nothing on trial' });
  assert.ok(!existsSync(evidencePath(h.stateDir, 'coord')));

  // A release on trial: the file appears, which is what the watchdog reads.
  assert.ok(armConfirmation(h.cfg, { from: '0.3.0', to: '0.4.0', windowMs: 60_000 }).armed);
  r = await h.post('/api/update-evidence', { which: 'coord' });
  assert.deepEqual(await r.json(), { ok: true, noted: true });
  assert.ok(existsSync(evidencePath(h.stateDir, 'coord')));
});

test("the hub's own half cannot be stamped over HTTP", async (t) => {
  // The hub's evidence is "a session started here", which this process proves
  // for itself in src/index.js. A token holder saying so is not proof, and a
  // caller that could say so could confirm a release that cannot run a session.
  const h = await hub(t);
  armConfirmation(h.cfg, { from: '0.3.0', to: '0.4.0', windowMs: 60_000 });
  for (const which of ['hub', 'both', '', undefined, 42]) {
    const r = await h.post('/api/update-evidence', { which });
    assert.equal(r.status, 400, `which=${String(which)}`);
  }
  assert.ok(!existsSync(evidencePath(h.stateDir, 'hub')));
  assert.ok(!existsSync(evidencePath(h.stateDir, 'coord')));
});

test('provider renewal runs against the store on request and reports per row', async (t) => {
  const h = await hub(t);
  // No connections on this box: nothing to renew, said as an empty list rather
  // than as an error, because a timer on the sidecar will ask every hour.
  const r = await h.post('/api/renew-providers', { secrets: { github: 'x' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, results: [] });
});

test('renewal refuses a body that is not a map of secrets', async (t) => {
  const h = await hub(t);
  for (const body of [{}, { secrets: null }, { secrets: 'gh' }, { secrets: ['a'] }, { secrets: { github: 1 } }]) {
    const r = await h.post('/api/renew-providers', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('both writes sit behind the token like every other operator route', async (t) => {
  const h = await hub(t);
  for (const [p, body] of [
    ['/api/update-evidence', { which: 'coord' }],
    ['/api/renew-providers', { secrets: {} }],
  ]) {
    const r = await h.post(p, body, {});
    assert.equal(r.status, 401, p);
    assert.deepEqual(await r.json(), { error: 'unauthorised' });
  }
});

// --- where the sockets live -----------------------------------------------------

test('the hook sockets default to the state directory, which a restart leaves alone', () => {
  // Not the unit's RuntimeDirectory: systemd deletes that whenever the service
  // stops, restart included, and a running session's mount of it went with it.
  assert.equal(defaultSocketDir('/var/lib/fleetwright'), '/var/lib/fleetwright/hook-sockets');
  assert.doesNotMatch(defaultSocketDir('/var/lib/fleetwright'), /^\/run\/|sidecar|agent-fleet/);
});

// --- what each account has left, and where a transcript is ------------------

test('/api/state carries the usage monitor\'s last answer, and null when there is none', async (t) => {
  const none = await hub(t);
  assert.equal((await none.state()).usage, null, 'no monitor: cannot tell, never "nothing used"');

  // The same adapter with a provider wired, as the entrypoint wires it.
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hostroutes-usage-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ ...none.cfg, stateDir, rulesFile: path.join(stateDir, 'CLAUDE.md'), workdir: path.join(stateDir, 'work') });
  const snapshot = { checkedAt: 1_700_000_000_000, accounts: [{ account: 'a@example.com', usage: { fiveHour: { used: 42, resetsAt: 1_700_000_900_000 }, sevenDay: null, sevenDayOpus: null, sevenDaySonnet: null }, why: null }] };
  let calls = 0;
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [] });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const adapter = new HttpAdapter(cfg, { sessions, login, token: ensureApiToken(cfg), usage: () => { calls++; return snapshot; } });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  const auth = { authorization: `Bearer ${ensureApiToken(cfg)}` };

  const state = await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: auth })).json();
  assert.deepEqual(state.usage, snapshot);
  assert.equal(calls, 1, 'read on the ask, not cached at construction');
});

test('the SessionStart hook on this box may say where the transcript is, and the route passes it on', async (t) => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hostroutes-transcript-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: 'testbox', workdir: path.join(stateDir, 'work'), maxSessions: 5, loginEnabled: true, sandbox: false, sandboxCredentialsFile: '', sandboxImage: 'x:latest', sandboxImagePinned: false, releaseChannel: '', rulesFile: path.join(stateDir, 'CLAUDE.md') });
  /** @type {any[]} */
  const recorded = [];
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [], recordUuid: (/** @type {any} */ r) => { recorded.push(r); return { ok: true, message: 'recorded' }; } });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const adapter = new HttpAdapter(cfg, { sessions, login, token: ensureApiToken(cfg) });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;

  const uuid = '11111111-2222-3333-4444-555555555555';
  const transcriptPath = `/home/agent/.claude/projects/-work/${uuid}.jsonl`;
  const r = await fetch(`http://127.0.0.1:${port}/internal/session-start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'local', cwd: '/work', uuid, transcriptPath }),
  });
  assert.equal(r.status, 200);
  assert.equal(recorded[0].transcriptPath, transcriptPath);
  assert.equal(recorded[0].uuid, uuid);
});

test('the session-start route answers the hook alone: never a page in a browser, never a form', async (t) => {
  // Loopback is any page a browser on this box opens. A text/plain POST from
  // one rewrote a session's cwd and transcript path (seventh audit).
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hostroutes-hook-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: 'testbox', workdir: path.join(stateDir, 'work'), maxSessions: 5, loginEnabled: true, sandbox: false, sandboxCredentialsFile: '', sandboxImage: 'x:latest', sandboxImagePinned: false, releaseChannel: '', rulesFile: path.join(stateDir, 'CLAUDE.md') });
  /** @type {any[]} */
  const recorded = [];
  const sessions = /** @type {any} */ ({ list: () => [], running: () => [], binned: () => [], recordUuid: (/** @type {any} */ r) => { recorded.push(r); return { ok: true, message: 'recorded' }; } });
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: true }), isPending: () => false, pending: null });
  const adapter = new HttpAdapter(cfg, { sessions, login, token: ensureApiToken(cfg) });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  const body = JSON.stringify({ name: 'local', cwd: '/tmp/elsewhere', uuid: '11111111-2222-3333-4444-555555555555' });
  const send = (/** @type {Record<string,string>} */ headers) =>
    fetch(`http://127.0.0.1:${port}/internal/session-start`, { method: 'POST', headers, body });

  for (const headers of [
    { 'content-type': 'text/plain' },
    { 'content-type': 'application/json', origin: 'http://127.0.0.1:5173' },
    { 'content-type': 'application/json', 'sec-fetch-site': 'same-site' },
  ]) {
    const r = await send(headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal(recorded.length, 0, 'nothing reached the record');
  assert.equal((await send({ 'content-type': 'application/json' })).status, 200, 'the hook itself still gets through');
});

test('a change to the box comes as JSON from its own page, not as a form from another port', async (t) => {
  // SameSite ignores the port, so the cookie rode a text/plain POST from a dev
  // server on another port of this box (seventh audit). The token in the
  // header does not excuse it either: the check is on the shape of the request.
  const h = await hub(t);
  const plain = await h.post('/api/command', { command: '/list' }, { ...h.auth, 'content-type': 'text/plain' });
  assert.equal(plain.status, 403);
  const sameSite = await h.post('/api/command', { command: '/list' }, { ...h.auth, 'sec-fetch-site': 'same-site' });
  assert.equal(sameSite.status, 403);
  const ownPage = await h.post('/api/update-evidence', { which: 'coord' }, { ...h.auth, 'sec-fetch-site': 'same-origin' });
  assert.notEqual(ownPage.status, 403, 'its own page is not refused');
});

test('/coffee is a teapot, and an address that is nothing says so as prose', async (t) => {
  const h = await hub(t);
  // RFC 2324, ungated like /healthz: it says nothing about the box.
  const tea = await h.get('/coffee');
  assert.equal(tea.status, 418);
  assert.match((await tea.json()).text, /teapot/);
  // The 404 carries a sentence, not only an error word, because the one
  // reader who lands here is a person at a browser.
  const nowhere = await h.get('/nowhere/in/particular');
  assert.equal(nowhere.status, 404);
  const body = await nowhere.json();
  assert.equal(body.error, 'not found');
  assert.match(body.text, /nothing at this address/);
});
