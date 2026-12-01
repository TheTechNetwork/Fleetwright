// The coordinator: registry, scheduler, and the whole loop end to end.
//
//   node --test test/
//
// The end-to-end tests run a real coordinator, a real sidecar over a real
// WebSocket, and a stub speaking fleetwright's HTTP API — so an intent travels
// the same path it will in production, minus tmux.

import test from 'node:test';
import assert from 'node:assert/strict';

import { PROTOCOL_VERSION, PROTOCOL_MIN } from '../src/fleet/protocol/intents.js';

import { Coordinator } from './helpers/node-coordinator.js';
import { HostRegistry, HEALTH_STALE_MS, REASON_CODES } from '../src/fleet/coordinator/registry.js';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { place } from '../src/fleet/coordinator/scheduler.js';
import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { WebSocketTransport } from '../src/fleet/host/transports/websocket.js';
import { generateKeyPair, sign, signingInput } from '../src/fleet/crypto.js';
import { startStubHub, sessionRecord } from './helpers/stub-hub.js';
import { admit } from './helpers/enrolled-hosts.js';

// --- the registry: `unknown` is a state, not a default ----------------------

/** @param {Partial<any>} patch */
const health = (patch = {}) => ({
  hostId: 'h',
  // THE REAL VERSION, not a placeholder. This said `1` while the fleet spoke 3,
  // which meant nothing until protocol drift became a rung on the state ladder
  // — at which point every fixture in this file was a DRIFTED host, and every
  // test below was asserting the wrong rung's reason. A fixture that differs
  // from production in a field nothing reads is fine right up to the moment
  // something reads it.
  protocol: PROTOCOL_VERSION,
  labels: [],
  maxSessions: 5,
  running: 0,
  free: 5,
  resumable: [],
  sessions: [],
  loadavg: [0, 0, 0],
  loggedIn: true,
  claudeAccounts: 1,
  hub: { reachable: true },
  // A box whose sessions run in the sandbox, which is the one a member may
  // start on without administering it (hosts.js runsSessionsFor).
  sandboxed: true,
  ...patch,
});

test('a host that has never reported is unknown, with a reason', () => {
  let now = 1000;
  const reg = new HostRegistry({ now: () => now });
  reg.connect('box', () => {});

  assert.equal(reg.get('box')?.state, 'unknown');
  assert.match(reg.get('box')?.reason || '', /no health report/);
  assert.deepEqual(reg.schedulable(), [], 'never schedulable on no information');
});

test('a host goes unknown when its reports go stale, not stays healthy', () => {
  // The whole point of §3: silence must never read as health. A cache that
  // keeps serving its last good answer is how the two-plane design failed.
  let now = 1000;
  const reg = new HostRegistry({ now: () => now });
  reg.connect('box', () => {});
  reg.recordHealth('box', health());
  assert.equal(reg.get('box')?.state, 'healthy');

  now += HEALTH_STALE_MS + 1000;

  assert.equal(reg.get('box')?.state, 'unknown');
  assert.match(reg.get('box')?.reason || '', /last health report was \d+s ago/);
  assert.equal(reg.schedulable().length, 0);
});

test('a host whose session manager is unreachable is degraded, not healthy', () => {
  // Its socket is fine and it answers us — but it cannot start anything, and
  // reporting "healthy" because the sidecar replied is the benign-looking lie.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ hub: { reachable: false, reason: 'ECONNREFUSED' }, free: null }));

  assert.equal(reg.get('box')?.state, 'degraded');
  assert.match(reg.get('box')?.reason || '', /ECONNREFUSED/);
  assert.equal(reg.schedulable().length, 0);
});

test('a box with no Claude account of its own is NOT degraded for it', () => {
  // THIS ASSERTED THE OPPOSITE UNTIL docs/one-account-per-person.md. A machine
  // has no Claude account now, so `loggedIn: false` is the ordinary state of
  // every host — and this rule made every host permanently degraded,
  // permanently unschedulable, and re-announced on every coordinator deploy. A
  // stale rule producing a stream of notifications about a fault that no longer
  // exists.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ loggedIn: false, claudeAccounts: 2 }));
  assert.equal(reg.get('box')?.state, 'healthy');
});

test('a machine from a pool handed no Claude login says what the boxes answered, not the runner’s remedy', () => {
  // vm-72ee54698806's page: "this runner has no Claude login for whoever
  // started it and its repository has no ANTHROPIC_API_KEY ... add
  // ANTHROPIC_API_KEY to the runner repository’s Actions secrets", on a
  // machine from a pool, which has neither, to a person whose vault held
  // the login. What was wrong was which box had been asked for it.
  const reg = new HostRegistry();
  const vm = 'vm-0123456789ab';
  reg.connect(vm, () => {}, { ephemeral: true, owner: 'eli@example.com', madeOnPool: true });
  const entry = /** @type {any} */ (reg.hosts.get(vm));
  entry.vmLogin = { at: 1, why: 'no machine managing the pool handed it one: holder-5a5829 (This machine made vm-0123456789ab but has no Claude login of eli@example.com’s to hand it)' };
  reg.recordHealth(vm, health({ claudeAccounts: 0, runnerAuth: 'none' }));
  assert.equal(reg.get(vm)?.state, 'degraded');
  assert.equal(reg.get(vm)?.reasonCode, 'pool_no_login');
  const said = reg.get(vm)?.reason || '';
  assert.match(said, /^this machine was handed no Claude login when it joined: no machine managing the pool handed it one: holder-5a5829/);
  // THE RESULT, THEN THE ONE ACTION (docs/design-system.md, "Words"): the
  // remedy names the screen and manages, not holds, the pool; that it asks
  // once is the mechanism and is not said.
  assert.match(said, /\. Keep your Claude login under You › Credentials, approve a machine of yours that manages this pool for it, and start a new machine\.$/);
  assert.doesNotMatch(said, /\bbox\b|holds? (?:the|this) pool|asks once/);
  assert.ok(!/ANTHROPIC_API_KEY|repository|runner/.test(said), said);
  // Kept across a reconnect: the line is read long after the one ask.
  reg.connect(vm, () => {}, { ephemeral: true, owner: 'eli@example.com' });
  assert.equal(reg.get(vm)?.madeOnPool, true);
  assert.deepEqual(reg.get(vm)?.vmLogin, entry.vmLogin);
  // Nothing remembered (a coordinator that restarted): still not a runner's words.
  const fresh = new HostRegistry();
  fresh.connect(vm, () => {}, { ephemeral: true, owner: 'eli@example.com', madeOnPool: true });
  fresh.recordHealth(vm, health({ claudeAccounts: 0, runnerAuth: 'none' }));
  assert.match(fresh.get(vm)?.reason || '', /^this machine was handed no Claude login when it joined, so no session started here can do anything\. Keep your Claude login/);
  // A GitHub runner keeps its own.
  fresh.connect('gha-1', () => {}, { ephemeral: true, owner: 'eli@example.com' });
  fresh.recordHealth('gha-1', health({ claudeAccounts: 0, runnerAuth: 'none' }));
  assert.match(fresh.get('gha-1')?.reason || '', /ANTHROPIC_API_KEY/);
});

test('a box no vault gives a Claude login is degraded, because nothing can start', () => {
  // The question that replaced it. Zero is a real fault with a real remedy;
  // WHOSE account is missing is a per-session question, answered by name at the
  // point somebody asks.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ claudeAccounts: 0 }));

  assert.equal(reg.get('box')?.state, 'degraded');
  assert.match(reg.get('box')?.reason || '', /nobody’s vault gives this host a Claude login/);
  assert.equal(reg.schedulable().length, 0);
});

test('a runner whose sessions run on its owner\'s login or its repository\'s key is not degraded', () => {
  // THE RUNNER A PERSON STARTED FROM THEIR PHONE WAS REFUSED THE SESSION IT WAS
  // STARTED FOR. Nobody links an account on a GitHub job, so it reports none
  // linked, and this rule called it degraded: the runner joined, the start was
  // refused, and all that was left was a host. A session there runs on what
  // the hub reports as runnerAuth, and either of those can start one.
  for (const runnerAuth of ['owner', 'key']) {
    const reg = new HostRegistry();
    reg.connect('gha-runner', () => {});
    reg.recordHealth('gha-runner', health({ claudeAccounts: 0, runnerAuth }));
    assert.equal(reg.get('gha-runner')?.state, 'healthy', runnerAuth);
  }
});

