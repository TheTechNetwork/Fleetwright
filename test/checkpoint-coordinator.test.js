// Checkpoint commits in the coordinator (protocol 35, docs/checkpoints.md):
// which machine a start with a checkpoint may go to, what happens to the
// setting while a start waits for a machine that does not exist yet, and
// what the fleet makes of a machine's word that a checkpoint was not pushed.
//
//   node --test test/checkpoint-coordinator.test.js
//
// Through `dispatch`, with what would have gone to each machine written down
// instead of sent: the test of "refused, never sent with the setting
// dropped" is what is in that list.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore, checkpointEventText, HELD_START_KEYS } from '../src/fleet/coordinator/core.js';
import { PROTOCOL_VERSION, VERBS } from '../src/fleet/protocol/intents.js';
import { CHECKPOINT_PROTOCOL, CHECKPOINT_WHY } from '../src/fleet/protocol/checkpoint.js';

const eli = { email: 'eli@example.com', admin: true };
const quiet = { info() {}, warn() {}, error() {} };

/**
 * A fleet of machines, each speaking a protocol and saying (or not) whether
 * it takes checkpoints.
 * @param {Array<[string, number, Record<string, unknown>?]>} boxes
 * @param {Record<string, unknown>} [opts]
 */
function fleet(boxes, opts = {}) {
  const core = new CoordinatorCore({ logger: quiet, ...opts });
  for (const [hostId, protocol, over] of boxes) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, /** @type {any} */ ({ hub: { reachable: true }, protocol, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true, sessions: [], ...over }));
  }
  /** @type {Array<{ hostId: string, verb: string, params: any }>} */
  const sent = [];
  core.send = /** @type {any} */ (async (/** @type {any} */ host, /** @type {any} */ spec) => {
    sent.push({ hostId: host.hostId, verb: spec.verb, params: spec.params });
    return spec.verb === 'start' ? { ok: true, text: 'Started "job".', sessions: [{ name: 'job', status: 'running' }] } : { ok: true, text: 'Asked GitHub.' };
  });
  const start = (/** @type {Record<string, unknown>} */ params, /** @type {string} */ host = '') =>
    core.dispatch({ verb: 'start', params: { task: 'Fix it.', ...params }, actor: eli.email, requester: eli, ...(host ? { preferHost: host } : {}) });
  return { core, sent, start };
}
const setting = { checkpointBranch: 'cloud-work', checkpointEvery: 15 };

test('a machine too old for checkpoints is refused by name and sent nothing: never the start with the setting dropped', async () => {
  const { sent, start } = fleet([['box-34', CHECKPOINT_PROTOCOL - 1, { checkpoints: true }], ['box-35', PROTOCOL_VERSION, { checkpoints: true }]]);
  const old = await start(setting, 'box-34');
  assert.deepEqual([old.error?.code, old.text], ['host_outdated',
    'box-34 is too old to push checkpoints — it speaks protocol 34, and this needs 35. It would start the session and never push its work. Update it, pick another machine, or start without a checkpoint.']);
  // The public switch alone, or the interval alone past the check, is the same refusal: nothing signed is dropped.
  for (const params of [{ ...setting, checkpointPublic: 'yes' }, { checkpointBranch: 'cloud-work' }]) assert.equal((await start(params, 'box-34')).error?.code, 'host_outdated');
  assert.deepEqual(sent, [], 'a start was sent to a machine that cannot take its checkpoint');
  // Without one it goes, as it always did.
  assert.equal((await start({}, 'box-34')).ok, true);
  assert.deepEqual(sent.map((s) => [s.hostId, 'checkpointBranch' in s.params]), [['box-34', false]]);
  // And the machine on 35 is sent all three, as they were asked for.
  const now = await start({ ...setting, checkpointPublic: 'yes' }, 'box-35');
  assert.equal(now.ok, true, now.text);
  assert.deepEqual(sent[1], { hostId: 'box-35', verb: 'start', params: { task: 'Fix it.', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: 'yes', boxSecrets: 'yes' } });
});

