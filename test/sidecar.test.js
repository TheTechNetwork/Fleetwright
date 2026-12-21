// The sidecar, end to end: a fake transport in front, a stub fleetwright behind.
//
//   node --test test/
//
// The stub speaks fleetwright's real HTTP API (test/helpers/stub-hub.js), so
// these exercise the actual path an intent takes — validate, translate, POST
// /api/command, repair the reply — rather than a mock of it. What is faked is
// the coordinator, which does not exist yet, and tmux, which fleetwright owns.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Sidecar, toCommandLine, REPLAY_TTL_MS, sendFacts } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { startStubHub, sessionRecord } from './helpers/stub-hub.js';
import { generateKeyPair, sign, verify, signingInput } from '../src/fleet/crypto.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { XoPools } from '../src/fleet/host/xo-pools.js';
import { seal, newSealKey, xosetupAad } from '../src/fleet/seal.js';
import { standIn, PASSWORD, skip as noStandIn } from './helpers/xo-stand-in.js';
import os from 'node:os';
import path from 'node:path';

const RC_URL = 'https://claude.ai/code/session_016zfBs7LYmQwg7WqfD6dY3M';
const RC_PANE = `/remote-control is active · Continue here, on your phone, or at\n${RC_URL}`;

/** A transport that hands messages in and collects what comes back out. */
function fakeTransport({ origin = 'https://coord.example.workers.dev' } = {}) {
  /** @type {object[]} */
  const sent = [];
  /** @type {((msg: unknown) => Promise<void>)|null} */
  let handler = null;
  let started = false;
  return {
    origin,
    sent,
    get started() {
      return started;
    },
    onMessage: (/** @type {any} */ h) => {
      handler = h;
    },
    send: (/** @type {object} */ msg) => {
      sent.push(msg);
    },
    start: async () => {
      started = true;
      return true;
    },
    stop: async () => {
      started = false;
      return true;
    },
    deliver: (/** @type {unknown} */ msg) => {
      if (!handler) throw new Error('nothing is listening');
      return handler(msg);
    },
  };
}

/** @param {import('node:test').TestContext} t @param {object} [hubOpts] @param {object} [sidecarOpts] */
async function setup(t, hubOpts = {}, sidecarOpts = {}) {
  const stub = await startStubHub(hubOpts);
  t.after(() => stub.close());
  const warnings = /** @type {string[]} */ ([]);
  const hub = new HubClient({ baseUrl: stub.baseUrl, token: hubOpts.token ?? null, readTimeoutMs: 2000 });
  const transport = fakeTransport(sidecarOpts);
  const sidecar = new Sidecar({
    hub,
    transport: /** @type {any} */ (transport),
    hostId: 'unabandoned',
    labels: ['gpu', 'debian13'],
    // Off by default so a test sees only what it asked for. The pushed health
    // and the watcher have their own tests below.
    healthIntervalMs: 0,
    watch: false,
    logger: {
      debug() {},
      info() {},
      warn: (/** @type {any[]} */ ...m) => warnings.push(m.join(' ')),
      error() {},
    },
    ...sidecarOpts,
  });
  return { stub, hub, transport, sidecar, warnings };
}

/** @param {object} patch */
const intent = (patch) => ({
  v: PROTOCOL_VERSION,
  kind: 'intent',
  id: 'idem-0000001',
  verb: 'list',
  params: {},
  issuedAt: Date.now(),
  ...patch,
});

// --- the allowlist ----------------------------------------------------------

test('login and code cannot be reached through the sidecar', async (t) => {
  // This matters more out-of-process than it did in: /api/command runs ANY
  // line it is handed, /login included, and the sidecar holds the hub's token.
  // The verb set is not defence in depth here — it is the defence.
  const { sidecar, stub } = await setup(t);

  for (const verb of ['login', 'code', 'auth', 'exec', 'shell']) {
    const r = await sidecar.handle(intent({ verb }));
    assert.equal(r.ok, false, `${verb} must be refused`);
    assert.equal(r.error.code, 'unknown_verb');
  }
  assert.deepEqual(stub.commands, [], 'nothing may have reached fleetwright');
});

test('a raw command string is not a shape the sidecar accepts', async (t) => {
  const { sidecar, stub } = await setup(t);

  for (const msg of [
    '/stop bigjob',
    { command: '/login' },
    { v: 1, kind: 'command', id: 'idem-0000001', line: '/login', issuedAt: Date.now() },
    intent({ verb: 'list', params: { command: '/login' } }),
  ]) {
    const r = await sidecar.handle(msg);
    assert.equal(r.ok, false, `${JSON.stringify(msg)} must be refused`);
  }
  assert.deepEqual(stub.commands, []);
});

test('a session name can never become a flag or a second command', async (t) => {
  const { sidecar, stub } = await setup(t);

  for (const name of ['--dangerous', '--safe', '-x', '--', 'bad;name', 'has space', '$(whoami)', '../escape']) {
    const r = await sidecar.handle(intent({ verb: 'start', params: { name } }));
    assert.equal(r.ok, false, `name ${JSON.stringify(name)} must be refused`);
  }
  assert.deepEqual(stub.commands, []);
});

// --- translation, against the real API --------------------------------------

test('each verb produces the command line fleetwright actually receives', async (t) => {
  const { sidecar, stub } = await setup(t, { sessions: [sessionRecord('bigjob')] });

  await sidecar.handle(intent({ id: 'idem-0000a', verb: 'list' }));
  await sidecar.handle(intent({ id: 'idem-0000b', verb: 'status' }));
  await sidecar.handle(intent({ id: 'idem-0000c', verb: 'status', params: { name: 'bigjob' } }));
  await sidecar.handle(intent({ id: 'idem-0000d', verb: 'start', params: { name: 'api', mode: 'safe' } }));
  await sidecar.handle(intent({ id: 'idem-0000e', verb: 'resume', params: { name: 'bigjob', choice: 'full' } }));
  await sidecar.handle(intent({ id: 'idem-0000f', verb: 'stop', params: { name: 'bigjob' } }));
  await sidecar.handle(intent({ id: 'idem-0000g', verb: 'forget', params: { name: 'bigjob' } }));

  assert.deepEqual(stub.commands, [
    '/list',
    '/status',
    '/status bigjob',
    '/new api --safe',
    '/resume bigjob full',
    '/stop bigjob',
    '/forget bigjob',
  ]);
});

test('the command-line mapping is pinned', () => {
  assert.equal(toCommandLine({ verb: 'start', params: {} }), '/new');
  assert.equal(toCommandLine({ verb: 'start', params: { mode: 'dangerous' } }), '/new --dangerous');
  // A secret rides as a NAME on a --secret flag, like --profile, and never as a
  // value — the value stays on the box. Both flags are single tokens.
  assert.equal(
    toCommandLine({ verb: 'start', params: { name: 'api', profile: 'reviewer', secret: 'github-deploy' } }),
    '/new api --profile=reviewer --secret=github-deploy',
  );
  assert.equal(toCommandLine({ verb: 'resume', params: { name: 'x' } }), '/resume x');
  assert.throws(() => toCommandLine({ verb: 'peek', params: { name: 'x' } }), /no command mapping/);
  assert.throws(() => toCommandLine({ verb: 'health', params: {} }), /no command mapping/);
});

test("a command fleetwright refuses is reported as refused, not as an error", async (t) => {
  const { sidecar } = await setup(t, { onCommand: () => ({ ok: false, text: 'No session named "ghost".' }) });
  const r = await sidecar.handle(intent({ verb: 'stop', params: { name: 'ghost' } }));

  assert.equal(r.ok, false);
  assert.match(r.text, /No session named/);
  assert.equal(r.error, undefined, 'a refusal is not a transport failure');
});

// --- repairing the Remote Control URL ---------------------------------------

test('a URL fleetwright never captured is recovered from the pane', async (t) => {
  // The width-70 case: fleetwright's unguarded matcher found nothing, so the
  // session reads as online and unreachable. This is the whole reason `peek`
  // is on the hub API.
  const { sidecar, warnings } = await setup(t, {
    sessions: [sessionRecord('live', { status: 'running', rcUrl: null })],
    panes: { live: RC_PANE },
    onCommand: () => ({ ok: true, text: 'ok', sessions: [sessionRecord('live', { status: 'running', rcUrl: null })] }),
  });

  const r = await sidecar.handle(intent({ verb: 'status', params: { name: 'live' } }));

  assert.equal(r.sessions[0].rcUrl, RC_URL);
  assert.equal(r.sessions[0].rcUrlRepaired, 'missing');
  assert.match(warnings.join('\n'), /repaired the Remote Control URL/);
});