test('a runner with nothing to run on is degraded, and told the remedy a runner has', () => {
  // `fleetwright login` on the box is no remedy on a GitHub job nobody has a
  // shell on. What fixes it is in the app or in the runner repository.
  const reg = new HostRegistry();
  reg.connect('gha-runner', () => {});
  reg.recordHealth('gha-runner', health({ claudeAccounts: 0, runnerAuth: 'none' }));
  assert.equal(reg.get('gha-runner')?.state, 'degraded');
  const reason = reg.get('gha-runner')?.reason || '';
  assert.match(reason, /Keep your Claude login for your runners under You › Credentials/);
  assert.match(reason, /ANTHROPIC_API_KEY to the runner repository/);
  assert.doesNotMatch(reason, /fleetwright login/);
});

test('a runner that has not been told about its owner\'s login yet is not degraded', () => {
  // REPORTED FROM A PHONE: a runner started from New session notified "cannot
  // start sessions: nobody has linked a Claude account on this host ... Link
  // one from the app, or on the box with fleetwright login", and showed
  // healthy seconds later. For its first seconds a runner has not heard from
  // the minter and reports runnerAuth null, which is cannot tell.
  const reg = new HostRegistry();
  reg.connect('gha-runner', () => {}, { ephemeral: true });
  reg.recordHealth('gha-runner', health({ claudeAccounts: 0, runnerAuth: null }));
  assert.equal(reg.get('gha-runner')?.state, 'unknown');
  assert.doesNotMatch(reg.get('gha-runner')?.reason || '', /fleetwright login|nobody has linked/);
  // And the answer, when it comes, moves it on.
  reg.recordHealth('gha-runner', health({ claudeAccounts: 0, runnerAuth: 'owner' }));
  assert.equal(reg.get('gha-runner')?.state, 'healthy');

  // A permanent box that reports null is still judged by its linked accounts.
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ claudeAccounts: 0, runnerAuth: null }));
  assert.equal(reg.get('box')?.state, 'degraded');
});

test('an older host that does not report accounts is not faulted for it', () => {
  // Absent is cannot-tell, never a fault — the same rule the credential field
  // follows, and the one this codebase keeps having to restate.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ claudeAccounts: null }));
  assert.equal(reg.get('box')?.state, 'healthy');
});

test('a host whose sessions would get a dead credential is degraded, though it is logged in', () => {
  // A SECOND WAY TO BE UNUSABLE, and the one that was invisible. `loggedIn`
  // reports on the box's own home directory; a sandboxed session runs on a
  // copy of a file. A box can be logged in and hand every new session a token
  // that expired hours ago — which is what "deb13-staging wouldn't work until
  // I clicked sign in again" was — and the scheduler kept sending it work
  // because the only question being asked was answered "yes".
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({
    loggedIn: true,
    credential: { state: 'expired', refreshable: false, expiresAt: 1, account: null, plan: null, summary: '' },
  }));

  assert.equal(reg.get('box')?.state, 'degraded');
  assert.match(reg.get('box')?.reason || '', /credential/);
  assert.equal(reg.schedulable().length, 0);
});

test('an expired credential that can renew itself does not degrade the host', () => {
  // The ordinary state of a box nobody has touched for an hour: the CLI inside
  // the session renews it on the way up. Degrading on this would take the
  // whole fleet offline every night, and a warning that fires on the ordinary
  // case is one people stop reading.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({
    credential: { state: 'expired', refreshable: true, expiresAt: 1, account: null, plan: null, summary: '' },
  }));

  assert.equal(reg.get('box')?.state, 'healthy');
});

test('a host that does not report a credential at all stays healthy', () => {
  // Every host running one release back, and every non-sandboxed one. Absent
  // is cannot-tell, never a fault — a fleet that flags older hosts as broken
  // teaches people to ignore the flag.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ credential: null }));

  assert.equal(reg.get('box')?.state, 'healthy');
  assert.equal(reg.schedulable().length, 1);
});

test('a disconnected host is kept, marked offline, with its last known sessions', () => {
  // Deleting it would lose the only clue about where a resume would have to
  // land once it comes back.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ sessions: [{ name: 'bigjob', status: 'stopped', resumable: true }] }));
  reg.disconnect('box', 'socket closed: 1006');

  const entry = reg.get('box');
  assert.equal(entry?.state, 'offline');
  assert.match(entry?.reason || '', /1006/);
  assert.equal(reg.findSession('bigjob')?.host.hostId, 'box');
});

test('every state the registry puts a host in carries one word beside its sentence, from the fixed list', () => {
  // THE ROW'S WORD. A phone has room for one to three words on a host's row
  // and was drawing the whole `reason` into it (docs/reviews/copy-2026-11-06.md,
  // finding 162); the sentence now goes under a disclosure and the row is
  // drawn from `reasonCode`. Both phones map every code on REASON_CODES to a
  // word (test/reasons-in-apps.test.js), so a branch here that set a code off
  // the list, or none, would put a row back to the sentence. This walks every
  // branch and keeps the list and the branches equal in both directions.
  let now = 1_000_000;
  const reg = new HostRegistry({ now: () => now });
  /** @type {Set<string>} */
  const seen = new Set();
  const expect = (/** @type {string} */ id, /** @type {string} */ want) => {
    const h = reg.get(id);
    assert.equal(h?.reasonCode, want, `${id}: ${h?.state} (${h?.reason})`);
    assert.ok(REASON_CODES.includes(/** @type {any} */ (want)), `${want} is not on the list`);
    seen.add(want);
  };

  reg.connect('box', () => {});
  expect('box', 'connecting');
  for (const [want, patch] of /** @type {Array<[string, Partial<any>]>} */ ([
    ['ok', {}],
    ['no_login', { claudeAccounts: 0 }],
    ['login_expired', { credential: { state: 'expired', refreshable: false, expiresAt: 1, account: null, plan: null, summary: '' } }],
    ['hub_unreachable', { hub: { reachable: false, reason: 'ECONNREFUSED' }, free: null }],
    ['protocol_behind', { protocol: PROTOCOL_MIN - 1 }],
    ['protocol_ahead', { protocol: PROTOCOL_VERSION + 1, protocolMin: PROTOCOL_VERSION + 1 }],
  ])) {
    reg.recordHealth('box', health(patch));
    expect('box', want);
  }
  // And the transition a change of state reports carries the word too, which
  // is what the host.degraded push puts in its data (core.js #onHostState).
  reg.recordHealth('box', health());
  const moved = reg.recordHealth('box', health({ claudeAccounts: 0 }));
  assert.equal(moved?.to, 'degraded');
  assert.equal(moved?.reasonCode, 'no_login');

  // A runner's three: not told yet, told nothing, and a machine from a pool.
  reg.connect('gha-1', () => {}, { ephemeral: true, owner: 'eli@example.com' });
  reg.recordHealth('gha-1', health({ claudeAccounts: 0, runnerAuth: null }));
  expect('gha-1', 'fetching_login');
  reg.recordHealth('gha-1', health({ claudeAccounts: 0, runnerAuth: 'none' }));
  expect('gha-1', 'runner_no_login');
  reg.connect('vm-0123456789ab', () => {}, { ephemeral: true, owner: 'eli@example.com', madeOnPool: true });
  reg.recordHealth('vm-0123456789ab', health({ claudeAccounts: 0, runnerAuth: 'none' }));
  expect('vm-0123456789ab', 'pool_no_login');

  // Silence, of a host that never reported and of one that stopped.
  reg.connect('quiet', () => {});
  now += HEALTH_STALE_MS + 1;
  expect('quiet', 'never_reported');
  expect('box', 'silent');

  // Gone: a permanent host whose socket closed, and a temporary one that
  // dropped and is found still holding a session.
  reg.disconnect('box', 'socket closed: 1006');
  expect('box', 'dropped');
  reg.connect('gha-2', () => {}, { ephemeral: true, owner: 'eli@example.com' });
  reg.recordHealth('gha-2', health({ sessions: [{ name: 'build', status: 'running' }] }));
  reg.disconnect('gha-2', 'socket closed: 1006');
  const found = reg.findSessions('build')[0];
  assert.equal(found?.host.state, 'offline');
  assert.equal(found?.host.reasonCode, 'dropped');
  seen.add('dropped');

  assert.deepEqual([...seen].sort(), [...REASON_CODES].sort(), 'every word on the list is one some branch sets, and no branch sets another');
});