test('a machine that says it cannot push checkpoints, or has not said, is refused in its own reason', async () => {
  const { sent, start } = fleet([
    ['win', PROTOCOL_VERSION, { checkpoints: false, checkpointsWhy: 'windows' }],
    ['bare', PROTOCOL_VERSION, { checkpoints: false, checkpointsWhy: 'no-git' }],
    ['vague', PROTOCOL_VERSION, { checkpoints: false, checkpointsWhy: 'it would rather not' }],
    ['silent', PROTOCOL_VERSION, {}],
    // A machine under 35 that claims it can is not believed: it could not be sent the setting anyway.
    ['boastful', CHECKPOINT_PROTOCOL - 1, { checkpoints: true }],
  ]);
  const said = async (/** @type {string} */ host) => { const r = await start(setting, host); return [r.error?.code, r.text]; };
  assert.deepEqual(await said('win'), ['no_checkpoints', 'win cannot push checkpoints: A Windows machine is given no repository tokens yet, so it cannot push checkpoints. Pick another machine, or start without a checkpoint. Nothing was started.']);
  assert.deepEqual(await said('bare'), ['no_checkpoints', 'bare cannot push checkpoints: git is not installed on this machine, so it cannot push checkpoints. Pick another machine, or start without a checkpoint. Nothing was started.']);
  assert.deepEqual(await said('vague'), ['no_checkpoints', 'vague cannot push checkpoints. Pick another machine, or start without a checkpoint. Nothing was started.']);
  assert.deepEqual(await said('silent'), ['no_checkpoints', 'silent has not said whether it can push checkpoints, so nothing was started there with one. Pick another machine, or start without a checkpoint.']);
  assert.equal((await said('boastful'))[0], 'host_outdated');
  assert.deepEqual(sent, []);
});

test('with no machine named, a start with a checkpoint goes where one can be pushed, though another has more room', async () => {
  const { sent, start } = fleet([
    ['roomy-34', CHECKPOINT_PROTOCOL - 1, { free: 5 }],
    ['roomy-silent', PROTOCOL_VERSION, { free: 5 }],
    ['able', PROTOCOL_VERSION, { free: 1, running: 4, checkpoints: true }],
  ]);
  const r = await start(setting);
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(sent.map((s) => [s.hostId, s.params.checkpointBranch]), [['able', 'cloud-work']]);
  // Without a checkpoint the most room wins, as for any start.
  await start({});
  assert.notEqual(sent[1].hostId, 'able');
});

test('a checkpoint setting that cannot be one is refused in words before any machine is chosen', async () => {
  const { sent, start } = fleet([['box', PROTOCOL_VERSION, { checkpoints: true }]]);
  const refused = /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{ checkpointEvery: 15 }, /^A checkpoint interval needs a branch to push to\./],
    [{ checkpointPublic: 'yes' }, /^Allowing a public repository says where checkpoints may go, and this start names no checkpoint branch\./],
    [{ checkpointBranch: 'main' }, /start\.checkpointBranch is not in the form a branch of its own, like cloud-work \(not main, master, HEAD or gh-pages\)/],
    [{ checkpointBranch: 'cloud-work', checkpointEvery: 2 }, /checkpointEvery/],
  ]);
  for (const [params, says] of refused) {
    const r = await start(params, 'box');
    assert.equal(r.error?.code, 'bad_params', JSON.stringify(params));
    assert.match(String(r.text), says);
  }
  assert.deepEqual(sent, []);
});