test('a truncated URL is repaired and flagged as truncated', async (t) => {
  // The width-100 case, and the dangerous one: what fleetwright recorded is
  // well-formed, loads, and goes nowhere.
  const truncated = 'https://claude.ai/code/session_016zf';
  const { sidecar } = await setup(t, {
    panes: { live: RC_PANE },
    onCommand: () => ({
      ok: true,
      text: 'ok',
      sessions: [sessionRecord('live', { status: 'running', rcUrl: truncated })],
    }),
  });

  const r = await sidecar.handle(intent({ verb: 'status', params: { name: 'live' } }));

  assert.equal(r.sessions[0].rcUrl, RC_URL);
  assert.equal(r.sessions[0].rcUrlRepaired, 'truncated');
});

test('a single-session reply hoists the URL to the top level', async (t) => {
  // §7: flat JSON, one round trip per action, because the consumer is a
  // Shortcut as often as it is an app.
  const { sidecar } = await setup(t, {
    panes: { api: RC_PANE },
    onCommand: () => ({ ok: true, text: 'Started "api".', sessions: [sessionRecord('api', { status: 'running' })] }),
  });

  const r = await sidecar.handle(intent({ verb: 'start', params: { name: 'api' } }));

  assert.equal(r.rcUrl, RC_URL);
});

test('a correct recorded URL is left alone and not flagged', async (t) => {
  const { sidecar, warnings } = await setup(t, {
    panes: { live: RC_PANE },
    onCommand: () => ({
      ok: true,
      text: 'ok',
      sessions: [sessionRecord('live', { status: 'running', rcUrl: RC_URL })],
    }),
  });

  const r = await sidecar.handle(intent({ verb: 'list' }));

  assert.equal(r.sessions[0].rcUrl, RC_URL);
  assert.equal(r.sessions[0].rcUrlRepaired, undefined);
  assert.ok(!warnings.join('\n').includes('repaired'));
});

test('a stopped session is not peeked at all', async (t) => {
  // Its pane does not exist; asking would be a guaranteed 404 per session.
  const { sidecar } = await setup(t, {
    panes: {},
    onCommand: () => ({ ok: true, text: 'ok', sessions: [sessionRecord('bigjob', { status: 'stopped' })] }),
  });

  const r = await sidecar.handle(intent({ verb: 'list' }));

  assert.equal(r.sessions[0].rcUrl, null, 'the record had none and there is no pane to read');
  assert.equal(r.sessions[0].rcUrlRepaired, undefined);
});

test('peek on a session that has printed nothing says so, rather than sending blank lines', async (t) => {
  // The pane a phone was shown for this was forty newlines, because
  // `capture-pane` returns every row of the visible region and an idle pane's
  // rows are empty. That string is truthy, so it reached the app as an answer
  // and the app drew it: a card the height of the screen with nothing on it.
  const { sidecar } = await setup(t, { panes: { fresh: '\n'.repeat(40) } });

  const r = await sidecar.handle(intent({ verb: 'peek', params: { name: 'fresh' } }));

  assert.equal(r.ok, true, 'the session is running, so this is not a refusal');
  assert.match(r.text, /printed nothing yet/);
  assert.equal(r.text.trim(), r.text, 'a reply padded with newlines is the bug, wherever it comes from');
});

test('peek still finds the Remote Control URL in a padded pane', async (t) => {
  // Trimming the padding must not cost the thing peek is most often asked for.
  const { sidecar } = await setup(t, { panes: { live: `\n\n${RC_PANE}\n\n\n\n` } });

  const r = await sidecar.handle(intent({ verb: 'peek', params: { name: 'live' } }));

  assert.equal(r.rcUrl, RC_URL);
  assert.equal(r.remoteControl, true);
  assert.equal(r.text, RC_PANE, 'the pane came back wearing its padding');
});

test('a pane that cannot be read does not fail the command that asked', async (t) => {
  // The session list is still the answer even if one pane is unreadable.
  const { sidecar } = await setup(t, {
    panes: {}, // every peek 404s
    onCommand: () => ({
      ok: true,
      text: 'ok',
      sessions: [sessionRecord('live', { status: 'running', rcUrl: RC_URL })],
    }),
  });

  const r = await sidecar.handle(intent({ verb: 'list' }));

  assert.equal(r.ok, true);
  assert.equal(r.sessions[0].rcUrl, RC_URL, 'falls back to what fleetwright recorded');
});

test('several running sessions are all enriched', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  const { sidecar } = await setup(t, {
    panes: Object.fromEntries(names.map((n) => [n, `banner\nhttps://claude.ai/code/session_${n}${'0'.repeat(20)}`])),
    onCommand: () => ({
      ok: true,
      text: 'ok',
      sessions: names.map((n) => sessionRecord(n, { status: 'running', rcUrl: null })),
    }),
  });

  const r = await sidecar.handle(intent({ verb: 'list' }));

  assert.equal(r.sessions.length, 5);
  for (const s of r.sessions) {
    assert.equal(s.rcUrl, `https://claude.ai/code/session_${s.name}${'0'.repeat(20)}`);
  }
});

test('a list reply says what a session is asking, since when, and when it started, as health did', async (t) => {
  // The phones draw sessions from THIS reply, and it carried none of the
  // three: health had the question on every frame, and the list a phone
  // actually read never did, so "Waiting for you" and the answer card keyed
  // on a field that was always absent.
  const trust = readFileSync(new URL('./fixtures/claude-2.1.234-trust.txt', import.meta.url), 'utf8');
  const rec = sessionRecord('ask', { status: 'running', createdAt: 1234 });
  const { sidecar } = await setup(
    t,
    { sessions: [rec], panes: { ask: trust }, onCommand: () => ({ ok: true, text: 'ok', sessions: [rec] }) },
    { watch: true },
  );
  const before = Date.now();
  await sidecar.watcher?.tick();

  const r = await sidecar.handle(intent({ verb: 'list' }));
  const s = r.sessions[0];
  assert.match(String(s.prompt?.question), /trust/i, 'the question, in the host\'s words');
  assert.ok(s.awaitingSince >= before, 'since when, from this box\'s clock');
  assert.equal(s.startedAt, 1234);
});

// --- peek -------------------------------------------------------------------

test('peek returns the pane, the URL and whether Remote Control is up', async (t) => {
  const { sidecar } = await setup(t, { panes: { live: RC_PANE } });
  const r = await sidecar.handle(intent({ verb: 'peek', params: { name: 'live' } }));

  assert.equal(r.ok, true);
  assert.match(r.text, /remote-control is active/);
  assert.equal(r.rcUrl, RC_URL);
  assert.equal(r.remoteControl, true);
});

test('peek of a session that is not running is a clean failure', async (t) => {
  const { sidecar } = await setup(t, { panes: {} });
  const r = await sidecar.handle(intent({ verb: 'peek', params: { name: 'ghost' } }));

  assert.equal(r.ok, false);
  assert.match(r.text, /not running/);
});

test('peek does not go through the command registry', async (t) => {
  const { sidecar, stub } = await setup(t, { panes: { live: 'pane' } });
  await sidecar.handle(intent({ verb: 'peek', params: { name: 'live' } }));
  assert.deepEqual(stub.commands, []);
});

// --- health -----------------------------------------------------------------

test('health reports what the scheduler ranks on', async (t) => {
  const { sidecar } = await setup(t, {
    sessions: [sessionRecord('live', { status: 'running' }), sessionRecord('bigjob')],
    maxSessions: 5,
  });

  const r = await sidecar.handle(intent({ verb: 'health' }));
  const h = r.health;

  assert.equal(r.ok, true);
  assert.equal(h.hostId, 'unabandoned');
  assert.equal(h.hub.reachable, true);
  assert.equal(h.maxSessions, 5);
  assert.equal(h.running, 1);
  assert.equal(h.free, 4);
  // SORTED, since labels became composable. The frame is the union of what the
  // operator set, what the machine derived, and what somebody added from an
  // app, and a union has no natural order — so it gets a stable one rather than
  // a different arrangement depending on which source answered first.
  assert.deepEqual(h.labels, ['debian13', 'gpu']);
  // AND WHICH OF THEM CAN COME OFF. `debian13` and `gpu` are indistinguishable
  // in the list above, and one of them the host will refuse to drop — so a
  // screen that offered Remove on both would have a control that does not work
  // on half the rows, discoverable only by tapping it.
  assert.deepEqual(h.setLabels, []);
  assert.equal(h.loggedIn, true);
  assert.equal(h.loadavg.length, 3);
});