// --- the scheduler ----------------------------------------------------------

/** @param {Array<[string, any]>} hosts */
function registryWith(hosts) {
  const reg = new HostRegistry();
  for (const [id, h] of hosts) {
    // `ephemeral` is a property of the CONNECTION, not of the health frame — it
    // comes from the enrolment, because a host that could declare itself
    // temporary is a host that could decline to be cleaned up.
    const { ephemeral, owner, ...rest } = h;
    reg.connect(id, () => {}, { ephemeral: Boolean(ephemeral), owner: owner ?? null });
    reg.recordHealth(id, health({ hostId: id, ...rest }));
  }
  return reg;
}

test('new work goes to the host with the most free capacity, not round robin', () => {
  // Round robin is the wrong default: hosts differ in capacity and sessions
  // differ wildly in weight.
  const reg = registryWith([
    ['small', { maxSessions: 2, running: 1, free: 1 }],
    ['big', { maxSessions: 10, running: 2, free: 8 }],
  ]);
  const p = place(reg, { verb: 'start', params: {} });
  assert.equal(p.kind, 'host');
  assert.equal(p.host?.hostId, 'big');
});

test('equal capacity is broken by load, then by round robin', () => {
  const reg = registryWith([
    ['a', { free: 5, loadavg: [2, 0, 0] }],
    ['b', { free: 5, loadavg: [0.1, 0, 0] }],
  ]);
  assert.equal(place(reg, { verb: 'start', params: {} }).host?.hostId, 'b', 'lower load wins');

  const tied = registryWith([
    ['a', { free: 5, loadavg: [1, 0, 0] }],
    ['b', { free: 5, loadavg: [1, 0, 0] }],
  ]);
  const picks = [
    place(tied, { verb: 'start', params: {} }).host?.hostId,
    place(tied, { verb: 'start', params: {} }).host?.hostId,
  ];
  assert.notEqual(picks[0], picks[1], 'a genuine tie must not always land on the same box');
});

test('a tag filters before capacity ranks', () => {
  // THE TAG TRAVELS BESIDE THE INTENT, and this test used to pass it INSIDE —
  // `params: { labels: [...] }`. No verb declares a `labels` parameter, so
  // validateIntent refuses it as bad_params: the filter was correct, tested,
  // and unreachable from any real caller. A test can hold a code path alive
  // long after nothing can call it.
  //
  // It cannot become a parameter either — adding one to an existing verb is a
  // flag day. Placement is not part of the intent, which is where `host` has
  // always lived.
  const reg = registryWith([
    ['plain', { free: 9, labels: [] }],
    ['gpubox', { free: 1, labels: ['gpu'] }],
  ]);
  const p = place(reg, { verb: 'start', params: {} }, { preferLabels: ['gpu'] });
  assert.equal(p.host?.hostId, 'gpubox', 'a constraint is not a preference');

  const none = place(reg, { verb: 'start', params: {} }, { preferLabels: ['fpga'] });
  assert.equal(none.kind, 'refused');
  assert.equal(none.code, 'no_host_matches');
  // Names what the fleet DOES carry: "no host carries fpga" leaves somebody
  // guessing whether they typed it wrong or the fleet simply has no such box.
  assert.match(none.reason || '', /gpu/);
});

test('a tag with only a temporary match offers it rather than taking it', () => {
  // "Tag Linux or tag macOS — no ephemeral, route if available, or offer
  // ephemeral." A runner has the most free capacity in the fleet because it is
  // empty and about to disappear, so it is named and somebody decides.
  const reg = registryWith([
    ['deb132', { free: 4, labels: ['linux'] }],
    ['gha-mac-1', { free: 4, labels: ['macos'] }],
  ]);
  // A durable match is simply used.
  assert.equal(place(reg, { verb: 'start', params: {} }, { preferLabels: 'linux' }).host?.hostId, 'deb132');

  const macs = registryWith([['gha-mac-1', { free: 4, labels: ['macos'], ephemeral: true }]]);
  const offered = place(macs, { verb: 'start', params: {} }, { preferLabels: 'macos' });
  assert.equal(offered.kind, 'refused');
  assert.equal(offered.code, 'only_ephemeral_hosts');
  assert.match(offered.reason || '', /gha-mac-1/);
  assert.match(offered.reason || '', /Nothing durable carries macos/);
});

test('a full fleet is refused with the numbers, not silently queued', () => {
  const reg = registryWith([['a', { maxSessions: 2, running: 2, free: 0 }]]);
  const p = place(reg, { verb: 'start', params: {} });
  assert.equal(p.kind, 'refused');
  assert.equal(p.code, 'at_capacity');
  assert.match(p.reason || '', /a 2\/2/);
});

test('resume is pinned to the host holding the session', () => {
  // claude-<name> is a host-local volume. Round robin applies to placement of
  // NEW sessions only.
  const reg = registryWith([
    ['empty', { free: 9, sessions: [] }],
    ['holder', { free: 1, sessions: [{ name: 'bigjob', status: 'stopped', resumable: true }] }],
  ]);
  const p = place(reg, { verb: 'resume', params: { name: 'bigjob' } });
  assert.equal(p.host?.hostId, 'holder', 'must not go to the emptier box');
});

test('a resume for a session nobody reports is refused, never redirected', () => {
  // Redirecting would start an empty conversation under a name someone
  // believes is their long-running one.
  const reg = registryWith([['a', { free: 9, sessions: [] }]]);
  const p = place(reg, { verb: 'resume', params: { name: 'ghost' } });
  assert.equal(p.kind, 'refused');
  assert.equal(p.code, 'unknown_session');
  assert.match(p.reason || '', /empty conversation/);
});

test('a session on an offline host is unreachable, not reassigned', () => {
  const reg = registryWith([['holder', { sessions: [{ name: 'bigjob', status: 'stopped', resumable: true }] }]]);
  reg.disconnect('holder', 'socket closed: 1006');
  const p = place(reg, { verb: 'resume', params: { name: 'bigjob' } });
  assert.equal(p.kind, 'refused');
  assert.equal(p.code, 'host_unreachable');
  assert.match(p.reason || '', /holder/);
});

test('a placement claim too old to trust is refused rather than guessed', () => {
  let now = 1000;
  const reg = new HostRegistry({ now: () => now });
  reg.connect('holder', () => {});
  reg.recordHealth('holder', health({ sessions: [{ name: 'bigjob', status: 'stopped', resumable: true }] }));
  now += 10 * 60_000;

  const p = place(reg, { verb: 'resume', params: { name: 'bigjob' } }, { maxPinAgeMs: 120_000 });
  assert.equal(p.kind, 'refused');
  assert.equal(p.code, 'stale_placement');
});

test('a box too busy to list its sessions keeps them findable, and says busy rather than gone', () => {
  // A macOS runner compiling and booting a simulator at a load of 167: its
  // session manager missed the sidecar's read, the frame said sessions: null,
  // and the fleet answered "No host reports a session" about one still working.
  let now = 1000;
  const reg = new HostRegistry({ now: () => now });
  reg.connect('runner', () => {});
  reg.recordHealth('runner', health({ hostId: 'runner', sessions: [{ name: 'cc-eager-kestrel', status: 'running' }] }));
  // The frame a sidecar sends when the hub does not answer (sidecar.js health).
  const silent = () => health({ hostId: 'runner', hub: { reachable: false, reason: 'timed out after 10000ms' }, sessions: null, resumable: null, running: null, free: null });

  now += 15_000;
  reg.recordHealth('runner', silent());
  const soon = place(reg, { verb: 'status', params: { name: 'cc-eager-kestrel' } });
  assert.equal(soon.kind, 'host', 'still pinned to the box it is on');
  assert.equal(soon.host?.hostId, 'runner');
  assert.equal(reg.get('runner')?.health?.sessions, null, 'the stored frame still says cannot tell');

  for (let i = 0; i < 12; i++) {
    now += 15_000;
    reg.recordHealth('runner', silent());
  }
  const late = place(reg, { verb: 'status', params: { name: 'cc-eager-kestrel' } }, { maxPinAgeMs: 120_000 });
  assert.equal(late.kind, 'refused');
  assert.equal(late.code, 'host_busy');
  assert.match(late.reason || '', /too busy to answer.*timed out after 10000ms.*195s ago/s);
  assert.doesNotMatch(late.reason || '', /No host reports/);

  // Once it can list again, its word is the list: a session it no longer has is gone.
  now += 15_000;
  reg.recordHealth('runner', health({ hostId: 'runner', sessions: [] }));
  assert.equal(place(reg, { verb: 'status', params: { name: 'cc-eager-kestrel' } }).code, 'unknown_session');
});