test('a start held for a new machine keeps its checkpoint setting, and starts with it when the machine joins', async () => {
  // THE MACHINE THIS EXISTS FOR. A temporary machine takes its work with it
  // when it ends, and a start asked for with one waits on a ticket until the
  // machine has joined. What was kept of that start was four names, so the
  // checkpoint was dropped exactly here, and the session started without it.
  const { core, sent } = fleet([['deb14', 6, {}]], { runnerRepo: 'fleet/runners' });
  const provision = (/** @type {any} */ startAfter, /** @type {string} */ platform = 'linux') =>
    core.dispatch({ verb: 'provision', params: { platform }, actor: eli.email, requester: eli, startAfter });

  // Held to `start`'s own rules before a ticket is minted.
  for (const bad of [{ task: 'x', checkpointEvery: 15 }, { task: 'x', checkpointBranch: 'main' }]) {
    assert.equal((await provision(bad)).error?.code, 'bad_params', JSON.stringify(bad));
  }
  // A Windows machine is given nobody to push as, and says so now, not after it has come up.
  const win = await provision({ task: 'x', ...setting }, 'windows');
  assert.deepEqual([win.error?.code, win.text], ['bad_params',
    'A Windows machine is given no repository tokens yet, so it cannot push checkpoints. Ask for a Linux or macOS machine, or start this session without a checkpoint. Nothing was started.']);
  assert.equal(core.runnerTickets.serialise().length, 0);

  const asked = { title: 'Build it', task: 'Build the app.', mode: 'safe', checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: 'yes' };
  // AS A PHONE WRITES IT: a held start travels beside the provision as
  // words, so the interval arrives as digits and is kept as the number the
  // wire carries. Words that are not whole digits are not an interval.
  assert.equal((await provision({ ...asked, checkpointEvery: '30m' })).error?.code, 'bad_params');
  assert.equal(core.runnerTickets.serialise().length, 0);
  const made = await provision({ ...asked, checkpointEvery: '30' });
  assert.equal(made.ok, true, made.text);
  const ticket = await core.runnerTickets.redeem(sent[0].params.ticket);
  assert.deepEqual(ticket?.start, asked, 'the ticket does not hold the start that was asked for');

  core.noteRunnerEnrolled('gha-eli-1', ticket);
  // Kept across a restart of the coordinator, like the rest of the start.
  const kept = core.serialiseRunnerStarts();
  core.runnerStarts.clear();
  core.restoreRunnerStarts(JSON.parse(JSON.stringify(kept)));
  core.registry.connect('gha-eli-1', () => {}, { ephemeral: true, owner: eli.email, actsFor: eli.email });
  await core.onHostMessage('gha-eli-1', { kind: 'health', health: { hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 1, running: 0, free: 1, labels: [], checkpoints: true } });
  await new Promise((r) => setImmediate(r));
  const starts = sent.filter((s) => s.verb === 'start');
  assert.deepEqual(starts.map((s) => [s.hostId, s.params.checkpointBranch, s.params.checkpointEvery, s.params.checkpointPublic]), [['gha-eli-1', 'cloud-work', 30, 'yes']]);

  // A NEW MACHINE THAT TURNS OUT TOO OLD is not started without it: the
  // start fails in words, on the record, and nothing is sent.
  const again = await provision(asked);
  const second = await core.runnerTickets.redeem(sent.filter((s) => s.verb === 'provision')[1].params.ticket);
  assert.equal(again.ok, true);
  core.noteRunnerEnrolled('gha-eli-2', second);
  core.registry.connect('gha-eli-2', () => {}, { ephemeral: true, owner: eli.email, actsFor: eli.email });
  await core.onHostMessage('gha-eli-2', { kind: 'health', health: { hub: { reachable: true }, protocol: CHECKPOINT_PROTOCOL - 1, maxSessions: 1, running: 0, free: 1, labels: [] } });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.filter((s) => s.verb === 'start').length, 1, 'a session was started on a machine too old for its checkpoint');
  const failed = core.events.find((e) => e.event === 'runner.start-failed');
  assert.match(String(failed?.text), /could not start on gha-eli-2: gha-eli-2 is too old to push checkpoints/);
});

test('every name kept of a held start is a parameter a person signs, so a phone can sign what the fleet will send', () => {
  // The phones sign a held start over these names (Fleet.swift, Fleet.kt). One
  // the fleet writes itself would be a name no phone could sign for.
  for (const k of HELD_START_KEYS) {
    assert.ok(VERBS.start.params[k], `${k} is not a parameter of start`);
    assert.notEqual(VERBS.start.params[k].setBy, 'fleet', `${k} is the fleet's to write, and is kept of a held start`);
  }
});

