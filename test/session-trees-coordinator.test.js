// Sessions that start sessions, at the coordinator (protocol 26,
// docs/session-trees.md).
//
//   node --test test/session-trees-coordinator.test.js
//
// What the coordinator holds a tree to, driven the way it is driven: a
// person's start through dispatch, a box's `sessionask` frame through
// onHostMessage, and stand-in boxes that answer as a sidecar would. Each
// test is a rule no other file reaches: a root needs its grant, a child goes
// only to a 26 box that runs sessions in a container and under its tree's
// grant, depth and the day's count hold, a session reaches only the sessions
// below it, and what children run on is an admin's or a machine's admins'
// word and nobody else's. The box's half is test/session-trees-host.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { spawningRoute } from '../src/fleet/coordinator/org-spawning.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { delegationSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';

const NINA = 'nina@example.test';
const BOB = 'bob@example.test';
const QUIET = { info() {}, warn() {}, error() {}, debug() {} };
const TREE = 'k3J9-xQ2_mZ8vR4tL7wN1pYb';
const OTHER_TREE = 'zz99-other-tree-000000aa';

/**
 * A box's report. `box-26` runs sessions in a container and speaks 26, and
 * is the shape every other box is a change of.
 *
 * @param {string} hostId @param {Record<string, unknown>} [over]
 */
const health = (hostId, over = {}) => ({
  hostId, protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: 0, free: 5, resumable: [], sessions: [],
  loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true,
  engines: ['claude-code', 'codex'], startsSessions: true, spawnEngines: '', permissions: 'asks', ...over,
});

/**
 * A fleet of stand-in boxes. Each answers a start with the session it made,
 * its place in the tree included as a 26 box reports it, and keeps it in
 * its next report; a peek with its pane; a stop with a sentence.
 *
 * @param {Record<string, Record<string, unknown>>} boxes  hostId → how its report differs
 */