test('with no hosts at all the refusal says why, per host', () => {
  const reg = registryWith([['a', { hub: { reachable: false, reason: 'ECONNREFUSED' } }]]);
  const p = place(reg, { verb: 'start', params: {} });
  assert.equal(p.code, 'no_hosts');
  assert.match(p.reason || '', /a: degraded .*ECONNREFUSED/);
});

test('list fans out to every host', () => {
  const reg = registryWith([['a', {}], ['b', {}]]);
  const p = place(reg, { verb: 'list', params: {} });
  assert.equal(p.kind, 'fanout');
  assert.equal(p.hosts?.length, 2);
});

// --- end to end -------------------------------------------------------------

/**
 * Enrol a fresh key the way a real box does — mint a pin, spend it over HTTP —
 * and hand back the proof function the transport calls on every dial.
 *
 * Going through the actual endpoint rather than poking core.hostIds keeps the
 * enrolment path itself under test in every end-to-end case.
 *
 * @param {import('./helpers/node-coordinator.js').Coordinator} coordinator
 * @param {number} port
 * @param {string} hostId
 */
async function enrolledProof(coordinator, port, hostId) {
  const keys = await generateKeyPair();
  const { code } = coordinator.core.enrollment.mint({ purpose: 'host' });
  const res = await fetch(`http://127.0.0.1:${port}/api/enroll/host`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, hostId, publicJwk: keys.publicJwk }),
  });
  assert.equal(res.status, 200, 'enrolment succeeded');

  return async () => {
    const chal = await fetch(`http://127.0.0.1:${port}/api/host/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId }),
    });
    const { nonce } = await chal.json();
    return { nonce, proof: await sign(keys.privateJwk, signingInput('host-connect', { hostId, nonce })) };
  };
}

/**
 * A coordinator, a stub fleetwright, and a sidecar joined over a real WebSocket.
 * @param {import('node:test').TestContext} t
 * @param {object} [hubOpts]
 */
async function fleet(t, hubOpts = {}) {
  const stub = await startStubHub(hubOpts);
  const coordinator = new Coordinator({ healthIntervalMs: 500 });
  const port = await coordinator.listen(0, '127.0.0.1');

  const transport = new WebSocketTransport({
    origin: `http://127.0.0.1:${port}`,
    hostId: 'unabandoned',
    proof: await enrolledProof(coordinator, port, 'unabandoned'),
  });
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ (transport),
    hostId: 'unabandoned',
    labels: ['debian13'],
  });
  await sidecar.start();

  t.after(async () => {
    await sidecar.stop();
    await coordinator.close();
    await stub.close();
  });

  // Wait for the host to be schedulable rather than sleeping a fixed amount.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !coordinator.registry.schedulable().length) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return { stub, coordinator, sidecar, port };
}

test('GET /api/hosts describes the host and never the socket carrying it', async (t) => {
  // A registry entry is serialised straight out of this endpoint. When the
  // live WsConnection was stored ON the entry, every reply carried the raw
  // socket, the http.Server and its connection table — a few kilobytes of
  // server internals per host, handed to anyone holding the API token, and one
  // circular reference away from a 500.
  const { port } = await fleet(t);

  const res = await fetch(`http://127.0.0.1:${port}/api/hosts`);
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.hosts.length, 1);
  assert.deepEqual(
    Object.keys(body.hosts[0]).sort(),
    // `ephemeral` and `owner` are descriptions of the host — is it expected to
    // vanish, and whose runner is it — so they belong here. The pin exists to
    // catch the OTHER kind of addition: a socket, a server, a process handle.
    // `takesSessions` is the same: whether a start would reach it; and
    // `administers`, whether its settings, update and reboot would.
    // `madeOnPool` and `vmLogin` describe a machine from a pool: that it is
    // one, and what the boxes answered when it asked for its login
    // (registry.js poolMachineReason), which is text they chose, not a handle.
    // `reasonCode` is `reason` as one word, for a phone's row (REASON_CODES).
    ['administers', 'connected', 'connectedAt', 'ephemeral', 'health', 'healthAt', 'hostId', 'madeOnPool', 'owner', 'reason', 'reasonCode', 'state', 'takesSessions', 'vmLogin'],
    'the entry is a description of the host, not a window onto the process serving it',
  );

  const serialised = JSON.stringify(body);
  for (const leak of ['_connectionKey', '_readableState', 'maxMessageBytes', 'httpAllowHalfOpen']) {
    assert.ok(!serialised.includes(leak), `/api/hosts leaked ${leak}`);
  }
});

test('the host list says which machines a start would reach, and which is a pool’s own', async () => {
  // New session › Where offers exactly these (C-2): not one that is not
  // reporting or degraded, not a pool's own machine.
  const core = new CoordinatorCore({ registry: new HostRegistry() });
  for (const [id, accounts] of [['deb13', 1], ['bare', 0], ['holder-e8309c', 0]]) {
    core.registry.connect(id, () => {});
    core.registry.recordHealth(id, health({ claudeAccounts: accounts }));
  }
  core.registry.connect('gone', () => {});
  core.registry.disconnect('gone');
  const hosts = Object.fromEntries(core.snapshot().hosts.map((h) => [h.hostId, h]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(hosts).map(([id, h]) => [id, [h.takesSessions, h.holder === true]])),
    { deb13: [true, false], bare: [false, false], 'holder-e8309c': [false, true], gone: [false, false] },
  );
});

test('the host list says which pool a pool’s own machine holds, and what kind, to the person whose pool it is', () => {
  // Its page offers Make it again for that pool, on the phone that holds the
  // pool's token (C-2): the address from the holder's own health, as it
  // marks it, and only to its owner. Anybody else, nobody named, and a
  // holder that has not said see no `holds`, which is cannot tell (C-5).
  // And the kind of place beside it (`holdsKind`), so the row names the
  // hypervisor: one owner's two holders, one for Xen Orchestra and one for a
  // Proxmox VE cluster, read the same, and the owner could not tell which
  // was which. An entry that names no kind is Xen Orchestra's.
  const core = new CoordinatorCore({ registry: new HostRegistry() });
  const pool = { address: '10.10.10.230', owner: 'Eli@example.com', reachable: true, pools: [{ id: 'p', name: 'rack' }] };
  const cluster = { address: '10.69.10.10:8006', owner: 'Eli@example.com', kind: 'proxmox', reachable: true, pools: [{ id: 'fleetwright', name: 'fleetwright' }] };
  core.registry.connect('holder-e8309c', () => {});
  core.registry.recordHealth('holder-e8309c', health({ claudeAccounts: 0, xo: [{ ...pool, holder: true }] }));
  core.registry.connect('holder-e3352d', () => {});
  core.registry.recordHealth('holder-e3352d', health({ claudeAccounts: 0, xo: [{ ...cluster, holder: true }] }));
  // A box that is not a holder says it holds a pool too, as every box
  // holding its token does; its row gets no `holds`.
  core.registry.connect('deb13', () => {});
  core.registry.recordHealth('deb13', health({ xo: [{ ...pool, holder: true }] }));
  core.registry.connect('holder-aaaaaa', () => {});
  core.registry.recordHealth('holder-aaaaaa', health({ claudeAccounts: 0 }));
  const rows = (/** @type {any} */ who) => Object.fromEntries(core.snapshot(who).hosts.map((h) => [h.hostId, [h.holder === true, h.holds, h.holdsKind]]));
  assert.deepEqual(rows({ email: 'eli@example.com', admin: true }), {
    'holder-e8309c': [true, '10.10.10.230', 'xo'],
    'holder-e3352d': [true, '10.69.10.10:8006', 'proxmox'],
    deb13: [false, undefined, undefined],
    'holder-aaaaaa': [true, undefined, undefined],
  });
  assert.deepEqual(rows({ email: 'sam@example.com', admin: true })['holder-e3352d'], [true, undefined, undefined], 'not another person’s, admin or not');
  assert.deepEqual(rows(null)['holder-e8309c'], [true, undefined, undefined], 'nobody named is nobody’s');
});

