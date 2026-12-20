// The per-session hook transport, exercised over real unix sockets.
//
//   node --test test/
//
// Nothing here is mocked: each test opens an actual listening socket in a
// temp directory and posts to it through the same client the container-side
// hook uses. That is the point — §10 lists this transport as the one piece of
// the sandbox design still unproven, and a test against a fake socket would
// prove nothing about it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, readdirSync, chmodSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { Messages } from '../src/core/messages.js';
import {
  HookSocketServer,
  postSessionStart,
  isValidSessionName,
  HOOK_PATH,
  SECRET_PATH,
  CONTAINER_SOCKET_PATH,
  SESSION_EVENT_PATH,
  FLEET_PATH,
  MESSAGE_PATH,
  FleetAsks,
  probeSaysStale,
} from '../src/core/hook-socket.js';

const UUID = 'a1b2c3d4-1111-2222-3333-444455556666';
const OTHER_UUID = 'ffffffff-9999-8888-7777-666655554444';

/**
 * A server plus the reports it received, torn down when the test ends.
 * @param {import('node:test').TestContext} t
 */
function harness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  /** @type {Array<{name: string, cwd: string|null, uuid: string}>} */
  const reports = [];
  const warnings = [];
  const server = new HookSocketServer({
    dir,
    onSessionStart: (r) => {
      reports.push(r);
      return { ok: true, message: 'recorded' };
    },
    logger: { info: () => {}, warn: (m) => warnings.push(m) },
  });
  t.after(async () => {
    await server.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, reports, warnings };
}

/**
 * Post a raw body to a socket, bypassing the client — so a test can send the
 * things a well-behaved client never would.
 * @param {string} socketPath @param {string} body @param {{method?: string, path?: string}} [opts]
 */
function rawPost(socketPath, body, { method = 'POST', path: urlPath = HOOK_PATH } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path: urlPath,
        headers: { 'content-type': 'application/json', host: 'hub', 'content-length': Buffer.byteLength(body) },
        timeout: 5000,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.end(body);
  });
}

// --- the property the whole design rests on ---------------------------------

test('a uuid posted on a session socket is recorded for THAT session', async (t) => {
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  const r = await postSessionStart({ socketPath: sock, uuid: UUID, cwd: '/work' });

  assert.equal(r.ok, true, r.error);
  assert.deepEqual(reports, [{ name: 'bigjob', cwd: '/work', uuid: UUID, title: null }]);
});

test('the client sends no session name at all — the socket supplies it', async (t) => {
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  // Exactly what postSessionStart puts on the wire.
  await rawPost(sock, JSON.stringify({ uuid: UUID, cwd: '/work' }));

  assert.equal(reports[0].name, 'bigjob');
});

test('a container cannot report against another session by naming it', async (t) => {
  // The failure this transport exists to remove. Over the shared loopback HTTP
  // endpoint any local process can post any name+uuid, so a root-capable
  // session could repoint a neighbour's resume target at a conversation of its
  // choosing. Here the name in the body is not the authority and is refused.
  const { server, reports, warnings } = harness(t);
  const mine = await server.open('mine');
  await server.open('neighbour');

  const res = await rawPost(mine, JSON.stringify({ name: 'neighbour', uuid: UUID }));

  assert.equal(res.status, 403);
  assert.equal(reports.length, 0, 'nothing may be recorded for either session');
  assert.match(warnings.join('\n'), /neighbour/);
});

test('a title from the hook rides along, and is still not an identity', async (t) => {
  // The hook reads what the person actually asked for out of the transcript.
  // It labels a record the SOCKET has already identified, so a wrong or hostile
  // title cannot reach another session — only mislabel its own.
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  await rawPost(sock, JSON.stringify({ uuid: UUID, cwd: '/work', title: 'migrate the billing service' }));

  assert.equal(reports[0].name, 'bigjob');
  assert.equal(reports[0].title, 'migrate the billing service');
});