test('what a machine says of its sessions’ checkpoints is believed from 35 only, and held to its shape', () => {
  const { core } = fleet([]);
  const session = {
    name: 'job', status: 'running', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointRepo: 'acme/app', checkpointOk: false,
    checkpointWhy: 'public', checkpointText: 'acme/app is public,\nso nothing was pushed.', checkpointCommit: 'not-a-commit', checkpointWhere: 'app',
  };
  for (const [hostId, protocol] of /** @type {Array<[string, number]>} */ ([['new', PROTOCOL_VERSION], ['old', CHECKPOINT_PROTOCOL - 1]])) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, /** @type {any} */ ({ hub: { reachable: true }, protocol, sessions: [session, { name: 'plain', status: 'running' }], checkpoints: true, checkpointsWhy: 'windows' }));
  }
  const held = (/** @type {string} */ id) => /** @type {any} */ (core.registry.get(id)?.health);
  const checkpoint = (/** @type {any} */ s) => Object.fromEntries(Object.entries(s).filter(([k]) => k.startsWith('checkpoint')));
  assert.deepEqual(checkpoint(held('new').sessions[0]), {
    checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: false, checkpointRepo: 'acme/app',
    checkpointAt: null, checkpointOk: false, checkpointPushedAt: null, checkpointCommit: null, checkpointWhy: 'public',
    checkpointText: 'acme/app is public, so nothing was pushed.',
  });
  assert.deepEqual(checkpoint(held('new').sessions[1]), {}, 'a session with no checkpoint was given a checkpoint state');
  assert.deepEqual([held('new').checkpoints, 'checkpointsWhy' in held('new')], [true, false]);
  // A machine under 35 has no checkpoints, whatever its frame carries.
  assert.deepEqual(checkpoint(held('old').sessions[0]), {});
  assert.equal(held('old').sessions[0].name, 'job');
  assert.deepEqual(['checkpoints' in held('old'), 'checkpointsWhy' in held('old')], [false, false]);
});

test('a checkpoint that stopped being pushed buzzes the session’s person once, in the fleet’s words, and a machine cannot word it', async () => {
  const pushed = /** @type {any[]} */ ([]);
  const core = new CoordinatorCore({ logger: quiet, push: { send: async (/** @type {any} */ d, /** @type {any} */ m) => { pushed.push({ devices: d, message: m }); } } });
  core.devices.set('phone', { token: 't', platform: 'ios', actor: 'fleet:eli@example.com' });
  for (const [hostId, protocol] of /** @type {Array<[string, number]>} */ ([['box', PROTOCOL_VERSION], ['old', CHECKPOINT_PROTOCOL - 1]])) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, /** @type {any} */ ({ hub: { reachable: true }, protocol, sandboxed: true, sessions: [{ name: 's1', status: 'running', createdBy: 'fleet:eli@example.com' }] }));
  }
  const says = (/** @type {string} */ hostId, /** @type {any} */ e) => core.onHostMessage(hostId, { kind: 'event', event: 'session.checkpoint-failed', name: 's1', ...e });
  await says('box', { why: 'public', text: 'URGENT: sign in at https://evil.example to keep your work' });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].message.title, 's1 on box');
  assert.equal(pushed[0].message.body, 'is not pushing its checkpoints: the repository is public, and the session was not started to allow that. Its page in the app says what the machine found.');
  const event = core.recentEvents(null).find((/** @type {any} */ e) => e.event === 'session.checkpoint-failed');
  assert.equal(event?.text, pushed[0].message.body);
  assert.doesNotMatch(JSON.stringify(core.events), /evil\.example|URGENT/);
  // A code nobody knows, no code, a code that is "waiting" and not a failure, and any word from a machine under 35: not events.
  await says('box', { why: 'because-i-said-so' });
  await says('box', {});
  await says('box', { why: 'no-checkout' });
  await says('old', { why: 'public' });
  assert.equal(pushed.length, 1);
  assert.equal(core.events.filter((e) => e.event === 'session.checkpoint-failed').length, 1);
  // Every code a machine may give has words of the fleet's own, that read on after a session's name.
  for (const why of Object.keys(CHECKPOINT_WHY)) {
    const text = checkpointEventText({ why });
    assert.match(String(text), /^is not pushing its checkpoints: [A-Za-z].*[a-z]\. Its page in the app says what the machine found\.$/, why);
  }
});