test('health carries how full each running session\'s window is, and nothing about accounts', async (t) => {
  // Read off /api/state as fleetwright published it, and null where it did
  // not: an older hub, a session with no turn yet. The frame never turns "not
  // said" into a number. What each ACCOUNT has left is not here: an account is
  // a person's, not a machine's, and it travels on the Claude row of their
  // connections listing instead.
  const { sidecar } = await setup(t, {
    sessions: [
      sessionRecord('live', { status: 'running', context: { tokens: 248717, model: 'claude-fable-5-1' } }),
      sessionRecord('fresh', { status: 'running', context: null }),
      sessionRecord('bigjob'),
    ],
    facts: { usage: { checkedAt: 1, accounts: [] } },
  });

  const h = (await sidecar.handle(intent({ verb: 'health' }))).health;
  const by = Object.fromEntries(h.sessions.map((/** @type {any} */ s) => [s.name, s]));
  assert.deepEqual(by.live.context, { tokens: 248717, model: 'claude-fable-5-1' });
  assert.equal(by.fresh.context, null);
  assert.equal(by.bigjob.context, null);
  assert.equal(h.usage, undefined, 'not a host fact');

  const older = await setup(t, { sessions: [sessionRecord('live', { status: 'running' })] });
  const o = (await older.sidecar.handle(intent({ verb: 'health' }))).health;
  assert.equal(o.sessions[0].context, null, 'a hub that does not publish it');
});

test('health names the sessions this host can resume', async (t) => {
  // Resume is pinned: claude-<name> is a host-local volume, so a /resume must
  // land on the box holding it rather than being round-robined.
  const { sidecar } = await setup(t, {
    sessions: [
      sessionRecord('live', { status: 'running' }),
      sessionRecord('bigjob'),
      sessionRecord('never-started', { uuid: null }),
    ],
  });

  const r = await sidecar.handle(intent({ verb: 'health' }));

  assert.deepEqual(r.health.resumable, ['bigjob'], 'a session with no uuid is not resumable');
});

test('an unreachable hub reports capacity as null, never zero', async (t) => {
  // §3: `unknown` is a state with a reason, never a default that reads as
  // benign. A scheduler seeing 0 free slots skips this host quietly; one
  // seeing null can say why.
  const stub = await startStubHub();
  const baseUrl = stub.baseUrl;
  await stub.close();

  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl, readTimeoutMs: 500 }),
    transport: /** @type {any} */ (fakeTransport()),
    hostId: 'unabandoned',
  });

  const r = await sidecar.handle(intent({ verb: 'health' }));
  const h = r.health;

  assert.equal(r.ok, true, 'the sidecar is alive even when the hub is not');
  assert.equal(h.hub.reachable, false);
  assert.ok(h.hub.reason, 'an unknown state must carry a reason');
  assert.equal(h.free, null);
  assert.equal(h.running, null);
  assert.equal(h.maxSessions, null);
  assert.notEqual(h.free, 0);
});

test('a box that cannot answer because it is overloaded says so in numbers, and a Mac says what that usually is', async () => {
  // A 3-core macOS runner booting the iPhone Duo reported "session manager
  // unreachable: GET /api/state: The operation was aborted due to timeout"
  // for six minutes at a load of 519, and the reader went looking for a
  // broken service. The load was the whole story and the sidecar had it.
  const stub = await startStubHub();
  const baseUrl = stub.baseUrl;
  await stub.close();
  /** @param {{ load: number, platform: string }} box */
  const frameOn = async ({ load, platform }) => {
    const sidecar = new Sidecar({
      hub: new HubClient({ baseUrl, readTimeoutMs: 500 }),
      transport: /** @type {any} */ (fakeTransport()),
      machine: { loadavg: () => [load, load / 2, load / 4], cpus: () => 3, platform },
    });
    const r = await sidecar.handle(intent({ verb: 'health' }));
    return r.health;
  };

  const mac = await frameOn({ load: 519.2, platform: 'darwin' });
  assert.equal(mac.hub.reachable, false);
  assert.equal(mac.cpus, 3, 'the frame says how many cores the load is on');
  assert.deepEqual(mac.loadavg, [519.2, 259.6, 129.8]);
  assert.match(mac.hub.reason, /^GET \/api\/state: .* — overloaded: 1-minute load 519 on 3 cores/);
  assert.match(mac.hub.reason, /on a Mac that is what a simulator boot looks like, four to six minutes/);

  // A Linux box at the same load is overloaded and says so, and says nothing
  // about simulators, because that is not what it usually is there.
  const linux = await frameOn({ load: 519.2, platform: 'linux' });
  assert.match(linux.hub.reason, /overloaded: 1-minute load 519 on 3 cores$/);

  // Below four per core the hub's own words stand alone: a busy box that
  // answers is not the fault this sentence is for.
  const fine = await frameOn({ load: 11.9, platform: 'darwin' });
  assert.doesNotMatch(fine.hub.reason, /overloaded/);
  assert.equal(fine.cpus, 3);
});

test('an unreachable hub is a retryable failure code on ordinary verbs', async (t) => {
  const stub = await startStubHub();
  const baseUrl = stub.baseUrl;
  await stub.close();

  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl, commandTimeoutMs: 500, readTimeoutMs: 500 }),
    transport: /** @type {any} */ (fakeTransport()),
  });

  const r = await sidecar.handle(intent({ verb: 'stop', params: { name: 'bigjob' } }));

  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'hub_unreachable');
  assert.match(r.text, /not answering/);
});

test('a rejected hub token is reported distinctly from an unreachable hub', async (t) => {
  const stub = await startStubHub({ token: 'the-real-token-16ch' });
  t.after(() => stub.close());
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: 'wrong' }),
    transport: /** @type {any} */ (fakeTransport()),
  });

  const r = await sidecar.handle(intent({ verb: 'list' }));

  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'hub_unauthorised');
});

// --- idempotency ------------------------------------------------------------

test('a replayed mutating intent is answered from cache, not run twice', async (t) => {
  const { sidecar, stub } = await setup(t);
  const msg = intent({ id: 'idem-start-99', verb: 'start', params: { name: 'api' } });

  const first = await sidecar.handle(msg);
  const second = await sidecar.handle(msg);

  assert.deepEqual(stub.commands, ['/new api'], 'fleetwright must see it exactly once');
  assert.equal(first.text, second.text);
  assert.equal(second.replayed, true);
  assert.ok(!first.replayed);
});

test('a retry landing while the first attempt is in flight waits for it', async (t) => {
  // Which is exactly when a retry lands. Caching the promise rather than the
  // result is what makes this hold.
  let release = () => {};
  const gate = new Promise((r) => (release = () => r(null)));
  const stub = await startStubHub();
  t.after(() => stub.close());

  const hub = new HubClient({ baseUrl: stub.baseUrl });
  const realCommand = hub.command.bind(hub);
  hub.command = async (/** @type {string} */ line) => {
    await gate;
    return realCommand(line);
  };
  const sidecar = new Sidecar({ hub, transport: /** @type {any} */ (fakeTransport()) });

  const msg = intent({ id: 'idem-race-001', verb: 'start', params: { name: 'api' } });
  const both = Promise.all([sidecar.handle(msg), sidecar.handle(msg)]);
  release();
  const [a, b] = await both;

  assert.deepEqual(stub.commands, ['/new api']);
  assert.equal(a.text, b.text);
});

test('read-only verbs are not cached — a repeated /list is a fresh read', async (t) => {
  const { sidecar, stub } = await setup(t);
  const msg = intent({ id: 'idem-list-001', verb: 'list' });

  await sidecar.handle(msg);
  const second = await sidecar.handle(msg);

  assert.deepEqual(stub.commands, ['/list', '/list'], 'a stale session list is worse than a re-read');
  assert.ok(!second.replayed);
});

test('different ids for the same action both run', async (t) => {
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ id: 'idem-stop-a01', verb: 'stop', params: { name: 'bigjob' } }));
  await sidecar.handle(intent({ id: 'idem-stop-b02', verb: 'stop', params: { name: 'bigjob' } }));
  assert.equal(stub.commands.length, 2);
});