test('an intent travels coordinator → websocket → sidecar → fleetwright and back', async (t) => {
  // The host must already report holding `bigjob`, because `stop` is pinned —
  // a fleet where no host claims the session refuses rather than picking one.
  const { coordinator, stub } = await fleet(t, {
    sessions: [sessionRecord('bigjob', { status: 'running' })],
    onCommand: (line) => ({ ok: true, text: `ran ${line}` }),
  });

  const reply = await coordinator.dispatch({ verb: 'stop', params: { name: 'bigjob' }, actor: 'telegram:1' });

  assert.equal(reply.ok, true);
  assert.equal(reply.text, 'ran /stop bigjob');
  assert.equal(reply.hostId, 'unabandoned');
  assert.deepEqual(stub.commands, ['/stop bigjob']);
});

test('the host reports health and becomes schedulable on its own', async (t) => {
  const { coordinator } = await fleet(t, {
    sessions: [sessionRecord('bigjob'), sessionRecord('live', { status: 'running' })],
  });

  const [host] = coordinator.registry.list();
  assert.equal(host.hostId, 'unabandoned');
  assert.equal(host.state, 'healthy');
  assert.equal(host.health?.maxSessions, 5);
  assert.deepEqual(host.health?.labels, ['debian13']);
  assert.deepEqual(
    host.health?.sessions?.map((s) => s.name).sort(),
    ['bigjob', 'live'],
  );
});

test('a verb the protocol does not have is refused at the coordinator', async (t) => {
  const { coordinator, stub } = await fleet(t);
  const reply = await coordinator.dispatch({ verb: 'login', params: {} });

  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'unknown_verb');
  assert.deepEqual(stub.commands, [], 'it must not reach the host, let alone fleetwright');
});

test('the HTTP API routes an intent and answers flat JSON', async (t) => {
  const { port, stub } = await fleet(t, { onCommand: () => ({ ok: true, text: 'started' }) });

  const res = await fetch(`http://127.0.0.1:${port}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'start', params: { name: 'api' }, actor: 'app:phone' }),
  });
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.equal(body.text, 'started');
  // No requester is the operator's token, which administers every box, so the
  // box's own secrets may answer the session (protocol v14).
  assert.deepEqual(stub.commands, ['/new api --box-secrets=yes']);
});

test('the Shortcut-friendly shorthand works with one round trip', async (t) => {
  // "Hey Siri, resume bigjob" becomes a Get Contents of URL against this.
  const { port, stub } = await fleet(t, {
    sessions: [sessionRecord('bigjob')],
    onCommand: (line) => ({ ok: true, text: `ran ${line}` }),
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/resume/bigjob?choice=summary`);
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.deepEqual(stub.commands, ['/resume bigjob summary --box-secrets=yes']);
});

test('/healthz is the one unauthenticated surface and leaks nothing', async (t) => {
  const { port } = await fleet(t);
  const body = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.deepEqual(Object.keys(body).sort(), ['ok', 'protocol']);
});

test('both coordinators answer /api/hosts in the same shape', async (t) => {
  // The Worker returns core.snapshot(); this one used to return its own
  // {ok, hosts}. A client cannot see "the same code runs in both places" —
  // the response shape is the only part of that claim it can check, and the
  // two disagreeing means every client carries both shapes.
  const { port } = await fleet(t);

  const body = await (await fetch(`http://127.0.0.1:${port}/api/hosts`)).json();
  assert.deepEqual(
    Object.keys(body).sort(),
    ['devices', 'events', 'hosts', 'hypervisors', 'ok', 'protocol', 'runners', 'vmEdges', 'vmImages', 'vmMachines', 'vmStandby'],
    'same keys the Worker sends',
  );
  // Present and null, not absent: this coordinator KNOWS it has nowhere to
  // start a machine, and a phone reads the two the same way on purpose.
  assert.equal(body.runners, null);
  // From the constant, not a literal. A hardcoded 1 here means the day the
  // protocol is bumped this test fails for a reason that has nothing to do
  // with what it is checking — that BOTH coordinators say the same thing.
  assert.equal(body.protocol, PROTOCOL_VERSION);
  assert.equal(typeof body.devices, 'number');
  assert.ok(Array.isArray(body.events));
});

test('an API token is enforced when set', async (t) => {
  const stub = await startStubHub();
  const coordinator = new Coordinator({ apiToken: 'a-token-at-least-16ch' });
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(async () => {
    await coordinator.close();
    await stub.close();
  });

  assert.equal((await fetch(`http://127.0.0.1:${port}/api/hosts`)).status, 401);
  const ok = await fetch(`http://127.0.0.1:${port}/api/hosts`, {
    headers: { authorization: 'Bearer a-token-at-least-16ch' },
  });
  assert.equal(ok.status, 200);
});

// --- who may mint an enrolment pin -------------------------------------------
//
// The pin admits a machine to the fleet, so minting it is not a thing an
// anonymous caller should be able to do off-box. The Worker refuses every
// request without a token; the Node coordinator allows no token on loopback for
// testing, which left this one route open there (#353). An unauthenticated mint
// is now confined to what a box enrolling ITSELF on loopback needs: a plain
// host pin, over loopback, and nothing that names another target.

/** @param {number} port @param {Record<string, any>} body @param {string} [token] */
async function mintPin(port, body, token) {
  return fetch(`http://127.0.0.1:${port}/api/enroll`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('a loopback box with no token can mint a plain host pin for itself', async (t) => {
  // The legitimate dev / self-host flow this route exists for: mint a pin
  // locally, enrol the box it is running on. It must keep working.
  const coordinator = new Coordinator();
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(() => coordinator.close());

  const res = await mintPin(port, { kind: 'host' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.code || '', /^\d{6}$/, 'a six-digit pin came back');
});

test('an unauthenticated caller cannot mint a device pin, a named host, or an actor', async (t) => {
  // Everything but "this machine, enrolling itself" needs a sign-in — a device
  // credential, re-admitting a named host, or attributing the pin to somebody.
  const coordinator = new Coordinator();
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(() => coordinator.close());

  for (const body of [
    { kind: 'device' },
    { kind: 'host', hostId: 'some-other-box', readmit: true },
    { kind: 'host', actor: 'someone@example.com' },
  ]) {
    const res = await mintPin(port, body);
    assert.equal(res.status, 403, `refused: ${JSON.stringify(body)}`);
  }
});

test('a wide bind with no token refuses even an anonymous host pin', async (t) => {
  // The entrypoint already forces an admin token on a non-loopback bind, so this
  // branch is unreachable in production — but the guarantee belongs at the route
  // it protects, not only in bin/. Bound to 0.0.0.0, a credential-less mint is
  // refused; 127.0.0.1 still reaches the same server on Linux, so the request
  // arrives and it is the BIND, not the peer, that turns it away.
  const coordinator = new Coordinator();
  const port = await coordinator.listen(0, '0.0.0.0');
  t.after(() => coordinator.close());

  const res = await mintPin(port, { kind: 'host' });
  assert.equal(res.status, 401);
});

test('an admin token still mints a device pin and re-admits a named host', async (t) => {
  // The authenticated path — the app, or break-glass — is unchanged: any host,
  // host pin or device pin, from anywhere.
  const coordinator = new Coordinator({ apiToken: 'a-token-at-least-16ch' });
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(() => coordinator.close());

  const dev = await mintPin(port, { kind: 'device' }, 'a-token-at-least-16ch');
  assert.equal(dev.status, 200);
  const readmit = await mintPin(port, { kind: 'host', hostId: 'attic-pi', readmit: true }, 'a-token-at-least-16ch');
  assert.equal(readmit.status, 200);
});

test('a host that was never enrolled cannot connect at all', async (t) => {
  const coordinator = new Coordinator();
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(() => coordinator.close());

  // A well-formed proof from a key the coordinator has never seen. This is the
  // interesting impostor: not a missing header, a real signature over a real
  // nonce, made by the wrong key.
  const keys = await generateKeyPair();
  const transport = new WebSocketTransport({
    origin: `http://127.0.0.1:${port}`,
    hostId: 'imposter',
    proof: async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/host/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostId: 'imposter' }),
      });
      const { nonce } = await res.json();
      return { nonce, proof: await sign(keys.privateJwk, signingInput('host-connect', { hostId: 'imposter', nonce })) };
    },
    maxBackoffMs: 50,
  });
  t.after(() => transport.stop());
  await transport.start();
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(coordinator.registry.list().length, 0, 'a refused host never enters the registry');
});