test('two sessions have independent sockets', async (t) => {
  const { server, reports } = harness(t);
  const a = await server.open('alpha');
  const b = await server.open('beta');
  assert.notEqual(a, b);

  await postSessionStart({ socketPath: a, uuid: UUID });
  await postSessionStart({ socketPath: b, uuid: OTHER_UUID });

  assert.deepEqual(
    reports.map((r) => [r.name, r.uuid]),
    [
      ['alpha', UUID],
      ['beta', OTHER_UUID],
    ],
  );
});

test('a body naming its own session is accepted', async (t) => {
  // Tolerated so a caller built against fleetwright's existing HTTP payload —
  // which does carry a name — is not a hard failure. It just cannot LIE.
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  const res = await rawPost(sock, JSON.stringify({ name: 'bigjob', uuid: UUID }));

  assert.equal(res.status, 200);
  assert.equal(reports[0].name, 'bigjob');
});

// --- access control ---------------------------------------------------------

test('the socket directory is private and the socket is owner-only', async (t) => {
  const { dir, server } = harness(t);
  const sock = await server.open('bigjob');

  assert.equal(statSync(dir).mode & 0o777, 0o700, 'socket directory must not be traversable by others');
  assert.equal(statSync(server.sessionDir('bigjob')).mode & 0o777, 0o700);
  assert.equal(statSync(sock).mode & 0o777, 0o600, 'socket must not be reachable by other users on the box');
});

test('under nomap the session reaches its socket through the bits everybody gets, behind a private directory', async (t) => {
  // Container root is a uid this box never maps, so owner bits are not its.
  // It used to be handed ownership with `:U`, which left the hub unable to
  // make the socket again after a restart. What keeps everybody else out is
  // the 0700 directory above, which is made so even when it already existed.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  chmodSync(dir, 0o755);
  const server = new HookSocketServer({ dir, userns: 'nomap', onSessionStart: () => ({ ok: true }) });
  t.after(async () => {
    await server.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const sock = await server.open('bigjob');

  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(server.sessionDir('bigjob')).mode & 0o777, 0o711);
  assert.equal(statSync(sock).mode & 0o777, 0o666);
});

test('a socket path too long to bind is refused with the setting that fixes it', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = new HookSocketServer({ dir: path.join(dir, 'x'.repeat(80)), onSessionStart: () => ({ ok: true }) });
  await assert.rejects(() => server.open('a'.repeat(40)), /FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR/);
});

test('a session name that would escape the socket directory is refused', async (t) => {
  const { server } = harness(t);
  for (const bad of ['../escape', 'has space', 'semi;colon', '', '.hidden', 'x'.repeat(41)]) {
    assert.ok(!isValidSessionName(bad), `${JSON.stringify(bad)} should not be a valid name`);
    await assert.rejects(() => server.open(bad), /not a valid session name/);
  }
});

// --- what a hostile container can send --------------------------------------

test('a malformed uuid is refused and records nothing', async (t) => {
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  for (const bad of ['', 'not-a-uuid', '../../etc/passwd', 'A1B2C3D4-1111-2222-3333-444455556666']) {
    const res = await rawPost(sock, JSON.stringify({ uuid: bad }));
    assert.equal(res.status, 400, `uuid ${JSON.stringify(bad)} should be refused`);
  }
  assert.equal(reports.length, 0);
});

test('a body that is not a JSON object is refused', async (t) => {
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  for (const bad of ['', 'not json', '[1,2,3]', '"a string"', 'null']) {
    const res = await rawPost(sock, bad);
    assert.equal(res.status, 400, `body ${JSON.stringify(bad)} should be refused`);
  }
  assert.equal(reports.length, 0);
});