test('the freshness window must be shorter than the replay cache remembers', async (t) => {
  // Otherwise there is a band — older than the cache, younger than the skew
  // limit — where a replayed `start` passes the freshness check against a cache
  // that has already forgotten it, and runs a second time. That is the exact
  // failure the idempotency key exists to prevent, reintroduced by two
  // constants drifting apart.
  const stub = await startStubHub();
  t.after(() => stub.close());
  const hub = new HubClient({ baseUrl: stub.baseUrl });

  assert.throws(
    () => new Sidecar({ hub, transport: /** @type {any} */ (fakeTransport()), maxSkewMs: REPLAY_TTL_MS }),
    /must be less than the replay cache TTL/,
  );
  assert.throws(
    () => new Sidecar({ hub, transport: /** @type {any} */ (fakeTransport()), maxSkewMs: REPLAY_TTL_MS + 1 }),
    /must be less than the replay cache TTL/,
  );
});

test('an intent older than the freshness window is refused', async (t) => {
  const { sidecar, stub } = await setup(t, {}, { maxSkewMs: 30_000 });

  const r = await sidecar.handle(intent({ verb: 'stop', params: { name: 'bigjob' }, issuedAt: Date.now() - 120_000 }));

  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'stale');
  assert.deepEqual(stub.commands, []);
});

// --- transport contract -----------------------------------------------------

test('the sidecar refuses to start without a pinned coordinator origin', async (t) => {
  const { sidecar } = await setup(t, {}, { origin: '' });
  await assert.rejects(() => sidecar.start(), /pinned coordinator origin/);
});

test('a message delivered by the transport is answered on the transport', async (t) => {
  const { sidecar, transport } = await setup(t);
  await sidecar.start();
  assert.equal(transport.started, true);

  await transport.deliver(intent({ id: 'idem-list-002', verb: 'list' }));

  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].id, 'idem-list-002');
  assert.equal(transport.sent[0].kind, 'reply');
  assert.equal(transport.sent[0].ok, true);

  await sidecar.stop();
  assert.equal(transport.started, false);
});

test('health is PUSHED on start, so the coordinator never has to ask', async (t) => {
  // A coordinator that polls needs a timer per host, and in a Worker that means
  // a Durable Object alarm — far too coarse for a heartbeat. The host knows its
  // own state, so it volunteers it.
  const { sidecar, transport } = await setup(t, {}, { healthIntervalMs: 50 });
  await sidecar.start();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !transport.sent.some((m) => m.kind === 'health')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await sidecar.stop();

  const health = transport.sent.find((m) => m.kind === 'health');
  assert.ok(health, 'health must arrive without being asked for');
  assert.equal(health.hostId, 'unabandoned');
  assert.equal(health.health.maxSessions, 5);
});

test('an event is sent as its own kind, not as a reply', async (t) => {
  const { sidecar, transport } = await setup(t);
  await sidecar.start();

  sidecar.emitEvent({ event: 'session.awaiting-input', name: 'bigjob', text: 'waiting' });

  const event = transport.sent.find((m) => m.kind === 'event');
  assert.ok(event, 'events must be distinguishable from replies');
  assert.equal(event.event, 'session.awaiting-input');
  assert.equal(event.name, 'bigjob');
  assert.equal(event.hostId, 'unabandoned');
});

test('a refused intent still gets a reply, correlated by id', async (t) => {
  // A coordinator that gets no answer cannot tell a refused intent from a dead
  // host, and "dead host" is the one it will retry.
  const { sidecar, transport } = await setup(t);
  await sidecar.start();

  await transport.deliver(intent({ id: 'idem-bad-0001', verb: 'exec' }));

  assert.equal(transport.sent[0].id, 'idem-bad-0001');
  assert.equal(transport.sent[0].ok, false);
  assert.equal(transport.sent[0].error.code, 'unknown_verb');
});

test('an envelope too broken to correlate is answered with a null id', async (t) => {
  const { sidecar } = await setup(t);
  const r = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: 'x', verb: 'list', issuedAt: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.id, null);
});

test('stopping the sidecar leaves fleetwright and its sessions alone', async (t) => {
  const { sidecar, stub } = await setup(t);
  await sidecar.start();
  await sidecar.stop();
  assert.deepEqual(stub.commands, [], 'no /stop is issued on shutdown');
});

// --- labels -----------------------------------------------------------------

test('labels translate to one command that cannot become two', async (t) => {
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ verb: 'labels', id: 'idem-lab-0001' }));
  await sidecar.handle(intent({ verb: 'labels', params: { add: 'gpu' }, id: 'idem-lab-0002' }));
  await sidecar.handle(intent({ verb: 'labels', params: { remove: 'gpu' }, id: 'idem-lab-0003' }));
  assert.deepEqual(stub.commands, ['/labels', '/labels +gpu', '/labels -gpu']);
});

test('what the box is already labelled travels beside the command', async (t) => {
  // FLEETWRIGHT_LABELS is in the SIDECAR's environment and nothing in fleetwright
  // can read it. Without this, `/labels -gpu` answers "this box does not have
  // that" about a label the app is displaying.
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ verb: 'labels', params: { remove: 'gpu' }, id: 'idem-lab-0004' }));
  assert.equal(stub.bodies.at(-1).hostLabels, 'gpu,debian13');
});

test('a reboot carries the name this box has in the fleet, which only the sidecar can read', async (t) => {
  // The last step of a reboot is that name typed back, and the hub held only
  // the kernel's: the name the coordinator assigned is in the sidecar's own
  // 0700 state directory. A box called RPI-7550-ARM refused every reboot its
  // phone confirmed as rpi-7550. commands.js /reboot reads it from here.
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ verb: 'reboot', id: 'idem-boot-0001' }));
  assert.equal(stub.commands.at(-1), '/reboot');
  assert.equal(stub.bodies.at(-1).fleetName, 'unabandoned');
  await sidecar.handle(intent({ verb: 'list', id: 'idem-boot-0002' }));
  assert.equal(stub.bodies.at(-1).fleetName, undefined, 'and nothing else does');
});

test('only the labels verb carries them, so nothing else grows a field', async (t) => {
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ verb: 'list', id: 'idem-lab-0005' }));
  assert.equal(stub.bodies.at(-1).hostLabels, undefined);
});

test('health says which service logs this box can read, and asks the box once', async (t) => {
  // A phone draws a list of machines and cannot run `systemctl cat` per row.
  // Without this it would offer three log buttons on every box, and on most of
  // them the coordinator one answers "no log entries" — which reads as a broken
  // service rather than an absent one. The chat surface already filters on
  // unitInstalled; this is the same answer, carried with health.
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const nodePath = await import('node:path');
  const dir = mkdtempSync(nodePath.join(tmpdir(), 'sidecar-logs-'));
  const calls = nodePath.join(dir, 'calls');
  const systemctl = nodePath.join(dir, 'systemctl');
  // `cat` succeeds for both units this box has. (It used to fail for a third,
  // the coordinator's, which no box has any more — docs/auth-and-join.md.)
  writeFileSync(
    systemctl,
    `#!/bin/sh\necho "$2" >> ${calls}\nexit 0\n`,
  );
  chmodSync(systemctl, 0o755);
  const { sidecar } = await setup(t, {}, { hubConfig: /** @type {any} */ ({ stateDir: dir, systemctlBin: systemctl }) });

  const first = await sidecar.handle(intent({ verb: 'health', id: 'idem-logs-0001' }));
  assert.deepEqual(first.health.logs, ['hub', 'sidecar']);

  // ASKED ONCE. A unit comes and goes with an install, which restarts this
  // process; a spawn per unit every fifteen seconds would be paying for a fact
  // that cannot change underneath it.
  await sidecar.handle(intent({ verb: 'health', id: 'idem-logs-0002' }));
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 2, 'systemctl was asked again');

  // A PROXMOX VE IMAGE BUILD THAT STOPPED, on a box that holds no cluster
  // yet because that very setup failed: what it printed is kept here, and
  // `boot` is listed so a phone offers the page that shows it. Before, the
  // page was offered only to a box holding a cluster, and `logs boot` here
  // said this box had made no machine.
  const { BootConsoles } = await import('../src/fleet/host/pve-console.js');
  const any = /** @type {any} */ (sidecar);
  const consoles = any.pools?.pve?.consoles ?? (any.spareConsoles = new BootConsoles());
  consoles.keepBuild('fleetwright-debian-13-build', { address: '10.0.0.5', owner: 'eli@example.com', lines: ['E: Unable to locate package fleetwright'], why: 'The image’s build stopped inside VM 9001.' });
  const kept = await sidecar.handle(intent({ verb: 'health', id: 'idem-logs-0003' }));
  assert.deepEqual(kept.health.logs, ['hub', 'sidecar', 'boot']);
  const boot = await sidecar.handle(intent({ verb: 'logs', id: 'idem-logs-0004', params: { service: 'boot' } }));
  assert.match(boot.text, /fleetwright-debian-13-build {2}on 10\.0\.0\.5, made just now, an image build that stopped, 1 line/);
});