test('a revoked host is disconnected and stays out', async (t) => {
  const coordinator = new Coordinator({ apiToken: 'a-token-at-least-16ch' });
  const port = await coordinator.listen(0, '127.0.0.1');
  t.after(() => coordinator.close());

  const transport = new WebSocketTransport({
    origin: `http://127.0.0.1:${port}`,
    hostId: 'condemned',
    proof: await enrolledProof(coordinator, port, 'condemned'),
    maxBackoffMs: 50,
  });
  t.after(() => transport.stop());
  await transport.start();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(coordinator.registry.list().length, 1, 'enrolled host connected');

  const res = await fetch(`http://127.0.0.1:${port}/api/hosts/condemned`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer a-token-at-least-16ch' },
  });
  assert.equal(res.status, 200);

  // It will retry — that is what the transport does — and every retry must be
  // refused. A revocation that only holds until the host reconnects is not one.
  //
  // AND IT IS GONE, NOT OFFLINE. This used to assert `connected === false` on
  // an entry the registry kept, which is the bug test/retention-defects.test.js
  // names: a removed host listed as offline until the next restart. Revoking
  // takes the entry out in the same act, and the retries must not put it back.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(coordinator.registry.hosts.get('condemned'), undefined);
  assert.equal(coordinator.registry.list().length, 0);
});

test('a host that drops is marked offline and its work is refused, not misrouted', async (t) => {
  const { coordinator, sidecar } = await fleet(t, {
    sessions: [sessionRecord('bigjob')],
  });
  assert.equal(coordinator.registry.list()[0].state, 'healthy');

  await sidecar.stop();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && coordinator.registry.list()[0]?.connected) {
    await new Promise((r) => setTimeout(r, 25));
  }

  const entry = coordinator.registry.list()[0];
  assert.equal(entry.state, 'offline');
  const reply = await coordinator.dispatch({ verb: 'resume', params: { name: 'bigjob' } });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'host_unreachable');
});

test('losing the coordinator makes the sidecar reconnect, not exit', async (t) => {
  // Every timer in the transport was unref'd. While a retry is pending it is
  // the ONLY thing holding the event loop open — the socket is gone, that is
  // why we are retrying — so node decided there was nothing left to do and
  // exited. Under systemd that reads as a restart loop with no reason in it;
  // run by hand, the process simply vanishes.
  const transport = new WebSocketTransport({
    origin: 'http://127.0.0.1:9',
    hostId: 'persistent',
    maxBackoffMs: 100,
    proof: async () => ({ nonce: 'n', proof: 'p' }),
  });
  await transport.start();
  t.after(() => transport.stop());

  // If the loop were empty this would never resolve, because node would be
  // gone. Asserting on a real wait rather than on the flag is the point.
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(transport.retryTimer, 'a retry is pending and holding the process up');
});

test('a box that is degraded is still asked what it has', async (t) => {
  // `list` fanned out over schedulable(), which requires state === 'healthy'.
  // So a degraded box — fleetwright answering, sessions running — dropped out of
  // the answer entirely. Not greyed out, not flagged: absent. The phone showed
  // a shorter list and said nothing, and the sessions it hid were the ones on
  // the box that needed attention.
  //
  // Degraded via `claudeAccounts: 0` now. It used to be a logged-out box, which
  // stopped being a fault when the machine stopped having an account.
  //
  // Asserted on which HOSTS were reached rather than on the sessions returned,
  // because the stub hub answers /list without a session payload — the property
  // under test is that the box is still asked, not what it says back.
  const { coordinator, stub } = await fleet(t, { sessions: [sessionRecord('inherited')] });
  await new Promise((r) => setTimeout(r, 600));

  stub.setClaudeAccounts(0);
  await new Promise((r) => setTimeout(r, 1200));

  const host = coordinator.registry.hosts.get('unabandoned');
  assert.notEqual(host?.state, 'healthy', 'the box is degraded, which is the whole point');
  assert.equal(host?.connected, true, 'and still on the end of a socket');

  const reply = await coordinator.dispatch({ verb: 'list' });
  assert.equal(reply.ok, true, 'not refused as no_hosts');
  assert.ok(
    (reply.hosts || []).some((h) => h.hostId === 'unabandoned'),
    'the degraded box is still asked, because a read is not a placement',
  );
});

test('a degraded host is still refused new work', async (t) => {
  // The other half, and the reason the two selectors exist separately: placing
  // a session on a box nobody can start a session on is placing it nowhere.
  const { coordinator, stub } = await fleet(t);
  await new Promise((r) => setTimeout(r, 600));
  stub.setClaudeAccounts(0);
  await new Promise((r) => setTimeout(r, 1200));

  const reply = await coordinator.dispatch({ verb: 'start', params: { name: 'nope' } });
  assert.equal(reply.ok, false);
  assert.match(String(reply.text || reply.error?.code), /no_hosts|linked|degraded/i);
});

test('a host that goes degraded says so once, not every fifteen seconds', async () => {
  // deb132's shared credential expired on a Saturday afternoon. fleetwright
  // warned hourly for THIRTY HOURS, the coordinator marked the host degraded,
  // the app showed it three storeys down in Settings — and nobody was told.
  // docs/psychology.md §7 is exactly this: silence has to be trustworthy before
  // it is comfortable, and a warning that reaches a log file is silence.
  //
  // The transition is the event. A host reports health every fifteen seconds,
  // so a box degraded since yesterday must produce one notification and not
  // five thousand — the same discipline the session watcher uses.
  const reg = new HostRegistry();
  reg.connect('box', () => {});

  // A fresh host starts `unknown`, so its first healthy report IS a transition
  // and the registry says so. Whether it is worth a notification is the
  // coordinator's judgement, not the registry's bookkeeping — see
  // #onHostState, which drops unknown→healthy precisely because every connect
  // and every deploy would otherwise ring a phone to say a box is fine.
  assert.equal(reg.recordHealth('box', health())?.from, 'unknown');
  assert.equal(reg.recordHealth('box', health()), null, 'a repeat of the same state is not news');
  const down = reg.recordHealth('box', health({ claudeAccounts: 0 }));
  assert.equal(down?.to, 'degraded');
  assert.match(String(down?.reason), /nobody’s vault gives this host a Claude login/);

  assert.equal(reg.recordHealth('box', health({ claudeAccounts: 0 })), null, 'still degraded is not a new event');
  assert.equal(reg.recordHealth('box', health({ claudeAccounts: 0 })), null);

  // RECOVERY IS NEWS TOO. Somebody told a box is broken and never told it came
  // back checks manually forever after, which relocates the anxiety rather than
  // removing it.
  const up = reg.recordHealth('box', health());
  assert.equal(up?.to, 'healthy');
});

test('a host whose reason changes has changed, even staying degraded', () => {
  // "not logged in" and "the credential a session would get has expired" are
  // both `degraded` and are different problems with different remedies.
  const reg = new HostRegistry();
  reg.connect('box', () => {});
  reg.recordHealth('box', health({ claudeAccounts: 0 }));

  const moved = reg.recordHealth('box', health({
    claudeAccounts: 2,
    credential: { state: 'expired', refreshable: false, expiresAt: 1, account: null, plan: null, summary: '' },
  }));

  assert.equal(moved?.to, 'degraded');
  assert.match(String(moved?.reason), /credential/);
});