async function fleet(boxes) {
  const clock = { skew: 0 };
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: QUIET, now: () => Date.now() + clock.skew });
  /** @type {Record<string, any[]>} */
  const sent = {};
  /** @type {Record<string, any[]>} */
  const sessions = {};
  let made = 0;
  const report = (/** @type {string} */ id) => core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'health', hostId: id, health: health(id, { ...boxes[id], sessions: sessions[id] }) });
  for (const id of Object.keys(boxes)) {
    sent[id] = [];
    sessions[id] = [];
    core.hostConnected(id, (/** @type {any} */ msg) => {
      sent[id].push(msg);
      if (msg.kind !== 'intent') return;
      /** @type {Record<string, unknown>} */
      let answer = { ok: true, text: 'done' };
      if (msg.verb === 'start') {
        const p = msg.params;
        const row = {
          name: `s-${++made}`, status: 'running', title: p.title ?? null,
          createdBy: p.member ? `fleet:${p.member}@members.invalid` : `fleet:${msg.actor}`,
          ...(p.member ? { member: p.member, startedBy: `fleet:${msg.actor}` } : {}),
          tree: p.tree ?? null, treeDepth: p.treeDepth ?? null, treeParent: p.treeParent ?? null,
        };
        sessions[id].push(row);
        answer = { ok: true, text: `Started ${row.name}`, sessions: [row] };
      }
      if (msg.verb === 'peek') answer = { ok: true, text: `the pane of ${msg.params.name}` };
      if (msg.verb === 'stop') answer = { ok: true, text: `Stopped ${msg.params.name}` };
      queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ...answer }));
    });
    await report(id);
  }
  const { publicJwk, privateJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let grants = 0;
  /** A grant Nina's phone signs for the sessions of a tree. @param {Record<string, any>} [over] */
  const spawnGrant = async (over = {}) => {
    const { spawn = {}, ...rest } = over;
    const grant = {
      v: 1, id: `spawn-grant-${String(++grants).padStart(8, '0')}`, actor: NINA, verbs: ['start', 'peek', 'stop'], hosts: ['*'], match: {},
      spawn: { tree: TREE, depth: 3, perDay: 20, mode: 'safe', engines: 'claude-code,codex=house-model', ...spawn }, issuedAt: Date.now(), expires: Date.now() + 86_400_000, ...rest,
    };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  /** Nina starts a session from New session, letting it start sessions. @param {Record<string, any>} params @param {any} delegation @param {string} [host] */
  const startRoot = (params, delegation, host = 'box-26') => core.dispatch({
    verb: 'start', params: { task: 'lead the work', mode: 'safe', ...params }, actor: NINA, requester: { email: NINA, admin: false },
    ...(host ? { preferHost: host } : {}), ...(delegation ? { delegation } : {}),
  });
  let asks = 0;
  /**
   * A session asks, through its box. What reaches each box, and the answer.
   * @param {string} hostId @param {Record<string, unknown>} ask
   */
  const ask = async (hostId, ask) => {
    const id = `ask-${String(++asks).padStart(8, '0')}`;
    const before = Object.fromEntries(Object.entries(sent).map(([h, f]) => [h, f.length]));
    await core.onHostMessage(hostId, { v: PROTOCOL_VERSION, kind: 'sessionask', id, hostId, tree: TREE, depth: 0, op: 'start', params: { task: 'a part of it' }, ...ask });
    const answer = sent[hostId].find((m) => m.kind === 'sessionanswer' && m.id === id);
    const intents = Object.entries(sent).flatMap(([h, all]) => all.slice(before[h]).filter((m) => m.kind === 'intent').map((m) => ({ host: h, ...m })));
    return { answer, intents };
  };
  return { core, sent, sessions, report, spawnGrant, startRoot, ask, clock };
}

/** The sentences, as the contract has them (ENGINES-BC 2.4). */
const C1 = 'This session was not started with leave to start sessions, so nothing was done.';
const C2 = 'This session’s leave to start sessions has run out or was revoked, so nothing was done. Its person gives it again in the Fleetwright app, when they start a session.';
const C8 = 'A session may start others only under the grant a phone signs with its start, and this start carried none for it.';

test('a session heads a tree only with the grant its phone signed for it, from nowhere else and for no other tree', async () => {
  const { startRoot, spawnGrant, sent, core } = await fleet({ 'box-26': {} });
  const intents = () => sent['box-26'].filter((m) => m.kind === 'intent').length;
  // No grant at all: an MCP client, or anything a phone did not sign.
  assert.deepEqual(await startRoot({ tree: TREE }, null), { ok: false, error: { code: 'bad_params' }, text: C8 });
  // A grant for another tree, and Bob's for this one.
  assert.equal((await startRoot({ tree: TREE }, await spawnGrant({ spawn: { tree: OTHER_TREE } }))).text, C8);
  const bobs = await spawnGrant();
  // Bob's is not Nina's to file at all (delegations.js), before any tree is read.
  assert.equal((await startRoot({ tree: TREE }, { ...bobs, grant: { ...bobs.grant, actor: BOB } })).error?.code, 'not_yours');
  // A grant longer than a week is refused as it is filed (C14).
  const long = await startRoot({ tree: TREE }, await spawnGrant({ expires: Date.now() + 8 * 86_400_000 }));
  assert.deepEqual([long.error?.code, long.text], ['bad_params', 'A grant to start sessions lasts seven days at most.']);
  // A start held for a machine that does not exist yet carries no tree either.
  const held = await core.dispatch({ verb: 'provision', params: { platform: 'linux' }, actor: NINA, requester: { email: NINA, admin: false }, startAfter: { task: 'x', tree: TREE } });
  assert.deepEqual([held.error?.code, held.text], ['bad_params', C8]);
  assert.equal(intents(), 0, 'a tree with no grant reached the box');

  // With its grant: started, and the tree's place in it is not the caller's
  // to write, so a depth and a parent sent with it are removed.
  const root = await startRoot({ tree: TREE, treeDepth: 3, treeParent: 'box-26/someone' }, await spawnGrant());
  assert.equal(root.ok, true, root.text);
  const frame = sent['box-26'].filter((m) => m.kind === 'intent').at(-1);
  assert.equal(frame.params.tree, TREE);
  assert.equal('treeDepth' in frame.params || 'treeParent' in frame.params, false, 'a caller wrote where in a tree a session is');
  // And You › Delegations names the grant by the session it was made with.
  assert.deepEqual(core.delegationsFor({ email: NINA }).find((g) => g.spawn?.tree === TREE)?.session, { hostId: 'box-26', name: root.sessions[0].name });
});

test('a tree starts only on a machine that speaks 26 and runs sessions in a container, and an older one is never sent it', async () => {
  const { startRoot, spawnGrant, sent } = await fleet({ 'box-25': { protocol: 25, startsSessions: undefined, spawnEngines: undefined }, 'box-direct': { startsSessions: false } });
  const before = sent['box-25'].length + sent['box-direct'].length;
  const old = await startRoot({ tree: TREE }, await spawnGrant(), 'box-25');
  assert.deepEqual(old, { ok: false, error: { code: 'host_outdated' }, text: 'box-25 is too old for its sessions to start others — it speaks protocol 25, and this needs 26. Update it, or pick another machine.' });
  const direct = await startRoot({ tree: TREE }, await spawnGrant(), 'box-direct');
  assert.deepEqual(direct, { ok: false, error: { code: 'needs_container' }, text: 'box-direct runs sessions without a container, so a session there cannot start others. Pick a machine that runs them in one.' });
  // With none named, neither is chosen.
  const anywhere = await startRoot({ tree: TREE }, await spawnGrant(), '');
  assert.deepEqual(anywhere, { ok: false, error: { code: 'no_machine' }, text: `No machine that runs sessions in a container and speaks protocol 26 takes sessions for ${NINA} now, so nothing was started.` });
  assert.equal(sent['box-25'].length + sent['box-direct'].length, before, 'a tree, or its grant, reached a box that cannot hold it');
});

test('a session’s child goes only to a 26 container box, under the tree’s grant, as the root runs and on what an admin set', async () => {
  const f = await fleet({ 'box-26': {}, 'box-25': { protocol: 25, startsSessions: undefined, spawnEngines: undefined, free: 9 }, 'box-direct': { startsSessions: false, free: 9 }, 'box-null': { spawnEngines: null, free: 9 } });
  const grant = await f.spawnGrant();
  const root = await f.startRoot({ tree: TREE }, grant);
  assert.equal(root.ok, true, root.text);
  // An admin sets what children run on; Nina is not one (C12).
  const set = await spawningRoute(f.core, 'PUT', '/api/spawning', null, async () => ({ engines: 'claude-code,codex=house-model' }));
  assert.equal(set.status, 200);
  assert.equal(set.body.text, 'Sessions started by sessions run on Claude Code, then Codex (house-model). A change applies to leave given after it.');

  const { answer, intents } = await f.ask('box-26', { session: root.sessions[0].name, params: { task: 'a part of it', engines: 'codex=something-else', mode: 'dangerous', member: 'debbie' } });
  assert.equal(answer.ok, true, answer.text);
  assert.deepEqual(intents.map((i) => i.host), ['box-26'], 'a child went to a box that is older, uncontained or cannot say what its admins set');
  const child = intents[0];
  assert.equal(child.delegation?.grant.id, grant.grant.id, 'the child did not go under its tree’s grant');
  assert.equal(child.actor, NINA);
  // Where it is in the tree, written by the fleet; the grant's mode, the
  // admin's engines, and nobody the session named: what it asked with is
  // its task and nothing else.
  assert.deepEqual(
    { tree: child.params.tree, treeDepth: child.params.treeDepth, treeParent: child.params.treeParent, mode: child.params.mode, engines: child.params.engines, member: child.params.member },
    { tree: TREE, treeDepth: 1, treeParent: `box-26/${root.sessions[0].name}`, mode: 'safe', engines: 'claude-code,codex=house-model', member: undefined },
  );
  assert.deepEqual(answer.started, { name: f.sessions['box-26'].at(-1).name, hostId: 'box-26' });
  // And the tree lists it, for the session's own wait.
  const listed = await f.ask('box-26', { session: root.sessions[0].name, op: 'list', params: {} });
  assert.deepEqual(listed.answer.sessions.map((/** @type {any} */ s) => [s.hostId, s.depth]).sort(), [['box-26', 0], ['box-26', 1]]);
});

test('a child under a grant made for this fleet goes to no box from before 27, which would call the grant forged, and costs the day nothing', async () => {
  // Protocol 27: the fleet's id is in the bytes a phone signs, and a box
  // that speaks 26 rebuilds them without it.
  const f = await fleet({ 'box-26': {} });
  f.core.fleetId = 'k3v9q2m7x4t8w1p6r5zc';
  const grant = await f.spawnGrant({ fleet: f.core.fleetId });
  const root = await f.startRoot({ tree: TREE }, grant);
  assert.equal(root.ok, true, root.text);
  await f.core.onHostMessage('box-26', { v: 26, kind: 'health', hostId: 'box-26', health: health('box-26', { protocol: 26, sessions: f.sessions['box-26'] }) });
  const { answer, intents } = await f.ask('box-26', { session: root.sessions[0].name });
  assert.equal(answer.ok, false);
  // Not placed there at all (#spawnable), so nothing names it as the box to update.
  assert.equal(answer.text, 'No machine that runs sessions in a container, speaks protocol 27 and has been told it is in this fleet takes sessions for nina@example.test now, so nothing was started.');
  assert.deepEqual(intents, []);
  assert.equal(f.core.spawning.count(NINA, grant.grant.id), 0, 'a child that went nowhere was counted');
});

test('a child under a grant made for this fleet is placed only on a box that can check it, though an older one has more room', async () => {
  // Placement used to ask only for 26, so the box at 26 with nine free
  // was chosen, and the child was refused there as a grant it could not
  // read, with a box at 27 standing idle beside it.
  const f = await fleet({ 'box-27': {}, 'box-26': { protocol: 26, free: 9 } });
  f.core.fleetId = 'k3v9q2m7x4t8w1p6r5zc';
  await f.report('box-27');
  const grant = await f.spawnGrant({ fleet: f.core.fleetId });
  const root = await f.startRoot({ tree: TREE }, grant, 'box-27');
  assert.equal(root.ok, true, root.text);
  const { answer, intents } = await f.ask('box-27', { session: root.sessions[0].name });
  assert.equal(answer.ok, true, answer.text);
  assert.deepEqual(intents.map((i) => [i.host, i.delegation?.grant.id]), [['box-27', grant.grant.id]]);
});

test('a child under a grant made without the fleet, where the coordinator holds several, goes to no box pinned to a fleet', async () => {
  // The phones make a tree's grant without the fleet while any box is below
  // 27, and a box pinned to a fleet refuses every child under such a grant
  // (host intent-keys.js). Placement asked only for 26, so the pinned box,
  // with more room, was chosen, and the child refused there with
  // fleet_signature_required, the unpinned box standing idle beside it.
  const FLEET = 'k3v9q2m7x4t8w1p6r5zc';
  const pinned = { fleet: { id: FLEET, pinnedIn: 'state' } };
  const f = await fleet({ 'box-pinned': { ...pinned, free: 9 }, 'box-26': {} });
  f.core.fleetId = FLEET;
  const grant = await f.spawnGrant();
  const root = await f.startRoot({ tree: TREE }, grant, 'box-26');
  assert.equal(root.ok, true, root.text);
  const { answer, intents } = await f.ask('box-26', { session: root.sessions[0].name });
  assert.equal(answer.ok, true, answer.text);
  assert.deepEqual(intents.map((i) => [i.host, i.delegation?.grant.id]), [['box-26', grant.grant.id]]);

  // With every box pinned, nothing is placed, and the refusal says why the
  // grant is one they cannot check and what to do about it.
  const only = await fleet({ 'box-pinned': pinned });
  only.core.fleetId = FLEET;
  const theirs = await only.spawnGrant();
  const top = await only.startRoot({ tree: TREE }, theirs, 'box-pinned');
  assert.equal(top.ok, true, top.text);
  const refused = await only.ask('box-pinned', { session: top.sessions[0].name });
  assert.deepEqual([refused.answer.ok, refused.answer.error?.code], [false, 'no_machine']);
  // Every machine here is pinned and speaks 27, so the refusal blames no
  // machine below 27: all the coordinator knows is that the app could not
  // tell, and that is the reason given.
  assert.equal(refused.answer.text, 'No machine that could take this child can check the grant its session was started with, so nothing was started. That grant was made without this fleet, which the app does when it cannot tell that every machine speaks protocol 27: one is older, or the app had not heard from them all. A machine pinned to the fleet takes no grant made that way. Start the session again once the app lists every machine at protocol 27, or remove a machine that is enrolled but gone.');
  assert.deepEqual(refused.intents, []);
  assert.equal(only.core.spawning.count(NINA, theirs.grant.id), 0, 'a child that went nowhere was counted');
});

test('depth holds at three below the person’s session, however shallow the box says the asker is', async () => {
  const f = await fleet({ 'box-26': {} });
  const grant = await f.spawnGrant();
  await f.startRoot({ tree: TREE }, grant);
  // Three generations, each asked by the one before.
  let parent = f.sessions['box-26'][0].name;
  for (let d = 1; d <= 3; d++) {
    const { answer, intents } = await f.ask('box-26', { session: parent, depth: d - 1 });
    assert.equal(answer.ok, true, `level ${d}: ${answer.text}`);
    // A child of a child is in the same tree, one deeper, under its asker.
    assert.deepEqual([intents[0].params.tree, intents[0].params.treeDepth, intents[0].params.treeParent], [TREE, d, `box-26/${parent}`]);
    parent = answer.started.name;
  }
  const fourth = await f.ask('box-26', { session: parent, depth: 3 });
  assert.deepEqual([fourth.answer.error?.code, fourth.answer.text], ['too_deep', 'This session is 3 deep, and sessions it starts may go only 3 deep, so nothing was started. Do this part of the work here.']);
  assert.deepEqual(fourth.intents, []);
  // A box that says its depth-3 session is the root is not believed over
  // what it reported before.
  const lying = await f.ask('box-26', { session: parent, depth: 0 });
  assert.equal(lying.answer.error?.code, 'too_deep');
  assert.deepEqual(lying.intents, []);
});

test('a grant starts at most its day’s count across the fleet, and a race for the last one is won once', async () => {
  const f = await fleet({ 'box-26': {} });
  // A member's tree, because a member's start waits on its budget's gate
  // between the ask and the send: two asks at once both get past the first
  // look at the count, and only the count taken as the start leaves holds.
  const boss = { email: 'boss@example.test', admin: true };
  f.core.setMember(boss, 'boss', { name: 'Boss', kind: 'person', email: boss.email, role: 'owner' });
  f.core.setMember(boss, 'debbie', { name: 'Debbie', kind: 'agent', role: 'engineer', reportsTo: 'boss' });
  f.core.memberCustody = new Map([['debbie', [NINA]]]);
  const started = await f.core.dispatch({ verb: 'start', params: { member: 'debbie', task: 'lead', mode: 'safe', tree: TREE }, actor: NINA, requester: { email: NINA, admin: false }, preferHost: 'box-26', delegation: await f.spawnGrant({ members: ['debbie'], spawn: { perDay: 2 } }) });
  assert.equal(started.ok, true, started.text);
  const root = f.sessions['box-26'][0].name;
  assert.equal((await f.ask('box-26', { session: root })).answer.ok, true);
  // Two asked at once for the one left: one starts, one is refused.
  const both = await Promise.all([f.ask('box-26', { session: root }), f.ask('box-26', { session: root })]);
  assert.deepEqual(both.map((b) => b.answer.ok).sort(), [false, true]);
  const third = await f.ask('box-26', { session: root });
  assert.deepEqual([third.answer.error?.code, third.answer.text], ['daily_cap', 'This session’s grant has started 2 sessions today, which is its limit, so nothing was started. It may start more after midnight UTC.']);
  assert.deepEqual(third.intents, []);
  // Counted where it is kept, so a rebuild does not give the day back.
  const rebuilt = new CoordinatorCore({ logger: QUIET });
  rebuilt.spawning.restore(JSON.parse(JSON.stringify(f.core.spawning.serialise())));
  assert.equal(rebuilt.spawning.count(NINA, f.core.delegationsFor({ email: NINA }).find((g) => g.spawn)?.id ?? ''), 2);
});

test('a session reads and stops only the sessions below it, never another tree’s or a sibling’s', async () => {
  const f = await fleet({ 'box-26': {} });
  const grant = await f.spawnGrant();
  await f.startRoot({ tree: TREE }, grant);
  const root = f.sessions['box-26'][0].name;
  const a = (await f.ask('box-26', { session: root })).answer.started.name;
  const b = (await f.ask('box-26', { session: root })).answer.started.name;
  const aChild = (await f.ask('box-26', { session: a, depth: 1 })).answer.started.name;
  // Another session of Nina's, in no tree, on the same box.
  f.sessions['box-26'].push({ name: 'nightly', status: 'running', createdBy: `fleet:${NINA}`, tree: null, treeDepth: null, treeParent: null });
  await f.report('box-26');

  // Below it, read and stopped, under the tree's grant.
  const read = await f.ask('box-26', { session: root, op: 'peek', params: { name: aChild } });
  assert.deepEqual([read.answer.ok, read.answer.lines], [true, `the pane of ${aChild}`]);
  assert.equal(read.intents[0].delegation?.grant.id, grant.grant.id);
  // And never once its box says it is older than 26, whatever it was.
  await f.core.onHostMessage('box-26', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-26', health: health('box-26', { protocol: 25, sessions: f.sessions['box-26'] }) });
  const downgraded = await f.core.dispatch({ verb: 'peek', params: { name: aChild }, actor: NINA, requester: { email: NINA, admin: false }, spawnGrant: grant.grant.id });
  assert.equal(downgraded.error?.code, 'host_outdated');
  assert.equal(f.sent['box-26'].filter((m) => m.kind === 'intent' && m.verb === 'peek').length, 1, 'a tree’s grant went to a box under 26');
  await f.report('box-26');
  assert.equal((await f.ask('box-26', { session: a, depth: 1, op: 'stop', params: { name: aChild } })).answer.ok, true);
  // Not its own sibling, nor its parent, nor a session outside the tree.
  for (const [asker, depth, op, name] of /** @type {const} */ ([[b, 1, 'peek', a], [aChild, 2, 'stop', a], [a, 1, 'stop', root], [root, 0, 'stop', 'nightly']])) {
    const refused = await f.ask('box-26', { session: asker, depth, op, params: { name } });
    assert.deepEqual(
      [refused.answer.error?.code, refused.answer.text],
      ['not_in_tree', `${name} is not a session this one started, or one those started, so it was not ${op === 'stop' ? 'stopped' : 'read'}.`],
      `${asker} reached ${name}`,
    );
    assert.deepEqual(refused.intents, []);
  }
});

test('an ask counts only from a session in that tree, whose person the fleet believes, holding the grant now', async () => {
  const f = await fleet({ 'box-26': {}, 'box-bob': {} });
  // box-bob was enrolled by Bob, a member, and acts for him alone.
  const { publicJwk } = await generateKeyPair();
  await f.core.hostIds.enrol({ hostId: 'box-bob', publicJwk, enrolledBy: BOB });
  f.core.hostConnected('box-bob', (/** @type {any} */ m) => f.sent['box-bob'].push(m));
  const grant = await f.spawnGrant();
  await f.startRoot({ tree: TREE }, grant);
  const root = f.sessions['box-26'][0].name;
  // Nina heads another tree too, with more leave: a session in this one
  // cannot reach for it.
  assert.equal(f.core.keepDelegation(NINA, await f.spawnGrant({ spawn: { tree: OTHER_TREE, perDay: 50 } })).ok, true);
  // A session in no tree; one asking under the other tree; the right session
  // asked from a box it is not on (a frame replayed elsewhere).
  f.sessions['box-26'].push({ name: 'nightly', status: 'running', createdBy: `fleet:${NINA}`, tree: null, treeDepth: null, treeParent: null });
  await f.report('box-26');
  for (const [hostId, over] of /** @type {Array<[string, Record<string, unknown>]>} */ ([
    ['box-26', { session: 'nightly' }],
    ['box-26', { session: root, tree: OTHER_TREE }],
    ['box-bob', { session: root }],
  ])) {
    const r = await f.ask(hostId, over);
    assert.deepEqual([r.answer?.error?.code, r.answer?.text], ['not_in_tree', C1], JSON.stringify(over));
    assert.deepEqual(r.intents, []);
  }
  // Bob's own box reporting a session of Nina's in her tree is filed under
  // Bob, who holds no grant for it: it cannot spend hers.
  f.sessions['box-bob'].push({ name: 'forged', status: 'running', createdBy: `fleet:${NINA}`, tree: TREE, treeDepth: 1, treeParent: `box-26/${root}` });
  await f.report('box-bob');
  const forged = await f.ask('box-bob', { session: 'forged', depth: 1 });
  assert.deepEqual([forged.answer.error?.code, forged.answer.text], ['no_grant', C2]);
  assert.deepEqual(forged.intents, []);
  // Revoked from the phone: nothing more is started under it.
  assert.equal(f.core.dropDelegation({ email: NINA }, grant.grant.id).ok, true);
  const after = await f.ask('box-26', { session: root });
  assert.deepEqual([after.answer.error?.code, after.answer.text], ['no_grant', C2]);
  assert.deepEqual(after.intents, []);
  // Given again, and then run out: nothing more, by this side's clock.
  assert.equal(f.core.keepDelegation(NINA, await f.spawnGrant()).ok, true);
  assert.equal((await f.ask('box-26', { session: root })).answer.ok, true);
  f.clock.skew = 86_400_000 + 1_000;
  const late = await f.ask('box-26', { session: root });
  assert.deepEqual([late.answer.error?.code, late.answer.text, late.intents], ['no_grant', C2, []]);
});

test('a child runs on its machine’s own setting where its admins set one, the fleet’s where they left it, and never where it cannot be told', async () => {
  const f = await fleet({ 'box-own': { spawnEngines: 'codex=house-model' }, 'box-null': { spawnEngines: null, free: 9 } });
  await f.core.setSpawning(null, { engines: 'claude-code' });
  await f.startRoot({ tree: TREE }, await f.spawnGrant(), 'box-own');
  const root = f.sessions['box-own'][0].name;
  const own = await f.ask('box-own', { session: root });
  assert.equal(own.answer.ok, true, own.answer.text);
  assert.deepEqual(own.intents.map((i) => [i.host, i.params.engines]), [['box-own', 'codex=house-model']], 'the machine’s own setting did not win there, or a box that cannot say took a child');
  // Its admins leave it to the fleet: the fleet's applies there.
  await f.core.onHostMessage('box-own', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-own', health: health('box-own', { spawnEngines: '', sessions: f.sessions['box-own'] }) });
  const fleets = await f.ask('box-own', { session: root });
  assert.deepEqual(fleets.intents.map((i) => [i.host, i.params.engines]), [['box-own', 'claude-code']]);
  // The only box left cannot say what its admins set: nothing is started.
  await f.core.onHostMessage('box-own', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-own', health: health('box-own', { spawnEngines: null, sessions: f.sessions['box-own'] }) });
  const none = await f.ask('box-own', { session: root });
  assert.deepEqual([none.answer.error?.code, none.intents], ['no_machine', []]);
});

test('what children run on is an admin’s to set, a machine’s admins’ to set there, and an older machine is told nothing it would drop', async () => {
  const f = await fleet({ 'box-26': {}, 'box-25': { protocol: 25, startsSessions: undefined, spawnEngines: undefined } });
  // A member, at the route both coordinators serve.
  const member = await spawningRoute(f.core, 'PUT', '/api/spawning', { email: NINA, admin: false }, async () => ({ engines: 'codex' }));
  assert.deepEqual([member.status, member.body.error?.code, member.body.text], [403, 'not_admin', 'What sessions started by sessions run on is set by an admin. Anybody can read it.']);
  assert.equal(f.core.spawningFor({ email: NINA }).engines, null);
  // An admin, with a line that is not engines: the member form's own words.
  const bad = await spawningRoute(f.core, 'PUT', '/api/spawning', { email: 'boss@example.test', admin: true }, async () => ({ engines: 'opencode' }));
  assert.deepEqual([bad.status, bad.body.error?.code], [400, 'bad_engines']);
  assert.match(bad.body.text, /^OpenCode needs a model/);
  // On a machine, only whoever administers it: a member on the fleet's box is refused before anything is sent.
  const before = f.sent['box-26'].length;
  const onBox = await f.core.dispatch({ verb: 'boxengines', params: { spawnEngines: 'codex' }, actor: NINA, requester: { email: NINA, admin: false }, preferHost: 'box-26' });
  assert.equal(onBox.error?.code, 'not_admin');
  assert.equal(f.sent['box-26'].length, before);
  // And to a box under 26, which would drop it and answer ok (C17).
  const old = await f.core.dispatch({ verb: 'boxengines', params: { spawnEngines: 'codex' }, actor: 'boss@example.test', requester: null, preferHost: 'box-25' });
  assert.deepEqual(old, { ok: false, error: { code: 'host_outdated' }, text: 'box-25 is too old to set what sessions started by sessions run on there — it speaks protocol 25, and this needs 26. Update it.' });
});

test('a member’s child runs as the root’s member, on its engines the setting names, and nowhere when they share none', async () => {
  const f = await fleet({ 'box-26': {} });
  const boss = { email: 'boss@example.test', admin: true };
  assert.equal(f.core.setMember(boss, 'boss', { name: 'Boss', kind: 'person', email: boss.email, role: 'owner' }).ok, true);
  assert.equal(f.core.setMember(boss, 'debbie', { name: 'Debbie', kind: 'agent', role: 'engineer', reportsTo: 'boss', engines: [{ engine: 'claude-code' }, { engine: 'codex', model: 'other-model' }] }).ok, true);
  f.core.memberCustody = new Map([['debbie', [NINA]]]);
  const grant = await f.spawnGrant({ members: ['debbie'] });
  const root = await f.core.dispatch({ verb: 'start', params: { member: 'debbie', task: 'lead', mode: 'safe', tree: TREE }, actor: NINA, requester: { email: NINA, admin: false }, preferHost: 'box-26', delegation: grant });
  assert.equal(root.ok, true, root.text);
  // The setting names Codex with its own model: Debbie's child keeps Codex alone, on it.
  await f.core.setSpawning(null, { engines: 'codex=house-model' });
  const kid = await f.ask('box-26', { session: root.sessions[0].name });
  assert.equal(kid.answer.ok, true, kid.answer.text);
  assert.deepEqual([kid.intents[0].params.member, kid.intents[0].params.memberEngines, kid.intents[0].params.engines], ['debbie', 'codex=house-model', undefined]);
  // A setting naming none of hers: nothing is started, and C16 says why.
  await f.core.setSpawning(null, { engines: 'opencode=github-copilot/house-model' });
  const none = await f.ask('box-26', { session: root.sessions[0].name });
  assert.deepEqual(
    [none.answer.error?.code, none.answer.text, none.intents],
    ['no_engine', 'Debbie’s engines and the ones set for sessions started by sessions have none in common on any machine that could take it, so nothing was started.', []],
  );
});

// THE REVIEW'S FINDINGS (B1 review, low). Each is a way someone other than
// the tree's person, or a box outside the feature, reached what is hers.

const MAL = 'mal@example.test';
const MAL_TREE = 'mmmm-mallory-tree-000000';

test('only a box that says its sessions may start others takes part: another box’s session in a tree is not asked for', async () => {
  const f = await fleet({ 'box-26': {}, 'tmux-box': { startsSessions: false, sandboxed: false } });
  await f.startRoot({ tree: TREE }, await f.spawnGrant());
  // A box whose sessions run without a container reports one in Nina's tree.
  f.sessions['tmux-box'].push({ name: 'x1', status: 'running', createdBy: `fleet:${NINA}`, tree: TREE, treeDepth: null, treeParent: null });
  await f.report('tmux-box');
  const r = await f.ask('tmux-box', { session: 'x1' });
  assert.deepEqual([r.answer.error?.code, r.answer.text, r.intents], ['not_in_tree', C1, []]);
});

test('a grant filed by someone else under Nina’s grant id spends nothing of her day', async () => {
  const f = await fleet({ 'box-26': {} });
  const ninas = await f.spawnGrant({ spawn: { perDay: 2 } });
  await f.startRoot({ tree: TREE }, ninas);
  const root = f.sessions['box-26'][0].name;
  // Mallory files a grant with Nina's id for a tree of her own. Nobody here
  // checks its signature (the box does), so it is kept, as Mallory's.
  assert.equal(f.core.keepDelegation(MAL, { ...ninas, grant: { ...ninas.grant, actor: MAL, spawn: { ...ninas.grant.spawn, tree: MAL_TREE } } }).ok, true);
  f.sessions['box-26'].push({ name: 'mal-root', status: 'running', createdBy: `fleet:${MAL}`, tree: MAL_TREE, treeDepth: null, treeParent: null });
  await f.report('box-26');
  for (let i = 0; i < 2; i++) assert.equal((await f.ask('box-26', { session: 'mal-root', tree: MAL_TREE })).answer.ok, true);
  // Nina's two are still hers to start.
  for (let i = 0; i < 2; i++) {
    const r = await f.ask('box-26', { session: root });
    assert.equal(r.answer.ok, true, `Nina's child ${i + 1}: ${r.answer.text}`);
  }
});

test('a grant withdrawn and filed again keeps the day it had spent', async () => {
  const f = await fleet({ 'box-26': {} });
  const g = await f.spawnGrant({ spawn: { perDay: 1 } });
  await f.startRoot({ tree: TREE }, g);
  const root = f.sessions['box-26'][0].name;
  assert.equal((await f.ask('box-26', { session: root })).answer.ok, true);
  assert.equal(f.core.dropDelegation({ email: NINA }, g.grant.id).ok, true);
  assert.equal(f.core.keepDelegation(NINA, g).ok, true);
  const again = await f.ask('box-26', { session: root });
  assert.deepEqual([again.answer.error?.code, again.intents], ['daily_cap', []], 'filing the same grant again started its day over');
});

test('someone else heading a tree under the same id does not rename the session Nina’s grant is listed by', async () => {
  const f = await fleet({ 'box-26': {} });
  await f.startRoot({ tree: TREE }, await f.spawnGrant());
  const hers = f.core.delegationsFor({ email: NINA }).find((g) => g.spawn)?.session;
  assert.deepEqual(hers, { hostId: 'box-26', name: f.sessions['box-26'][0].name });
  const mg = await f.spawnGrant();
  const theirs = await f.core.dispatch({
    verb: 'start', params: { task: 't', mode: 'safe', tree: TREE }, actor: MAL, requester: { email: MAL, admin: false }, preferHost: 'box-26',
    delegation: { ...mg, grant: { ...mg.grant, id: 'mal-grant-0000000000', actor: MAL } },
  });
  assert.equal(theirs.ok, true, theirs.text);
  assert.deepEqual(f.core.delegationsFor({ email: NINA }).find((g) => g.spawn)?.session, hers);
});

test('an admin’s change to what children run on is recorded as a routing change is, by whom and to what', async () => {
  const f = await fleet({ 'box-26': {} });
  const set = await spawningRoute(f.core, 'PUT', '/api/spawning', { email: 'boss@example.test', admin: true }, async () => ({ engines: 'codex' }));
  assert.equal(set.status, 200);
  const event = f.core.events.findLast((e) => e.event === 'spawning.changed');
  assert.deepEqual(
    [event?.actor, event?.text],
    ['boss@example.test', 'boss@example.test set what sessions started by sessions run on: Sessions started by sessions run on Codex. A change applies to leave given after it.'],
  );
  // A refused one changes nothing and records nothing.
  await spawningRoute(f.core, 'PUT', '/api/spawning', { email: NINA, admin: false }, async () => ({ engines: null }));
  assert.equal(f.core.events.filter((e) => e.event === 'spawning.changed').length, 1);
});

test('a tree’s list says a child that came back to its prompt after working is ready, so a wait on it returns', async () => {
  // Found by the box's builder: the record's status is `running` the whole
  // time a session is up, so a child that had finished its turn read as
  // working and fleet_session_wait ran out its clock. The list now says
  // where each stands from the same report fleet_await reads.
  const f = await fleet({ 'box-26': {} });
  await f.startRoot({ tree: TREE }, await f.spawnGrant());
  const root = f.sessions['box-26'][0].name;
  const kids = [];
  for (let i = 0; i < 5; i++) kids.push((await f.ask('box-26', { session: root })).answer.started.name);
  const at = Date.now() - 60_000;
  const row = (/** @type {string} */ name) => f.sessions['box-26'].find((s) => s.name === name);
  Object.assign(row(kids[0]), { phases: { since: at, current: 'ready', currentSince: at + 30_000, workingMs: 30_000, awaitingMs: 0, readyMs: 0 } });
  Object.assign(row(kids[1]), { phases: { since: at, current: 'working', currentSince: at, workingMs: 0, awaitingMs: 0, readyMs: 0 } });
  Object.assign(row(kids[2]), { awaitingSince: at, phases: { since: at, current: 'awaiting', currentSince: at, workingMs: 5_000, awaitingMs: 0, readyMs: 0 } });
  // At its prompt before it has worked at all: not finished, and not said to be.
  Object.assign(row(kids[3]), { phases: { since: at, current: 'ready', currentSince: at, workingMs: 0, awaitingMs: 0, readyMs: 0 } });
  Object.assign(row(kids[4]), { status: 'stopped' });
  await f.report('box-26');
  const listed = await f.ask('box-26', { session: root, op: 'list', params: {} });
  const state = Object.fromEntries(listed.answer.sessions.map((/** @type {any} */ s) => [s.name, s.state]));
  assert.deepEqual(kids.map((k) => state[k]), ['ready', 'running', 'awaiting', 'running', 'stopped']);
});

test('a child runs only on engines its grant was signed with, whatever a setting says after, and never on a paid key it does not name', async () => {
  // The B2 security review's finding: nothing signed said what a child ran,
  // so whoever held the grant chose among the person's own engines, paid API
  // keys included. The phone now signs the line it read (`spawn.engines`),
  // and "" is what it signs when none was set: Claude Code alone.
  const f = await fleet({
    'box-26': {},
    'box-paid': { engines: ['claude-code', 'codex', 'opencode'], apiProviders: ['openrouter'], spawnEngines: 'opencode=openrouter/house-model', free: 9 },
  });
  await f.startRoot({ tree: TREE }, await f.spawnGrant({ spawn: { engines: '' } }));
  const root = f.sessions['box-26'][0].name;
  // An admin names Codex after Nina signed: nothing she signed runs it.
  await f.core.setSpawning(null, { engines: 'codex=house-model' });
  const codex = await f.ask('box-26', { session: root });
  assert.deepEqual([codex.answer.error?.code, codex.intents], ['no_machine', []]);
  // Naming Claude Code as well: the child runs on that alone, on box-26. The
  // machine whose own setting is a paid key, with more room, takes nothing.
  await f.core.setSpawning(null, { engines: 'claude-code,codex=house-model' });
  const narrowed = await f.ask('box-26', { session: root });
  assert.equal(narrowed.answer.ok, true, narrowed.answer.text);
  assert.deepEqual(narrowed.intents.map((i) => [i.host, i.params.engines]), [['box-26', 'claude-code']]);
});