test('a host with no hub config does not guess which logs it has', async (t) => {
  // NULL IS CANNOT TELL. The verb still answers on such a box; the frame just
  // does not claim to know which of the three will say something.
  const { sidecar } = await setup(t);
  const r = await sidecar.handle(intent({ verb: 'health' }));
  assert.equal(r.health.logs, null);
});

test('the health frame says how much a box puts into every session, in three states', async (t) => {
  // A NUMBER, NOT A FLAG. House rules cost their size on every turn of every
  // session, so the size is the only fact a person deciding about them needs.
  // And three states, because two of them look alike and are not: "no rules
  // file" and "a rules file that is being ignored" both mean a session gets
  // nothing, and only one of them is a fault somebody should see.
  //
  // FLEETWRIGHT'S ANSWER, CARRIED. The sidecar used to stat the file itself,
  // which only worked while the two ran as one user; now the number is what
  // /api/state says, read on every frame, and the three states are its.
  const { sidecar, stub } = await setup(t, { facts: { houseRules: null } });

  const none = await sidecar.handle(intent({ verb: 'health', id: 'idem-rules-0001' }));
  assert.equal(none.health.houseRules, null, 'no file at all is the normal case, and null');

  stub.setFacts({ houseRules: '# Here\n\nSmall commits.\n'.length });
  const some = await sidecar.handle(intent({ verb: 'health', id: 'idem-rules-0002' }));
  assert.equal(some.health.houseRules, '# Here\n\nSmall commits.\n'.length, 'edited, and the next frame says so');

  stub.setFacts({ houseRules: 0 });
  const refused = await sidecar.handle(intent({ verb: 'health', id: 'idem-rules-0003' }));
  assert.equal(refused.health.houseRules, 0, 'a file that is present and unusable is 0, not null');
});

test('the frame carries what a box runs and what its disk holds, side by side', async (t) => {
  // Two numbers or none. A phone with only `head` can say what a box runs; a
  // phone with both can say the box is waiting on a restart, which is the
  // sentence a fleet needed and did not have.
  const { sidecar } = await setup(t, {}, {
    version: () => ({ head: 'main-88', branch: null, installed: 'main-102', helper: 'stale' }),
  });
  const r = await sidecar.handle(intent({ verb: 'health' }));
  assert.equal(r.health.version.head, 'main-88');
  assert.equal(r.health.version.installed, 'main-102');
  // AND WHETHER ROOT'S HALF IS THIS RELEASE'S. The third thing a fleet could
  // not see from a phone: a box whose update helper the installer never
  // refreshed takes every update and refreshes nothing root owns, and said so
  // only in a journal. Carried beside `installed` because it is the same
  // family of fact — what this box would run, and what root would do about it.
  assert.equal(r.health.version.helper, 'stale');
});

test('a fleetwright that does not publish the facts leaves them null, never defaulted', async (t) => {
  // NULL IS CANNOT TELL. A stub with none of the fields is a fleetwright from
  // before it published them, and the frame must not say "stable", "minimal"
  // or "no rules" about a box it was not told about.
  const { sidecar } = await setup(t, { sessions: [{ name: 'old', status: 'running', createdAt: 1 }] });
  const r = await sidecar.handle(intent({ verb: 'health' }));
  assert.equal(r.health.houseRules, null);
  // What its sessions can reach: Unknown on every phone, never open.
  assert.deepEqual([r.health.egress, r.health.egressSource, r.health.egressWhy, r.health.sessions[0].egress], [null, null, null, null]);
  assert.equal(r.health.channel, null);
  assert.equal(r.health.channelPinned, null);
  assert.equal(r.health.sandbox, null);
  // Not false: the coordinator reads null as cannot tell (hosts.js runsSessionsFor).
  assert.equal(r.health.sandboxed, null);
  assert.deepEqual(r.health.setLabels, []);
  assert.deepEqual(r.health.labels, ['debian13', 'gpu'], 'the labels this process was given still go out');
});

test('the facts fleetwright publishes ride the frame in the shape the apps read', async (t) => {
  const facts = {
    labels: { auto: ['amd64', 'linux', 'browser'], set: ['noisy'] },
    channel: 'rolling',
    channelPinned: false,
    sandbox: { variant: 'browser', image: 'ghcr.io/x/fleetwright-session:web', pinned: false },
    sandboxed: true,
    houseRules: 42,
    egress: 'open',
    egressSource: 'env',
    egressWhy: 'args',
  };
  const { sidecar } = await setup(t, { facts, sessions: [{ name: 'api', status: 'running', createdAt: 1, egress: 'allowlist' }] });
  const r = await sidecar.handle(intent({ verb: 'health' }));
  assert.deepEqual([r.health.egress, r.health.egressSource, r.health.egressWhy], ['open', 'env', 'args']);
  // A session keeps what it was launched with, which can differ from the box's now.
  assert.equal(r.health.sessions[0].egress, 'allowlist');
  assert.equal(r.health.channel, 'rolling');
  assert.equal(r.health.channelPinned, false);
  assert.deepEqual(r.health.sandbox, facts.sandbox);
  assert.equal(r.health.sandboxed, true);
  assert.equal(r.health.houseRules, 42);
  // Three sources, one list: given, derived, set. And the removable ones
  // named apart, so a screen offers Remove on exactly those.
  assert.deepEqual(r.health.labels, ['amd64', 'browser', 'debian13', 'gpu', 'linux', 'noisy']);
  assert.deepEqual(r.health.setLabels, ['noisy']);
});

test('a fact of the wrong shape is dropped rather than forwarded', async (t) => {
  // The one place the sidecar takes another process's word for what the
  // frame will say. A string where a number belongs is not "cannot tell" in
  // a different font; it is refused.
  const { sidecar } = await setup(t, {
    facts: { labels: { auto: 'amd64', set: [] }, channel: 'nightly', channelPinned: 'yes', sandbox: { variant: 1 }, sandboxed: 'yes', houseRules: '42', egress: 'list', egressSource: 1, egressWhy: 'because' },
    sessions: [{ name: 'api', status: 'running', createdAt: 1, egress: 'limited' }],
  });
  const r = await sidecar.handle(intent({ verb: 'health' }));
  assert.deepEqual([r.health.egress, r.health.egressSource, r.health.egressWhy, r.health.sessions[0].egress], [null, null, null, null]);
  assert.equal(r.health.channel, null);
  assert.equal(r.health.channelPinned, null);
  assert.equal(r.health.sandbox, null);
  assert.equal(r.health.sandboxed, null);
  assert.equal(r.health.houseRules, null);
  assert.deepEqual(r.health.labels, ['debian13', 'gpu']);
});

test('why a box does not contain a session rides the frame beside the false, and only there', async (t) => {
  // The coordinator names the way on from it (scheduler.js NOT_CONTAINED),
  // so the code is carried as the hub said it. Beside `true` or cannot tell
  // it is a reason for nothing, and prose is not a code.
  const { sidecar, stub } = await setup(t, { facts: { sandboxed: false, sandboxedWhy: 'userns_root' } });
  const frame = async (/** @type {string} */ id) => (await sidecar.handle(intent({ verb: 'health', id }))).health;
  assert.equal((await frame('idem-why-0001')).sandboxedWhy, 'userns_root');
  stub.setFacts({ sandboxed: true, sandboxedWhy: 'userns_root' });
  assert.equal((await frame('idem-why-0002')).sandboxedWhy, null, 'beside true');
  stub.setFacts({ sandboxed: false, sandboxedWhy: 'Turn the sandbox on.' });
  // A sentence is not a code, and not a hub from before the field either:
  // null would read as `off` and be told "turn its sandbox on".
  assert.equal((await frame('idem-why-0003')).sandboxedWhy, 'unreadable', 'a sentence is not a code');
  stub.setFacts({ sandboxed: false, sandboxedWhy: undefined });
  assert.equal((await frame('idem-why-0004')).sandboxedWhy, null, 'a hub from before it');

  // The reasons after the first ride with it, whole: an entry dropped would
  // leave a list read as complete, and a refusal naming too few fixes. One
  // that is not a code is carried as a code nobody knows instead.
  stub.setFacts({ sandboxed: false, sandboxedWhy: 'off', sandboxedAlso: ['userns_root', 'userns_docker'] });
  assert.deepEqual((await frame('idem-why-0005')).sandboxedAlso, ['userns_root', 'userns_docker']);
  stub.setFacts({ sandboxed: false, sandboxedWhy: 'off', sandboxedAlso: ['userns_root', 'Run it as a user.'] });
  assert.deepEqual((await frame('idem-why-0006')).sandboxedAlso, ['userns_root', 'unreadable'], 'prose is not a code');
  stub.setFacts({ sandboxed: false, sandboxedWhy: 'off', sandboxedAlso: Array(9).fill('off') });
  assert.deepEqual((await frame('idem-why-0007')).sandboxedAlso, ['unreadable'], 'more than a hub sends');
  stub.setFacts({ sandboxed: false, sandboxedWhy: 'userns_root' });
  assert.deepEqual((await frame('idem-why-0008')).sandboxedAlso, [], 'a hub that gives one');
  stub.setFacts({ sandboxed: true, sandboxedWhy: null, sandboxedAlso: ['userns_root'] });
  assert.deepEqual((await frame('idem-why-0009')).sandboxedAlso, [], 'beside true');
});