test('an oversized body is dropped rather than buffered', async (t) => {
  const { server, reports } = harness(t);
  const sock = await server.open('bigjob');

  const huge = JSON.stringify({ uuid: UUID, cwd: 'x'.repeat(2 * 1024 * 1024) });
  // The server destroys the request part-way, so the client may see either a
  // 400 or a broken connection. Both are correct; what matters is that nothing
  // is recorded and the process is still up.
  await rawPost(sock, huge).catch(() => null);

  assert.equal(reports.length, 0);
  // Still serving afterwards.
  const ok = await postSessionStart({ socketPath: sock, uuid: UUID });
  assert.equal(ok.ok, true, ok.error);
});

test('only POST to the hook path is answered', async (t) => {
  const { server } = harness(t);
  const sock = await server.open('bigjob');

  assert.equal((await rawPost(sock, '{}', { method: 'GET' })).status, 405);
  assert.equal((await rawPost(sock, '{}', { path: '/api/command' })).status, 404);
  assert.equal((await rawPost(sock, '{}', { path: '/healthz' })).status, 404);
});

test('a rejected report from the hub is passed back, not swallowed', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  const server = new HookSocketServer({
    dir,
    onSessionStart: () => ({ ok: false, message: 'no such session' }),
  });
  t.after(async () => {
    await server.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const sock = await server.open('bigjob');

  const r = await postSessionStart({ socketPath: sock, uuid: UUID });

  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.equal(r.body?.message, 'no such session');
});

// --- the named-secret route -------------------------------------------------

test('the secret route serves a granted secret and scopes by the socket', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  const served = [];
  // The resolver the host wires: the grant is keyed by the session NAME the
  // socket supplied, so a request cannot reach across sessions.
  const grants = { bigjob: 'github-deploy' };
  const store = { 'github-deploy': 'the-value' };
  const server = new HookSocketServer({
    dir,
    onSessionStart: () => ({ ok: true }),
    namedSecretFor: (name, requested) => {
      served.push([name, requested]);
      const granted = grants[name] ?? null;
      if (requested !== granted) return { ok: false, error: 'not_granted' };
      const value = store[requested];
      return value === undefined ? { ok: false, error: 'no_secret' } : { ok: true, name: requested, value };
    },
    logger: { info: () => {}, warn: () => {} },
  });
  t.after(async () => {
    await server.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const sock = await server.open('bigjob');

  const ok = await rawPost(sock, JSON.stringify({ name: 'github-deploy' }), { path: SECRET_PATH });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { ok: true, name: 'github-deploy', value: 'the-value' });

  // A name it was not granted is refused, and the refusal is not the value.
  const no = await rawPost(sock, JSON.stringify({ name: 'npm-publish' }), { path: SECRET_PATH });
  assert.equal(no.status, 404);
  assert.equal(JSON.parse(no.text).error, 'not_granted');

  // The resolver only ever saw requests keyed to THIS socket's session.
  assert.ok(served.every(([name]) => name === 'bigjob'));
});

test('the secret route is 404 when the host wires no resolver, and 405 for GET', async (t) => {
  const { server } = harness(t); // harness wires no namedSecretFor
  const sock = await server.open('bigjob');

  // An older or non-sandboxed host: the route simply is not there.
  assert.equal((await rawPost(sock, JSON.stringify({ name: 'x' }), { path: SECRET_PATH })).status, 404);

  // With a resolver present, the method still has to be POST.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  const withResolver = new HookSocketServer({
    dir,
    onSessionStart: () => ({ ok: true }),
    namedSecretFor: () => ({ ok: true, name: 'x', value: 'v' }),
  });
  t.after(async () => {
    await withResolver.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  const s2 = await withResolver.open('bigjob');
  assert.equal((await rawPost(s2, '{}', { method: 'GET', path: SECRET_PATH })).status, 405);
});

// --- lifecycle --------------------------------------------------------------

test('closing a session removes its directory from the filesystem', async (t) => {
  const { dir, server } = harness(t);
  const sock = await server.open('bigjob');
  assert.ok(statSync(sock));

  await server.close('bigjob');

  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(server.names(), []);
});

test('shutting every socket down leaves the directories a running container is holding', async (t) => {
  const { dir, server } = harness(t);
  await server.open('bigjob');

  await server.closeAll();

  assert.deepEqual(readdirSync(dir), ['bigjob'], 'removing it would make the next hub listen in a different directory');
  assert.equal(server.listening('bigjob'), false);
});

test('a socket left behind by a crashed run is reclaimed', async (t) => {
  // `--rm` plus a container that died hard leaves the file with nothing behind
  // it. The next start of that session must not fail with EADDRINUSE.
  const { dir, server, reports } = harness(t);
  mkdirSync(path.join(dir, 'bigjob'));
  writeFileSync(path.join(dir, 'bigjob', 'hub.sock'), '');

  const sock = await server.open('bigjob');
  await postSessionStart({ socketPath: sock, uuid: UUID });

  assert.equal(reports[0].name, 'bigjob');
});

test('an empty directory podman made where the socket should be is reclaimed', async (t) => {
  // Mounting a socket nothing had made gets you a directory of that name: a
  // session restored after a reboot used to be launched exactly so.
  const { dir, server, reports } = harness(t);
  mkdirSync(path.join(dir, 'bigjob', 'hub.sock'), { recursive: true });

  const sock = await server.open('bigjob');
  await postSessionStart({ socketPath: sock, uuid: UUID });

  assert.equal(reports[0].name, 'bigjob');
});

test('a socket with a LIVE listener is never stolen', async (t) => {
  // The other half of reclaiming: unlinking unconditionally would be a way to
  // hijack a running session — drop its socket, listen on the same path, and
  // its next report lands in the wrong process.
  const { dir, server } = harness(t);
  await server.open('bigjob');

  const second = new HookSocketServer({ dir, onSessionStart: () => ({ ok: true }) });
  t.after(() => second.closeAll());

  await assert.rejects(() => second.open('bigjob'), /already in use/);
});

// --- the lifecycle route ------------------------------------------------------
//
// Stop, PermissionRequest and the rest of src/core/activity.js, on the same
// socket and under the same rule: the socket names the session, the body says
// only what happened.

/** @param {import('node:test').TestContext} t */
function eventHarness(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  /** @type {Array<{name: string, event: string, detail: string|null, at: number}>} */
  const events = [];
  const server = new HookSocketServer({
    dir,
    onSessionStart: () => ({ ok: true }),
    onSessionEvent: (e) => {
      events.push(e);
      return { ok: true, phase: 'ready' };
    },
    logger: { info: () => {}, warn: () => {} },
  });
  t.after(async () => {
    await server.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, events };
}

test('a lifecycle event records against the socket it arrived on, with a bounded detail', async (t) => {
  const { server, events } = eventHarness(t);
  const sock = await server.open('bigjob');

  const r = await rawPost(sock, JSON.stringify({ event: 'PermissionRequest', detail: 'Bash\nsecond line' }), { path: SESSION_EVENT_PATH });

  assert.equal(r.status, 200);
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'bigjob', 'the socket is the authority');
  assert.equal(events[0].event, 'PermissionRequest');
  assert.equal(events[0].detail, 'Bash', 'one line, no more');
  assert.equal(typeof events[0].at, 'number');
});

test('an event may carry how full the window is and what it cost, bounded to numbers a screen can draw', async (t) => {
  // The hook reads the transcript's last assistant turn — the only process
  // that can, in a sandbox — and the number rides on the event. Junk is null
  // rather than a refusal: the event itself is still news.
  const { server, events } = eventHarness(t);
  const sock = await server.open('bigjob');

  const spent = { usd: 12.4, complete: true, inputTokens: 5, outputTokens: 48_211, cacheReadTokens: 900, cacheWriteTokens: 90, asOf: 1_790_000_000_000 };
  await rawPost(sock, JSON.stringify({ event: 'Stop', context: { tokens: 248717, model: 'claude-fable-5-1' }, spent }), { path: SESSION_EVENT_PATH });
  await rawPost(sock, JSON.stringify({ event: 'Stop', context: { tokens: '248717' }, spent: { usd: '12.40' } }), { path: SESSION_EVENT_PATH });
  await rawPost(sock, JSON.stringify({ event: 'Stop' }), { path: SESSION_EVENT_PATH });

  assert.deepEqual(events[0].context, { tokens: 248717, model: 'claude-fable-5-1' });
  assert.equal(events[1].context, null, 'a string is not a count');
  assert.equal(events[2].context, null, 'absent is absent');
  assert.deepEqual(events[0].spent, spent);
  assert.equal(events[1].spent, null, 'a string is not a price');
  assert.equal(events[2].spent, null);
});

test('an event this host does not know is refused, and records nothing', async (t) => {
  // An event the table has no reading for is one it must not pretend to
  // understand: PreToolUse is real, and deliberately not registered.
  const { server, events } = eventHarness(t);
  const sock = await server.open('bigjob');

  const r = await rawPost(sock, JSON.stringify({ event: 'PreToolUse' }), { path: SESSION_EVENT_PATH });

  assert.equal(r.status, 400);
  assert.match(String(JSON.parse(r.text).error), /not a session event/);
  assert.equal(events.length, 0);
});

test('a host with no event reader answers 404, so an older hub is not an error', async (t) => {
  const { server } = harness(t);
  const sock = await server.open('bigjob');

  const r = await rawPost(sock, JSON.stringify({ event: 'Stop' }), { path: SESSION_EVENT_PATH });

  assert.equal(r.status, 404);
});

test('the lifecycle route is POST only', async (t) => {
  const { server, events } = eventHarness(t);
  const sock = await server.open('bigjob');

  const r = await rawPost(sock, '', { method: 'GET', path: SESSION_EVENT_PATH });

  assert.equal(r.status, 405);
  assert.equal(events.length, 0);
});

test('a probe the hub is not allowed to make is a live socket, not a stale one', () => {
  // Under --userns=nomap the socket is chowned to the session's uid by `:U`,
  // so the hub's own probe gets EACCES on a socket a running container is
  // talking to. Unlinking on that would be the hijack this file's stale-socket
  // test guards against, performed by the hub on itself.
  assert.equal(probeSaysStale({ code: 'ECONNREFUSED' }), true, 'a file with nothing behind it');
  assert.equal(probeSaysStale({ code: 'ENOENT' }), true, 'raced away since the stat');
  assert.equal(probeSaysStale({ code: 'EACCES' }), false);
  assert.equal(probeSaysStale({ code: 'EPERM' }), false);
  assert.equal(probeSaysStale({ code: 'ETIMEDOUT' }), false, 'anything else errs towards live');
  assert.equal(probeSaysStale(undefined), false);
});

test('opening the same session twice is idempotent', async (t) => {
  const { server } = harness(t);
  const first = await server.open('bigjob');
  const again = await server.open('bigjob');

  assert.equal(first, again);
  assert.deepEqual(server.names(), ['bigjob']);
});

test('closing a session that was never open is not an error', async (t) => {
  const { server } = harness(t);
  await server.close('never-existed');
});

// --- the client's contract with its caller ----------------------------------

test('an unreachable socket returns a failure instead of throwing', async (t) => {
  // The caller is a SessionStart hook. It must be free to fall back to the
  // spool file, and it must never take the session down with it.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-sock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = await postSessionStart({ socketPath: path.join(dir, 'absent.sock'), uuid: UUID, timeoutMs: 1000 });

  assert.equal(r.ok, false);
  assert.ok(r.error, 'the caller needs a reason to log before it spools');
});

test('every session sees the same in-container path, whatever it is called', async (t) => {
  // This is what lets a session report without knowing its own name: the host
  // paths differ per session, the container path never does. Changing
  // CONTAINER_SOCKET_PATH means changing the podman `-v` line and the image's
  // clients in lockstep, so pin it.
  const { server } = harness(t);
  const hostPaths = [await server.open('alpha'), await server.open('beta')];

  assert.equal(new Set(hostPaths).size, 2, 'host sockets are per-session');
  assert.equal(CONTAINER_SOCKET_PATH, '/run/hub/hub.sock');
  for (const p of hostPaths) {
    assert.notEqual(p, CONTAINER_SOCKET_PATH);
  }
});

// A SESSION ASKING THE FLEET (docs/session-trees.md) is judged by the record
// of the session whose socket the ask arrived on. The relay past the hub, to
// the sidecar and the fleet, is test/session-trees-host.test.js.
test('an ask to the fleet is the socket’s session’s: one with no tree is told so, whichever session it names', async (t) => {
  const { dir } = harness(t);
  const fleetAsks = new FleetAsks({ record: (n) => (n === 'kid' ? { tree: 'k3J9-xQ2_mZ8vR4tL7wN1pYb', treeDepth: 1 } : { tree: null }) });
  const server = new HookSocketServer({ dir: path.join(dir, 'asks'), onSessionStart: () => ({ ok: true }), fleetAsks, logger: { info: () => {}, warn: () => {} } });
  t.after(() => server.closeAll());
  const plain = await server.open('plain');
  await server.open('kid');
  const h6 = 'This session was not started with leave to start sessions. Its person gives that in the Fleetwright app, when they start a session.';
  for (const body of [{ op: 'start', params: { task: 'x' } }, { op: 'start', params: { task: 'x' }, name: 'kid', session: 'kid', tree: 'k3J9-xQ2_mZ8vR4tL7wN1pYb' }]) {
    const r = /** @type {any} */ (await rawPost(plain, JSON.stringify(body), { path: FLEET_PATH }));
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.text), { ok: false, error: { code: 'not_in_tree' }, text: h6 });
  }
  assert.deepEqual(await fleetAsks.collect(0), [], 'nothing waits to leave the box');
  // And a hub with no queue has no such route, as one from before it.
  const { server: bare } = harness(t);
  const r = /** @type {any} */ (await rawPost(await bare.open('kid'), '{}', { path: FLEET_PATH }));
  assert.equal(r.status, 404);
});