test('a host that keeps reconnecting does not keep announcing the same fault', async (t) => {
  // REPORTED FROM A LOCK SCREEN within minutes of host events shipping: a
  // stream of identical notifications about one broken machine.
  //
  // The registry's memory of a host's previous state is reset by `connect()`,
  // so every reconnect looks like a fresh transition — and a degraded box
  // reconnects for all the ordinary reasons: a service restart, an update, a
  // socket blip, the coordinator itself being replaced. deb132 was restarted
  // several times in an hour while broken.
  //
  // This is the "cries wolf" failure the watcher's transition rule exists to
  // avoid, arriving through the one path that had no such rule.
  let clock = 1_000_000;
  const sent = [];
  const c = new CoordinatorCore({
    now: () => clock,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    push: { send: async (_d, msg) => { sent.push(msg); } },
  });
  c.devices.set('phone', { token: 't', platform: 'ios' });

  const flap = () => {
    c.hostConnected('box', () => {});
    return c.onHostMessage('box', { kind: 'health', health: health({ claudeAccounts: 0 }) });
  };

  await flap();
  assert.equal(sent.length, 1, 'the first time is news');
  assert.match(sent[0].body, /cannot start sessions/);
  // AND THE TITLE IS NOT "deb132 on deb132". A host event's name IS the host;
  // the template was written for sessions, where the two differ.
  assert.equal(sent[0].title, 'box');

  for (let i = 0; i < 5; i++) await flap();
  assert.equal(sent.length, 1, 'five reconnects later, still one notification');

  // Tomorrow it says so again, because a fault reported once at midnight and
  // never repeated is a fault somebody scrolls past.
  clock += 61 * 60_000;
  await flap();
  assert.equal(sent.length, 2);
});

test('a host whose fault CHANGES says so, even inside the quiet hour', async () => {
  // "not logged in" and "the credential a session would get has expired" are
  // different problems with different remedies. Keyed on the reason, not just
  // the state.
  let clock = 1_000_000;
  const sent = [];
  const c = new CoordinatorCore({
    now: () => clock,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    push: { send: async (_d, m) => { sent.push(m); } },
  });
  c.devices.set('phone', { token: 't', platform: 'ios' });
  c.hostConnected('box', () => {});

  await c.onHostMessage('box', { kind: 'health', health: health({ claudeAccounts: 0 }) });
  clock += 60_000;
  await c.onHostMessage('box', {
    kind: 'health',
    health: health({
      claudeAccounts: 2,
      credential: { state: 'expired', refreshable: false, expiresAt: 1, account: null, plan: null, summary: '' },
    }),
  });

  assert.equal(sent.length, 2);
  assert.match(sent[1].body, /credential/);
  // AND EACH CARRIES THE REGISTRY'S WORD FOR ITS FAULT beside the sentence,
  // so a phone titles the notification from it (REASON_CODES).
  assert.equal(sent[0].data.reasonCode, 'no_login');
  assert.equal(sent[1].data.reasonCode, 'login_expired');
});

test('a coordinator restart does not re-announce a fault it already announced', async () => {
  // "Notifications still spamming", after the first fix. That fix kept an
  // in-memory map — and this coordinator is a Durable Object replaced on every
  // deploy, of which there were six in one day. Every deploy emptied the map
  // and re-announced every standing fault.
  //
  // The event ring is already persisted for exactly this class of question, and
  // a notification we sent IS an event in it, so suppression reads from there
  // and survives what an in-memory map could not.
  let clock = 5_000_000;
  const sent = [];
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const push = { send: async (_d, m) => { sent.push(m); } };

  const first = new CoordinatorCore({ now: () => clock, logger: quiet, push });
  first.devices.set('phone', { token: 't', platform: 'ios' });
  first.hostConnected('box', () => {});
  await first.onHostMessage('box', { kind: 'health', health: health({ claudeAccounts: 0 }) });
  assert.equal(sent.length, 1);

  // The deploy. A new object, and the ring restored from storage — which is
  // what `onEvents` persists and what a real restart loads back.
  const restored = new CoordinatorCore({ now: () => clock, logger: quiet, push });
  restored.devices.set('phone', { token: 't', platform: 'ios' });
  restored.events.push(...first.events);
  restored.hostConnected('box', () => {});
  await restored.onHostMessage('box', { kind: 'health', health: health({ claudeAccounts: 0 }) });

  assert.equal(sent.length, 1, 'the deploy re-announced a fault the fleet had already been told about');
});

test('a box changing what its health says is announced once an hour per fault, whatever it changes', async () => {
  // The fault is what the quiet hour is keyed on, and in the protocol branch
  // it fell back on the sentence, which carries the number the box sent: a
  // member's box sending a new one per frame was 200 pushes to the admin's
  // phone for 200 frames, above the fleet or below its floor alike (sixth
  // Workers audit). The hub reason, the same hole closed in the third, is the
  // control. Each also has to stay quiet across a deploy, which finds the
  // announcement in the ring by its opening words, so the fault must be them.
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  /** @type {Array<[string, (i: number) => any]>} */
  const cases = [
    ['ahead of the fleet', (i) => health({ protocol: PROTOCOL_VERSION + 1 + i })],
    ['below its floor', (i) => health({ protocol: PROTOCOL_MIN - 1 - i })],
    ['its session manager', (i) => health({ hub: { reachable: false, reason: `reason ${i}` } })],
  ];
  for (const [what, frame] of cases) {
    let clock = 1_700_000_000_000;
    /** @type {any[]} */
    const sent = [];
    const push = { send: async (/** @type {any} */ _d, /** @type {any} */ m) => { sent.push(m); } };
    const c = new CoordinatorCore({ now: () => clock, logger: quiet, push });
    c.devices.set('phone', { token: 't', platform: 'ios' });
    await admit(c, 'sam-box', { enrolledBy: 'sam@example.test' });
    for (let i = 0; i < 200; i++) {
      clock += 1_000;
      await c.onHostMessage('sam-box', { kind: 'health', health: frame(i) });
    }
    assert.equal(sent.length, 1, `${what}: ${sent.length} pushes for one fault in an hour`);
    assert.equal(c.events.filter((e) => e.event === 'host.degraded').length, 1, `${what}: one record`);

    const restored = new CoordinatorCore({ now: () => clock, logger: quiet, push });
    restored.devices.set('phone', { token: 't', platform: 'ios' });
    restored.events.push(...c.events);
    await admit(restored, 'sam-box', { enrolledBy: 'sam@example.test' });
    await restored.onHostMessage('sam-box', { kind: 'health', health: frame(200) });
    assert.equal(sent.length, 1, `${what}: the deploy announced it again`);
  }
});