test('a label added from an app reaches the scheduler without a restart', async (t) => {
  // Health goes out every fifteen seconds and the coordinator filters and ranks
  // on the last frame it received. A list frozen at construction would mean a
  // label added from a phone arrived at the next service restart — which is the
  // whole failure this verb exists to remove. The list is read off fleetwright
  // on every frame, and the getter answers with what the last frame said.
  const { sidecar, stub } = await setup(t, { facts: { labels: { auto: [], set: [] } } });

  await sidecar.handle(intent({ verb: 'health', id: 'idem-labels-0001' }));
  assert.deepEqual(sidecar.labels, ['debian13', 'gpu']);
  stub.setFacts({ labels: { auto: [], set: ['noisy'] } });
  const r = await sidecar.handle(intent({ verb: 'health', id: 'idem-labels-0002' }));
  assert.deepEqual(r.health.labels, ['debian13', 'gpu', 'noisy']);
  assert.deepEqual(sidecar.labels, ['debian13', 'gpu', 'noisy']);
});

test('an update that landed after this process started makes it exit, once', async (t) => {
  // The sidecar used to watch the restart marker in fleetwright's state
  // directory, which it cannot read since it has its own account (#270): a
  // checkout box's sidecar ran old code until somebody restarted it by hand.
  // Now fleetwright says when the updater last asked, and the sidecar compares
  // that with its own start.
  const startedAt = 1_000_000;
  /** @type {number[]} */
  const exits = [];
  const { sidecar, stub } = await setup(t, { facts: { restartRequestedAt: startedAt - 1 } }, {
    startedAt,
    onRestartRequested: (/** @type {number} */ at) => exits.push(at),
  });
  await sidecar.handle(intent({ verb: 'health', id: 'idem-restart-0001' }));
  assert.deepEqual(exits, [], 'a marker from before we started is the one that restarted us — not again');

  stub.setFacts({ restartRequestedAt: 'soon' });
  await sidecar.handle(intent({ verb: 'health', id: 'idem-restart-0002' }));
  assert.deepEqual(exits, [], 'not a time is not a request');

  stub.setFacts({ restartRequestedAt: startedAt + 5 });
  await sidecar.handle(intent({ verb: 'health', id: 'idem-restart-0003' }));
  await sidecar.handle(intent({ verb: 'health', id: 'idem-restart-0004' }));
  assert.deepEqual(exits, [startedAt + 5], 'asked once, however many frames follow');
});

test('the entrypoint exits for new code on fleetwright\'s word, not by watching its files', async () => {
  const { readFileSync } = await import('node:fs');
  const bin = readFileSync(new URL('../bin/fleetwright-sidecar', import.meta.url), 'utf8');
  assert.match(bin, /onRestartRequested: \(\) => process\.exit\(0\)/);
  assert.doesNotMatch(bin, /watchForRestart/, 'the file watcher reads a directory the sidecar cannot');
});

test('while fleetwright is unreachable the frame keeps the last labels and drops the live fields', async (t) => {
  // The scheduler filters on labels, and a box whose hub is restarting still
  // has them; the fields that need a live answer — sessions, channel, the
  // variant — are null, which is cannot tell and not "none".
  const { sidecar, stub } = await setup(t, { facts: { labels: { auto: ['arm64'], set: ['noisy'] }, channel: 'rolling' } });
  await sidecar.handle(intent({ verb: 'health', id: 'idem-down-0001' }));
  await stub.close();
  const r = await sidecar.handle(intent({ verb: 'health', id: 'idem-down-0002' }));
  assert.equal(r.health.hub.reachable, false);
  assert.deepEqual(r.health.labels, ['arm64', 'debian13', 'gpu', 'noisy']);
  assert.equal(r.health.sessions, null);
  assert.equal(r.health.channel, undefined, 'the live block is not sent when there is nothing live to say');
});

// --- the config frame's journal line -------------------------------------------

test('the keys the coordinator supplied are logged when they change, not on every frame', async (t) => {
  // SEEN ON A BOX: "sidecar: coordinator supplied githubClientSecret,
  // cloudflareClientSecret" four times a minute, forever, which is what the
  // journal was made of when somebody opened it to see whether the vault had
  // handed the box a credential. The frame arrives on every connect and every
  // fifteen seconds; what it says only changes when a secret is rotated.
  const infos = /** @type {string[]} */ ([]);
  const { sidecar } = await setup(t, {}, {
    logger: { debug() {}, info: (/** @type {any[]} */ ...m) => infos.push(m.join(' ')), warn() {}, error() {} },
  });
  const supplied = () => infos.filter((l) => l.startsWith('sidecar: coordinator supplied'));
  const frame = (/** @type {Record<string, string>} */ values) => ({ v: PROTOCOL_VERSION, kind: 'config', values });

  await sidecar.handle(frame({ githubClientSecret: 'shh-1' }));
  await sidecar.handle(frame({ githubClientSecret: 'shh-1' }));
  await sidecar.handle(frame({ githubClientSecret: 'shh-1' }));
  assert.deepEqual(supplied(), ['sidecar: coordinator supplied githubClientSecret'], 'once for three identical frames');

  // A new key, beside an unchanged one: only the new key is named.
  await sidecar.handle(frame({ githubClientSecret: 'shh-1', cloudflareClientSecret: 'cf-1' }));
  assert.equal(supplied().at(-1), 'sidecar: coordinator supplied cloudflareClientSecret');

  // A rotated value is news again, and the value itself is never in the line.
  await sidecar.handle(frame({ githubClientSecret: 'shh-2', cloudflareClientSecret: 'cf-1' }));
  assert.equal(supplied().length, 3);
  assert.equal(supplied().at(-1), 'sidecar: coordinator supplied githubClientSecret');
  assert.equal(infos.some((l) => l.includes('shh-') || l.includes('cf-1')), false);
  assert.equal(sidecar.config.get('githubClientSecret'), 'shh-2', 'the value is held either way');
});

// --- whose runner repository -------------------------------------------------

test('a dispatch goes to the repository the coordinator named for this person', async (t) => {
  // v6: somebody who set their own runner repository gets their runners from
  // it. The fleet's repository, off the config frame, is what everybody else
  // gets — and falling back to it for this person would start a machine
  // somewhere they did not choose.
  const { sidecar, stub } = await setup(t);
  sidecar.config.set('runnerRepo', 'fleet/runners');
  await sidecar.handle(intent({ verb: 'provision', params: { platform: 'linux', repo: 'eli/runners' }, id: 'idem-rr-0001' }));
  assert.equal(stub.bodies.at(-1).runnerRepo, 'eli/runners');
  assert.equal(stub.commands.at(-1), '/provision linux');

  await sidecar.handle(intent({ verb: 'provision', params: { platform: 'linux' }, id: 'idem-rr-0002' }));
  assert.equal(stub.bodies.at(-1).runnerRepo, 'fleet/runners');
});

test('checking a repository is one command naming it, and nothing else', async (t) => {
  const { sidecar, stub } = await setup(t);
  await sidecar.handle(intent({ verb: 'runnerrepo', params: { repo: 'eli/runners' }, id: 'idem-rr-0003' }));
  assert.equal(stub.commands.at(-1), '/runnerrepo eli/runners');
});

// --- adding a hypervisor --------------------------------------------------------