test('an ask still held when its session’s socket closes is answered as not known, and the close does not wait on the fleet', async (t) => {
  const { dir } = harness(t);
  const fleetAsks = new FleetAsks({ record: () => ({ tree: 'k3J9-xQ2_mZ8vR4tL7wN1pYb', treeDepth: 1 }) });
  const server = new HookSocketServer({ dir: path.join(dir, 'held'), onSessionStart: () => ({ ok: true }), fleetAsks, logger: { info: () => {}, warn: () => {} } });
  const sock = await server.open('kid');
  const held = rawPost(sock, JSON.stringify({ op: 'start', params: { task: 'x' } }), { path: FLEET_PATH });
  assert.equal((await fleetAsks.collect(5_000)).length, 1, 'collected, so it may have gone');
  const started = Date.now();
  await server.close('kid');
  assert.ok(Date.now() - started < 5_000, 'the close waited on the fleet');
  const r = /** @type {any} */ (await held);
  assert.deepEqual(JSON.parse(r.text), { ok: false, error: { code: 'no_answer' }, text: 'The fleet did not answer in time, so it is not known whether that was done. fleet_session_list shows what this session has started.' });
});

// AN ENGINE RUNNER COLLECTING ITS MESSAGES (`send`, protocol 34; sandbox/
// engine.mjs). The socket is the session's identity here as everywhere on it:
// a runner is answered from its OWN session's line, and a name in the request
// is not read at all.
test('a runner collects its own session’s messages over its socket, is told to stop only for its own, and never sees a neighbour’s', async (t) => {
  const { server } = harness(t);
  const queue = new Messages({
    pane: { screen: () => '', styled: () => '', type: async () => true, key: () => {} },
    look: () => ({ running: true, engine: 'codex', phase: 'working', submitAt: null, starting: false, choosing: false }),
    timers: false,
  });
  server.messages = queue;
  const mine = await server.open('mine');
  const theirs = await server.open('neighbour');
  /** @param {string} sock @param {string} query */
  const get = async (sock, query) => {
    const r = /** @type {any} */ (await rawPost(sock, '', { method: 'GET', path: `${MESSAGE_PATH}?${query}` }));
    return { status: r.status, body: JSON.parse(r.text) };
  };

  // Hello: from here it takes whole messages, lines and all.
  assert.deepEqual(await get(mine, 'hello=1'), { status: 200, body: { ok: true } });
  const words = 'first line\nsecond line; --not-a-flag';
  assert.equal((await queue.send({ name: 'mine', text: words, by: 'fleet:e@example.com', id: 'sock-0001' })).sent, 'queued');

  // The neighbour asks, naming the other session every way a request can:
  // answered from its own line, which is empty.
  assert.deepEqual((await get(theirs, 'wait=0&name=mine&session=mine')).body, { ok: true, message: null });
  assert.equal(queue.waiting('mine'), 1, 'a neighbour collected somebody else’s message');
  // Its own runner gets it, whole.
  assert.deepEqual((await get(mine, 'wait=0')).body, { ok: true, message: { id: 'sock-0001', text: words } });

  // Mid-turn it holds a question open; an interrupt for the NEIGHBOUR does
  // not answer it, and one for itself does.
  const stop = get(mine, 'interrupt=3000');
  await new Promise((r) => setTimeout(r, 50));
  await queue.send({ name: 'neighbour', text: 'for the other one', by: 'fleet:e@example.com', interrupt: true });
  queue.interruptMs = 300;
  const sending = queue.send({ name: 'mine', text: 'stop and do this', by: 'fleet:e@example.com', interrupt: true, id: 'sock-0002' });
  assert.deepEqual((await stop).body, { ok: true, interrupt: true });
  assert.deepEqual((await get(mine, 'wait=0')).body.message, { id: 'sock-0002', text: 'stop and do this' });
  assert.equal((await sending).interrupted, true);

  // A RUNNER THAT STOPPED ASKING (its turn ended, it crashed): its place is
  // given up as its request closes, so an interrupt sent afterwards is not
  // answered to a turn that is over, and a message is not handed to nobody.
  /** An ask the runner gives up before it is answered. @param {string} query */
  const giveUp = async (query) => {
    await new Promise((resolve) => {
      const req = httpRequest({ socketPath: mine, method: 'GET', path: `${MESSAGE_PATH}?${query}`, headers: { host: 'hub' } });
      req.on('error', () => resolve(null));
      req.end();
      setTimeout(() => {
        req.destroy();
        resolve(null);
      }, 80);
    });
    await new Promise((r) => setTimeout(r, 80));
  };
  // It was waiting for a message and went away: the next one waits in line,
  // and is not said to have been handed over.
  await giveUp('wait=5000');
  const unheard = await queue.send({ name: 'mine', text: 'after it stopped asking', by: 'fleet:e@example.com', id: 'sock-0003' });
  assert.equal(unheard.sent, 'queued', unheard.message);
  assert.equal(queue.waiting('mine'), 1);
  // It was mid-turn asking whether to stop, and the turn ended: an interrupt
  // sent now has nothing to stop, and says so.
  await giveUp('interrupt=5000');
  const late = await queue.send({ name: 'mine', text: 'and this, urgently', by: 'fleet:e@example.com', interrupt: true, id: 'sock-0004' });
  assert.deepEqual([late.sent, late.interrupted], ['queued', false], late.message);
  assert.deepEqual((await get(mine, 'wait=0')).body.message, { id: 'sock-0004', text: 'and this, urgently' });
  assert.deepEqual((await get(mine, 'wait=0')).body.message, { id: 'sock-0003', text: 'after it stopped asking' });

  // THE HUB STOPPING WHILE RUNNERS WAIT ON IT. Each has an ask open, and one
  // connection after another for as long as its session lives. A socket
  // closes only when every connection on it has, so the asks are answered
  // (with nothing) and no connection is kept for the next one.
  const third = await server.open('third');
  const held = [get(mine, 'wait=20000'), get(third, 'interrupt=20000')];
  await new Promise((r) => setTimeout(r, 80));
  const closing = server.closeAll().then(() => 'closed');
  assert.equal(await Promise.race([closing, new Promise((r) => setTimeout(() => r('still open after two seconds'), 2_000))]), 'closed');
  assert.deepEqual((await Promise.all(held)).map((r) => r.body), [{ ok: true, message: null }, { ok: true, interrupt: false }]);
  assert.equal(queue.waiting('neighbour'), 1, 'a hub that stops threw away what waited; its next start reports it');
});