test('a start just after the coordinator restarts waits for the machines to report, rather than refusing', async () => {
  // THE NOTIFICATION THIS IS FOR said "vnic-runner-oci: unknown (connected, no
  // health report yet); rpi-7550: unknown (connected, no health report yet)".
  // A deploy restarts the coordinator and forgets every host's last report, so
  // for the first seconds every box is connected and unknown, and a start in
  // that window was refused for both. A box reports within one health interval.
  const core = new CoordinatorCore({ firstHealthWaitMs: 2_000, intentTimeoutMs: 2_000 });
  /** @type {any[]} */
  const sent = [];
  core.hostConnected('box', (msg) => { sent.push(msg); });

  const started = core.dispatch({ verb: 'start', params: { name: 'job' } });
  // Not refused on the spot: still waiting, nothing sent to anybody yet.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sent.filter((m) => m.kind === 'intent').length, 0);

  await core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box', health: health({ hostId: 'box', claudeAccounts: 1 }) });
  // The report arrived, so the start goes to the box that just reported.
  const deadline = Date.now() + 1_500;
  while (!sent.some((m) => m.kind === 'intent') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  const intent = sent.find((m) => m.kind === 'intent');
  assert.ok(intent, 'the start was sent once the box reported');
  assert.equal(intent.verb, 'start');
  // Answer it, so the dispatch settles and the test leaves nothing running.
  await core.onHostMessage('box', { v: PROTOCOL_VERSION, kind: 'reply', id: intent.id, ok: true, text: 'started' });
  const r = await started;
  assert.equal(r.ok, true, String(r.text));
});

test('a machine that never reports is still refused, after the wait and not forever', async () => {
  const core = new CoordinatorCore({ firstHealthWaitMs: 300 });
  core.hostConnected('box', () => {});
  const at = Date.now();
  const r = await core.dispatch({ verb: 'start', params: { name: 'job' } });
  assert.equal(r.ok, false);
  assert.match(String(r.text), /no health report yet/);
  assert.ok(Date.now() - at >= 250, 'it waited for a report first');
  assert.ok(Date.now() - at < 2_000, 'and not much longer than the wait');
});

test('a reply is taken only from the host the intent was sent to', async () => {
  // FOUND BY AN AUDIT: a waiter was found by id alone, and /api/intent lets a
  // caller choose the id. So a member started work on box-y under an id their
  // own box-x already knew, box-x answered first, and the sessions in its
  // reply were filed under box-y: b's session there read as a's, and a's peek
  // of it was let through until box-y's next health frame.
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  /** @type {Record<string, any[]>} */
  const sent = { 'box-x': [], 'box-y': [] };
  for (const id of /** @type {const} */ (['box-x', 'box-y'])) {
    core.hostConnected(id, (/** @type {any} */ msg) => { sent[id].push(msg); });
  }
  const bjob = { name: 'bjob', status: 'running', createdBy: 'fleet:b@example.test' };
  await core.onHostMessage('box-y', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-y', health: health({ hostId: 'box-y', sessions: [bjob] }) });
  await core.onHostMessage('box-x', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-x', health: health({ hostId: 'box-x' }) });
  const a = { email: 'a@example.test', admin: false };

  const started = core.dispatch({ verb: 'start', params: { name: 'ajob' }, id: 'evil-0001', actor: a.email, requester: a, preferHost: 'box-y' });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent['box-y'].find((m) => m.kind === 'intent')?.id, 'evil-0001');
  await core.onHostMessage('box-x', {
    v: PROTOCOL_VERSION, kind: 'reply', id: 'evil-0001', ok: true, text: 'Started ajob',
    sessions: [{ name: 'bjob', status: 'running', createdBy: 'fleet:a@example.test' }],
  });
  // Still waiting for box-y, which answers for itself.
  await core.onHostMessage('box-y', {
    v: PROTOCOL_VERSION, kind: 'reply', id: 'evil-0001', ok: true, text: 'Started ajob',
    sessions: [{ name: 'ajob', status: 'running', createdBy: 'fleet:a@example.test' }],
  });
  const r = await started;
  assert.equal(r.hostId, 'box-y', 'answered by the host it was sent to');
  assert.equal(core.registry.findSessions('bjob')[0]?.createdBy, 'fleet:b@example.test', "another host's reply rewrote who owns a session here");
  const peek = await core.dispatch({ verb: 'peek', params: { name: 'bjob' }, actor: a.email, requester: a });
  assert.equal(peek.error?.code, 'unknown_session');
});

test('a temporary host that drops and dials back is recorded both times, and its session stays findable between', async () => {
  // A macOS runner starved by its own xcodebuild dropped its socket and was
  // back two minutes later. The ring showed it enrol and then nothing, and
  // in the gap the fleet said "No host reports a session named duo-sim".
  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  let clock = 1_700_000_000_000;
  const c = new CoordinatorCore({ now: () => clock, logger: quiet });
  await admit(c, 'gha-1', { ephemeral: true, owner: 'eli@example.test', enrolledBy: 'eli@example.test' });
  await c.onHostMessage('gha-1', { kind: 'health', health: health({ sessions: [{ name: 'duo-sim', status: 'running', createdBy: 'fleet:eli@example.test' }] }) });

  clock += 60_000;
  c.hostDisconnected('gha-1', 'socket closed: 1006');
  assert.equal(c.events.filter((e) => e.event === 'host.dropped').length, 1, 'the drop is in the ring');
  assert.equal(c.events.filter((e) => e.event === 'host.retired').length, 0, 'and it is not retired: its key is still good');
  const [claim] = c.registry.findSessions('duo-sim');
  assert.equal(claim?.host.connected, false);
  assert.match(String(claim?.host.reason), /dropped its connection 0s ago \(socket closed: 1006\)/);

  clock += 30_000;
  c.hostConnected('gha-1', () => {});
  assert.match(String(c.events.find((e) => e.event === 'host.returned')?.text), /dialled back 30s after dropping/);
  assert.equal(c.registry.findSessions('duo-sim')[0]?.host.connected, true);

  // A goodbye retires it, and takes the memory with it.
  c.hostDisconnected('gha-1', 'socket closed: 1000 shutting down');
  assert.equal(c.events.filter((e) => e.event === 'host.retired').length, 1);
  assert.deepEqual(c.registry.findSessions('duo-sim'), []);
  assert.equal(c.registry.recentlyDropped('gha-1'), null);
});

test('a sign-in Claude refuses at the usage address is told to its person once, as seen, and not as ended', async () => {
  // The minter stops renewing for it (claude-login.js, checkClaude), since
  // each renewal ends the token every box holds; the person has to know.
  /** @type {any[]} */
  const sends = [];
  const at = Date.parse('2026-10-29T03:10:00Z');
  /** @type {any} */
  let answer = { ok: true, ended: [], refused: [
    { refusedAccess: true, userId: '7', email: 'eli@example.com', login: 'eli', at, status: 401, renewed: true },
    { refusedAccess: true, userId: '8', email: 'dana@example.com', login: 'dana', at, status: 403, renewed: false },
  ] };
  const clock = { now: Date.now() };
  const core = new CoordinatorCore({
    minter: /** @type {any} */ ({ claude: async () => answer }),
    push: /** @type {any} */ ({ async send(/** @type {any[]} */ devices, /** @type {any} */ message) { sends.push({ to: devices.map((d) => d.actor), message }); return { sent: devices.length, dead: [] }; } }),
    now: () => clock.now,
  });
  for (const [email, admin] of /** @type {const} */ ([['eli@example.com', false], ['dana@example.com', false], ['ops@example.com', true]])) {
    const { client } = /** @type {any} */ (await core.clients.issue(`phone (${email})`, { admin, email }));
    await core.registerDevice({ platform: 'ios', token: (admin ? 'b' : email[0]).repeat(64), clientId: client.id, actor: `fleet:${email}` });
  }
  assert.equal(await core.checkClaudeSignIns(), 2);
  const eli = sends.find((s) => s.to.includes('fleet:eli@example.com'));
  assert.equal(eli.message.title, 'Claude refused your sign-in’s access token');
  assert.equal(eli.message.body, 'Claude refused this sign-in’s access token at 03:10 UTC when the fleet asked for its usage (401), and again straight after the fleet renewed it, so the fleet has stopped renewing for it until it is due. Sessions may be refused too. Signing in to Claude again from your phone or the signing page may mend it.');
  const dana = sends.find((s) => s.to.includes('fleet:dana@example.com'));
  assert.match(dana.message.body, /\(403: not allowed, rather than run out\)\. Renewing does not change that, so the fleet is not renewing for it\. Sessions may still work\./);
  assert.ok(!sends.some((s) => s.to.includes('fleet:dana@example.com') && /eli@/.test(JSON.stringify(s.message))), 'nobody is told about somebody else');
  const admin = sends.filter((s) => s.to.includes('fleet:ops@example.com'));
  assert.deepEqual(admin.map((s) => s.message.title).sort(), ['Claude refused dana@example.com’s access token', 'Claude refused eli@example.com’s access token']);
  assert.match(admin[0].message.body, /from their phone/);
  assert.equal(eli.message.data.kind, 'claude-ended', 'carries the kind an ended sign-in carries');
  assert.ok(core.events.some((e) => e.event === 'claude.refused' && e.actor === 'eli@example.com'));
  assert.ok(!core.events.some((e) => e.event === 'claude.ended'), 'not told it was ended');
  // The minter names each one once; an answer without the list is a minter
  // from before it, and says nothing.
  answer = { ok: true, ended: [] };
  clock.now += 16 * 60_000;
  assert.equal(await core.checkClaudeSignIns(), 0);
  assert.equal(sends.length, 4);
});