test('adding a hypervisor is answered here and never reaches the hub', async (t) => {
  // The setup key is signed with this process's key and the sealed sign-in is
  // opened with a key in this process's memory, so neither may ever become a
  // command line. See src/fleet/host/xo-setup.js and docs/hypervisors.md.
  const keys = await generateKeyPair();
  const { sidecar, stub } = await setup(t, {}, {
    vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) },
    xoStateDir: mkdtempSync(path.join(os.tmpdir(), 'sidecar-xo-')),
  });
  const pin = 'a'.repeat(64);

  const probed = await sidecar.handle(intent({ verb: 'xoprobe', params: { address: '127.0.0.1:1' }, actor: 'eli@example.com' }));
  assert.equal(probed.ok, true);
  assert.equal(probed.xoprobe.reachable, false);
  assert.equal('text' in probed.xoprobe, false, 'the sentence is the reply’s, not the probe’s');

  const begun = await sidecar.handle(intent({ id: 'idem-0000002', verb: 'xosetup', params: { phase: 'begin', address: 'xo.lan', pin }, actor: 'eli@example.com' }));
  assert.equal(begun.ok, true, begun.text);
  const { job, key, keySig, hostKey } = begun.xosetup;
  assert.equal(await verify(hostKey, keySig, signingInput('xosetup-key', { address: 'xo.lan', job, key, pin })), true);

  // Somebody else asking after the job is told the same as for no job at all.
  const theirs = await sidecar.handle(intent({ id: 'idem-0000003', verb: 'xosetup', params: { phase: 'status', job }, actor: 'sam@example.com' }));
  assert.equal(theirs.ok, false);

  assert.deepEqual(stub.commands, [], 'nothing reached fleetwright');
});

test('a machine needs nowhere to keep a hypervisor token, because it keeps none', async (t) => {
  // The first version refused here without a state directory, because the
  // token was written to it. The token now goes back to the phone sealed, so
  // a state directory is only where an old copy is looked for.
  const keys = await generateKeyPair();
  const { sidecar } = await setup(t, {}, { vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) } });
  const r = await sidecar.handle(intent({ verb: 'xosetup', params: { phase: 'begin', address: 'xo.lan', pin: 'a'.repeat(64) }, actor: 'eli@example.com' }));
  assert.equal(r.ok, true, r.text);
});

// --- machines from a hypervisor ----------------------------------------------

test('a machine on a hypervisor is made by this process for the person asking, and never becomes a command line', async (t) => {
  /** @type {any[]} */
  const asked = [];
  const xoPools = /** @type {any} */ ({
    held: new Map([['eli@example.com xo.lan', {}]]),
    report: () => [],
    make: async (/** @type {any} */ ask) => {
      asked.push(ask);
      return { ok: true, vm: 'vm-uuid', text: 'Making vm-111111111111 from Fleetwright Debian 13.' };
    },
    refresh: async () => {},
  });
  const { sidecar, stub } = await setup(t, {}, { xoPools });
  const ticket = `fwt_${'1'.repeat(12)}_${'2'.repeat(48)}`;
  const r = await sidecar.handle(intent({ verb: 'provision', actor: 'Eli@Example.com', params: { platform: 'vm', template: '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', ticket, minutes: 30, network: '5d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', group: '6d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c' } }));
  assert.equal(r.ok, true, r.text);
  assert.equal(r.vm, 'vm-uuid');
  assert.deepEqual(asked, [{ owner: 'eli@example.com', template: '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', ticket, minutes: 30, network: '5d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', group: '6d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', lab: false, coordinatorUrl: 'https://coord.example.workers.dev' }]);
  // A LAB is the same machine, asked of the same place, in a lab: never a runner's dispatch.
  const lab = await sidecar.handle(intent({ id: 'idem-0000002', verb: 'provision', actor: 'Eli@Example.com', params: { platform: 'lab', template: '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c', ticket, network: '5d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c' } }));
  assert.equal(lab.ok, true, lab.text);
  assert.deepEqual([asked[1].lab, asked[1].network], [true, '5d1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c']);
  assert.equal(stub.commands.length, 0, 'the ticket never reached the hub');
});

test('working a machine on a hypervisor is this process’s too, for the person asking, and its answer goes back as given', async (t) => {
  /** @type {any[]} */
  const asked = [];
  const xoPools = /** @type {any} */ ({
    held: new Map([['eli@example.com xo.lan', {}]]),
    report: () => [],
    control: async (/** @type {any} */ ask) => {
      asked.push(ask);
      return { ok: false, notHere: true, text: 'vm-111111111111 is not on any of your pools this machine manages.' };
    },
    refresh: async () => {},
  });
  const { sidecar, stub } = await setup(t, {}, { xoPools });
  const r = await sidecar.handle(intent({ verb: 'vmctl', actor: 'Eli@Example.com', params: { name: 'vm-111111111111', action: 'resize', cpus: 4 } }));
  assert.deepEqual(asked, [{ owner: 'eli@example.com', name: 'vm-111111111111', action: 'resize', minutes: null, cpus: 4, memory: null }]);
  assert.equal(r.ok, false);
  assert.equal(r.notHere, true, 'so the coordinator asks the next box');
  assert.equal(stub.commands.length, 0);
});

test('a pool’s page from away is this process’s too: read and worked for the person asking, the sealed answer going back as given', async (t) => {
  /** @type {any[]} */
  const asked = [];
  const sealed = { epk: 'e', iv: 'i', ct: 'c' };
  const xoPools = /** @type {any} */ ({
    held: new Map([['eli@example.com xo.lan', {}]]),
    report: () => [],
    look: async (/** @type {any} */ ask) => (asked.push(['look', ask]), { ok: true, text: 'Read xo.lan through this machine.', sealed }),
    act: async (/** @type {any} */ ask) => (asked.push(['act', ask]), { ok: true, text: 'xo.lan did it.' }),
    refresh: async () => {},
  });
  const { sidecar, stub } = await setup(t, {}, { xoPools });
  const key = 'B'.repeat(87);
  const looked = await sidecar.handle(intent({ verb: 'xolook', actor: 'Eli@Example.com', params: { address: 'xo.lan', reply: key } }));
  assert.equal(looked.ok, true);
  assert.deepEqual(looked.sealed, sealed);
  const args = JSON.stringify({ id: '2d3e4f50-6172-4384-9596-a7b8c9d0e1f2' });
  const acted = await sidecar.handle(intent({ verb: 'xoact', actor: 'Eli@Example.com', params: { address: 'xo.lan', method: 'vm.start', args } }));
  assert.equal(acted.text, 'xo.lan did it.');
  assert.deepEqual(asked, [
    ['look', { owner: 'eli@example.com', address: 'xo.lan', reply: key }],
    ['act', { owner: 'eli@example.com', address: 'xo.lan', method: 'vm.start', args }],
  ]);
  assert.equal(stub.commands.length, 0, 'neither became a command line');
});

test('what a box reads of a pool’s edge routers rides on that pool’s entry in its health', async (t) => {
  const edges = { at: 1_700_000_000_000, routers: [{ name: 'fleetwright-edge', role: 'master' }], events: [] };
  const xoPools = /** @type {any} */ ({
    held: new Map([['eli@example.com xo.lan', {}]]),
    report: () => [
      { address: 'xo.lan', owner: 'eli@example.com', reachable: true },
      { address: 'other.lan', owner: 'eli@example.com', reachable: true, problem: 'x' },
      // A PROXMOX CLUSTER THAT DID NOT ANSWER says why, for the phone's
      // Hypervisors page: its token is on boxes alone. One that answered
      // has nothing to say.
      { address: 'pve.lan:8006', owner: 'eli@example.com', kind: 'proxmox', reachable: false, problem: `pve.lan:8006 did not answer${' '.repeat(300)}` },
      { address: 'pve2.lan:8006', owner: 'eli@example.com', kind: 'proxmox', reachable: true, problem: 'stale' },
    ],
    refresh: async () => {},
  });
  const edgeWatch = /** @type {any} */ ({ start() {}, stop() {}, reportFor: (/** @type {string} */ o, /** @type {string} */ a) => (a === 'xo.lan' ? edges : null) });
  const { sidecar } = await setup(t, {}, { xoPools, edgeWatch });
  const health = /** @type {any} */ (await sidecar.health());
  assert.deepEqual(health.xo, [
    { address: 'xo.lan', owner: 'eli@example.com', reachable: true, edges },
    { address: 'other.lan', owner: 'eli@example.com', reachable: true },
    { address: 'pve.lan:8006', owner: 'eli@example.com', kind: 'proxmox', reachable: false, problem: `pve.lan:8006 did not answer${' '.repeat(300)}`.slice(0, 200) },
    { address: 'pve2.lan:8006', owner: 'eli@example.com', kind: 'proxmox', reachable: true },
  ]);
});