test('a Claude Code session cannot take its own messages over its socket: refused every ask, and what waits stays to be typed', async (t) => {
  const { server } = harness(t);
  let engine = 'claude-code';
  const queue = new Messages({
    pane: { screen: () => '', styled: () => '', type: async () => true, key: () => {} },
    look: () => ({ running: true, engine, phase: 'working', submitAt: null, starting: false, choosing: false }),
    timers: false,
  });
  server.messages = queue;
  const sock = await server.open('claude');
  /** @param {string} query */
  const get = async (query) => {
    const r = /** @type {any} */ (await rawPost(sock, '', { method: 'GET', path: `${MESSAGE_PATH}?${query}` }));
    return { status: r.status, body: JSON.parse(r.text) };
  };
  assert.equal((await queue.send({ name: 'claude', text: 'the person’s next instructions', by: 'fleet:e@example.com', id: 'cc-0001', interrupt: true })).sent, 'queued');

  // Code in its sandbox says hello, waits and asks to stop: refused each
  // time, and the message is not handed over or said to be delivered.
  for (const query of ['hello=1', 'wait=0', 'wait=200', 'interrupt=0', 'interrupt=200']) {
    const r = await get(query);
    assert.equal(r.status, 403, query);
    assert.equal(r.body.ok, false, query);
  }
  assert.equal(queue.waiting('claude'), 1);
  assert.deepEqual(queue.events().map((e) => e.kind), ['queued']);
  assert.equal(queue.collects.has('claude'), false, 'a hello it was refused still counted');

  // Handed to an engine runner: from then on it is the runner's to collect.
  engine = 'codex';
  queue.newPane('claude');
  assert.equal((await get('hello=1')).status, 200);
  assert.deepEqual((await get('wait=0')).body.message, { id: 'cc-0001', text: 'the person’s next instructions' });
});

test('a hub with no queue has no route for a runner’s messages, and the route takes only GET', async (t) => {
  const { server } = harness(t);
  const mine = await server.open('mine');
  /** @param {string} sock @param {string} query */
  const get = async (sock, query) => {
    const r = /** @type {any} */ (await rawPost(sock, '', { method: 'GET', path: `${MESSAGE_PATH}?${query}` }));
    return { status: r.status, body: JSON.parse(r.text) };
  };
  // A hub from before messages: what a runner is told when it says hello.
  assert.equal((await get(mine, 'hello=1')).status, 404);
  server.messages = new Messages({ pane: { screen: () => '', styled: () => '', type: async () => true, key: () => {} }, look: () => ({ running: true, engine: 'codex', phase: 'ready', submitAt: null, starting: false, choosing: false }), timers: false });
  assert.equal((/** @type {any} */ (await rawPost(mine, '{}', { path: MESSAGE_PATH }))).status, 405);
  assert.equal((await get(mine, 'hello=1')).status, 200);
});