test('after a pool’s servers are reconnected, the box looks again with the fleet’s own token and its health says what that saw', { skip: noStandIn }, async (t) => {
  // THE FLEET'S OWN EYES: the limited token this box holds saw the pool,
  // then saw none, and the health frame said so. A person's phone has the
  // admin sign-in sent to reconnect the servers; the pool coming back must
  // be reported by the same token that reported it gone.
  const xo = await standIn(t, { servers: [{ id: 'b', label: 'Rack b', host: '10.0.0.2', status: 'disconnected', enabled: true, poolId: 'pool-1' }] });
  const rack = { type: 'pool', id: 'pool-1', name_label: 'rack' };
  /** @type {any[]} */
  const fleetSees = [rack];
  const fleetRpc = {
    async call(/** @type {string} */ method, /** @type {any} */ params) {
      if (method === 'session.signIn') return { id: 'u1', permission: 'none' };
      if (method === 'xo.getAllObjects') return params.filter.type === 'pool' ? Object.fromEntries(fleetSees.map((o) => [o.id, o])) : {};
      return true;
    },
    close() {},
  };
  const xoPools = new XoPools({ connect: /** @type {any} */ (async () => fleetRpc) });
  xoPools.adopt([{ email: 'eli@example.com', items: [{ name: `hypervisor:${xo.address}`, value: JSON.stringify({ v: 1, address: xo.address, pin: xo.pin, token: 'xo-limited-token' }) }] }]);
  await xoPools.refresh();
  fleetSees.length = 0;
  await xoPools.refresh();
  const keys = await generateKeyPair();
  const { sidecar, transport } = await setup(t, {}, {
    vaultKey: { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) },
    xoStateDir: mkdtempSync(path.join(os.tmpdir(), 'sidecar-xo-')),
    xoPools,
  });
  const lost = /** @type {any} */ (await sidecar.health()).xo[0];
  assert.deepEqual([lost.reachable, lost.pools, lost.missing], [true, [], [{ id: 'pool-1', name: 'rack' }]]);
  assert.equal(typeof lost.missingFor, 'number');

  fleetSees.push(rack);
  const actor = 'eli@example.com';
  const begun = await sidecar.handle(intent({ id: 'idem-0000002', verb: 'xosetup', params: { phase: 'begin', address: xo.address, pin: xo.pin, trust: 'accepted' }, actor }));
  assert.equal(begun.ok, true, begun.text);
  const { job, key } = begun.xosetup;
  const reply = await newSealKey();
  const box = await seal({ to: key, aad: xosetupAad(job, xo.address), payload: { v: 1, purpose: 'reconnect', xo: { email: 'admin@admin.net', password: PASSWORD }, reply: reply.publicKey } });
  const ran = await sidecar.handle(intent({ id: 'idem-0000003', verb: 'xosetup', params: { phase: 'run', job, sealed: `${box.epk}.${box.iv}.${box.ct}` }, actor }));
  assert.equal(ran.ok, true, ran.text);
  // The box is not started, so nothing else looks at the pools: a frame
  // with the pool in it is the look the job's end asked for.
  /** @type {any} */
  let back;
  for (let i = 0; i < 300 && !back; i++) {
    await new Promise((r) => setTimeout(r, 10));
    back = transport.sent.map((/** @type {any} */ m) => m.kind === 'health' && m.health.xo?.[0]).find((/** @type {any} */ x) => x?.pools?.length);
  }
  assert.ok(back, 'a health frame saying what the fleet’s token saw was pushed once the job ended');
  assert.deepEqual(back.pools, [{ id: 'pool-1', name: 'rack' }]);
  assert.equal('missing' in back, false, 'nothing missing any more');
  const end = await sidecar.handle(intent({ id: 'idem-0000004', verb: 'xosetup', params: { phase: 'status', job }, actor }));
  assert.equal(end.xosetup.state, 'done', end.text);
});

test('a machine from a hypervisor hands its owner’s login to its hub once, then forgets the file', async (t) => {
  /** @type {any[]} */
  const given = [];
  let forgot = 0;
  const { sidecar } = await setup(t, {}, {
    vmLogin: { email: 'eli@example.com', token: `sk-ant-oat01-${'c'.repeat(40)}` },
    onVmLoginHanded: () => { forgot++; },
  });
  sidecar.hub = /** @type {any} */ ({ ...sidecar.hub, runnerLogin: async (/** @type {any} */ g) => { given.push(g); return { ok: true, text: 'kept' }; } });
  await sidecar.start();
  t.after(() => sidecar.stop());
  await sidecar.claudeLoginReady;
  assert.deepEqual(given, [{ email: 'eli@example.com', login: null, token: `sk-ant-oat01-${'c'.repeat(40)}` }]);
  assert.equal(forgot, 1);
  assert.equal(sidecar.vmLogin, null);
});

// WHICH SITES A BOX'S SESSIONS REACHED (protocol 30, egressSeen): what
// fleetwright reports, held to its shape, cut to what health carries with the
// ones a list does not allow kept first, and sent only to a coordinator that
// has shown it filters it. One from before would hand every member every
// person's hostnames, as it did the engine sign-ins (coordinatorSpeaks).
test('the sites a box’s sessions reached go only to a coordinator on 30, shaped and cut, the ones no list allows kept first', async (t) => {
  const at = Math.floor(Date.now() / 1000) * 1000;
  const sites = Array.from({ length: 200 }, (_, i) => ({
    host: `s${i}.example.com`, port: 443, kind: 'connect', first: at, last: at - i, n: 1, refused: 0, lastRefused: null, why: null,
    would: i % 4 === 0 ? 'unlisted' : null, allowedBy: i % 4 === 0 ? null : 'engine', sessions: ['api', 'not a name!'],
  }));
  const egressSeen = { recording: true, readAt: at, people: [{ owner: 'person.0123456789abcdef', since: at, overflow: 0, more: 0, sites }, { owner: 'alice@example.com', sites }] };
  const { sidecar } = await setup(t, { facts: { egress: 'observe', egressSeen } });
  // A coordinator on 29 has shown nothing newer: its config frames say 29,
  // and its intents are spoken at 29.
  sidecar.coordinatorSpeaks = 29;
  const older = await sidecar.handle(intent({ verb: 'health', v: 29 }));
  assert.equal('egressSeen' in older.health, false, 'a coordinator on 29 is sent none');
  sidecar.coordinatorSpeaks = 30;
  const r = await sidecar.handle(intent({ verb: 'health' }));
  const seen = r.health.egressSeen;
  assert.equal(seen.people.length, 1, 'an owner that is an address is not one a box writes');
  const [p] = seen.people;
  assert.equal(p.sites.length, 128);
  assert.equal(p.more, 72, 'what is cut is counted');
  assert.ok(p.sites.slice(0, 50).every((/** @type {any} */ s) => s.allowedBy === null), 'the 50 no list allows come first');
  assert.deepEqual(p.sites[0].sessions, ['api']);
  assert.ok(JSON.stringify(seen).length <= 96 * 1024);
});

test('a hub that says egressSeen is null is null in health, and one that says nothing leaves it out', async (t) => {
  const said = await setup(t, { facts: { egress: 'allowlist', egressSeen: null } });
  said.sidecar.coordinatorSpeaks = 30;
  assert.equal((await said.sidecar.handle(intent({ verb: 'health' }))).health.egressSeen, null);
  const quiet = await setup(t, { facts: { egress: 'allowlist' } });
  quiet.sidecar.coordinatorSpeaks = 30;
  assert.equal('egressSeen' in (await quiet.sidecar.handle(intent({ verb: 'health' }))).health, false);
});

test('a send’s reply carries the hub’s id for the message, held to an id’s shape, and nothing else the hub said (protocol 36)', () => {
  // What the coordinator matches the message's later events to, to tell an
  // MCP client it was typed (docs/mcp.md, "MCP tasks").
  assert.deepEqual(sendFacts({ ok: true, sent: 'queued', position: 1, queuedMessages: 1, why: 'working', messageId: 'send-1', text: 'the words' }), { sent: 'queued', position: 1, queuedMessages: 1, why: 'working', messageId: 'send-1' });
  for (const bad of ['', 'two words', 'x'.repeat(129), 42, null, '-leading']) {
    assert.equal('messageId' in sendFacts({ ok: true, sent: 'queued', messageId: bad }), false, String(bad));
  }
});
