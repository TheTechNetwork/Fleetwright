// A lasting machine in the coordinator (protocol 32, docs/hypervisors.md
// "A lasting machine"): who may ask, what is refused before anything is
// minted or sent, the join token that travels in `token`, and what a
// hypervisor's page is told so that a phone draws "Make a lasting machine"
// only where it does something (C-2) and says why not everywhere else.
//
//   node --test test/lasting-coordinator.test.js
//
// The box's half, the clone and the join inside it, is
// test/lasting-host.test.js and test/pve-pools.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { LASTING_PROTOCOL } from '../src/fleet/protocol/lasting.js';
import { grantShape, NEVER_DELEGATED_VERBS, takenOnlySigned } from '../src/fleet/protocol/intent-signature.js';
import { APP_ONLY } from '../src/mcp/tools.js';
import { admit } from './helpers/enrolled-hosts.js';
import { generateKeyPair } from '../src/fleet/crypto.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const eli = { email: 'eli@example.com', admin: true };
const alice = { email: 'alice@example.com' };
const bob = { email: 'bob@example.com' };
const SIG = 'A'.repeat(86);
const KID = 'a'.repeat(64);
const IMAGE = '11111111-2222-8333-8444-555555555555';
const FLAT = '11111111-2222-8333-8444-666666666666';
const OLD_IMAGE = '11111111-2222-8333-8444-777777777777';
const NET = '22222222-2222-8333-8444-555555555555';
const ADDRESS = 'pve.lan:8006';

/** Alice's cluster, as a box that speaks 32 reports it. @param {Record<string, unknown>} [over] */
const cluster = (over = {}) => ({
  address: ADDRESS, owner: alice.email, kind: 'proxmox', reachable: true, pools: [{ id: 'p', name: 'fleetwright' }],
  images: [
    { id: IMAGE, name: 'Fleetwright Debian 13', nested: 'yes', nestedNode: 'pve1', nestedVendor: 'intel', disk: 16 },
    { id: FLAT, name: 'Fleetwright Ubuntu 24.04', nested: 'no', nestedWhy: 'node_off', nestedNode: 'pve2' },
    { id: OLD_IMAGE, name: 'Fleetwright Ubuntu 26.04', nested: null, nestedWhy: 'not_checked' },
  ],
  networks: [{ id: NET, name: 'vmbr1' }],
  machines: [], lasting: [], diskResize: true,
  ...over,
});

/**
 * Boxes holding alice's cluster: `holder` (its own machine), `ops`, and
 * `old` from before 32. Each records what it was sent and answers with
 * `answer`, which a test may change.
 */
async function lastingFleet() {
  const core = new CoordinatorCore({ logger: quiet });
  core.invites.add(alice.email, { invitedBy: eli.email });
  core.invites.add(bob.email, { invitedBy: eli.email });
  /** @type {Array<{ hostId: string, intent: any }>} */
  const sent = [];
  const box = { answer: /** @type {Record<string, unknown>} */ ({ ok: true, text: 'Making lab-box on pve.lan:8006…' }) };
  const base = { hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true, loggedIn: true, claudeAccounts: 1, sessions: [] };
  for (const [hostId, protocol, holder] of /** @type {Array<[string, number, boolean]>} */ ([['holder', PROTOCOL_VERSION, true], ['ops', PROTOCOL_VERSION, false], ['old', LASTING_PROTOCOL - 1, false]])) {
    await admit(core, hostId, {
      send: (/** @type {any} */ intent) => {
        sent.push({ hostId, intent });
        queueMicrotask(() => core.onHostMessage(hostId, { kind: 'reply', id: intent.id, ...box.answer }));
      },
    });
    core.registry.recordHealth(hostId, /** @type {any} */ ({ ...base, protocol, xo: [cluster(holder ? { holder: true } : {})] }));
  }
  /**
   * `who` asks `hostId`, signed unless told otherwise.
   * @param {any} who @param {string|undefined} hostId @param {Record<string, unknown>} [params] @param {Record<string, unknown>} [more]
   */
  const ask = (who, hostId, params = {}, more = {}) =>
    core.dispatch({
      // A remove names the machine and nothing else.
      verb: 'lasting', params: params.op === 'remove' ? { op: 'remove', name: params.name } : { op: 'make', name: 'lab-box', template: IMAGE, cpus: 4, memory: 8, ...params },
      actor: who?.email, requester: who, ...(hostId ? { preferHost: hostId } : {}),
      id: `lasting-${Math.random().toString(36).slice(2, 12)}`, sig: SIG, kid: KID, issuedAt: Date.now(), ...more,
    });
  const row = (/** @type {any} */ who = alice) => core.snapshot(who).hypervisors.find((/** @type {any} */ h) => h.address === ADDRESS);
  return { core, sent, box, ask, row };
}

test('a lasting machine is signed only, never delegated, and never a tool', () => {
  assert.ok(NEVER_DELEGATED_VERBS.includes('lasting'));
  assert.equal(takenOnlySigned({ verb: 'lasting', params: { op: 'remove', name: 'x' } }), true);
  const grant = { v: 1, id: 'g'.repeat(20), actor: eli.email, verbs: ['stop', 'lasting'], hosts: ['*'], match: {}, issuedAt: Date.now(), expires: Date.now() + 60_000 };
  assert.equal(grantShape(grant), null, 'a grant naming it is no grant');
  assert.ok(grantShape({ ...grant, verbs: ['stop'] }), 'the same grant without it is one');
  assert.ok(APP_ONLY.includes('lasting'), 'MCP offers no tool for it');
});

test('refused in words before anything is minted or sent: no box, unsigned, a box from before 32, not your hypervisor, an image that cannot nest', async () => {
  const { core, sent, ask } = await lastingFleet();
  assert.equal((await ask(alice, undefined)).error?.code, 'bad_params');
  const unsigned = await ask(alice, 'holder', {}, { sig: undefined, kid: undefined, issuedAt: undefined });
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.match(unsigned.text, /^holder makes a lasting machine only as you signed it, and this request was not signed\. Ask again from the hypervisor’s page in the Fleetwright app\. Nothing was made\.$/);
  const old = await ask(alice, 'old');
  assert.equal(old.error?.code, 'host_outdated');
  assert.match(old.text, /^old runs a release from before lasting machines\. Update fleetwright on it/);
  // Bob holds no hypervisor there: the boxes hold alice's token, not his.
  assert.equal((await ask(bob, 'holder')).error?.code, 'not_yours');
  // Nested measured off at its node, and never measured: each says why.
  const off = await ask(alice, 'holder', { template: FLAT });
  assert.equal(off.error?.code, 'bad_params');
  assert.match(off.text, /^pve2 had nested virtualization off when this cluster was last set up/);
  const unknown = await ask(alice, 'holder', { template: OLD_IMAGE });
  assert.match(unknown.text, /^This cluster was set up before Fleetwright checked for nested virtualization\. Set it up again from its page/);
  // A disk smaller than the image's, and a network the box never saw.
  assert.match((await ask(alice, 'holder', { disk: 16, template: IMAGE })).text ?? '', /^Making/, 'the image’s own size is allowed');
  sent.length = 0;
  assert.equal((await ask(alice, 'holder', { name: 'other', network: '33333333-2222-8333-8444-555555555555' })).error?.code, 'bad_params');
  assert.deepEqual(sent, [], 'none of those reached a box');
  assert.equal(core.joinTokens.outstanding().filter((t) => t.hostId === 'other').length, 0, 'and none minted a token');
});

test('made: a join token for its name, an hour long, under the asker and marked where, travels in `token` outside what was signed', async () => {
  const { core, sent, ask } = await lastingFleet();
  const r = await ask(alice, 'holder');
  assert.equal(r.ok, true);
  assert.equal(r.hostId, 'holder');
  assert.equal(sent.length, 1);
  const { intent } = sent[0];
  assert.equal(intent.verb, 'lasting');
  assert.equal(typeof intent.sig, 'string', 'it carries the signature the phone made');
  assert.match(intent.params.token, /^fwj_[0-9a-f]{12}_[0-9a-f]{48}$/);
  const waiting = core.joinTokens.outstanding().find((t) => t.hostId === 'lab-box');
  assert.ok(waiting);
  assert.equal(waiting.actor, alice.email);
  assert.equal(waiting.expiresAt - waiting.mintedAt, 60 * 60_000);
  assert.deepEqual(core.joinTokens.tokens.get(waiting.id)?.madeOn, { kind: 'proxmox', address: ADDRESS });
  // A caller's own `token` is replaced, never carried.
  sent.length = 0;
  await ask(alice, 'holder', { name: 'second', token: 'fwj_000000000000_' + '0'.repeat(48) });
  assert.notEqual(sent[0].intent.params.token, 'fwj_000000000000_' + '0'.repeat(48));
});

test('a box that will not make it has the token cancelled, so the name is free again', async () => {
  const { core, box, ask } = await lastingFleet();
  box.answer = { ok: false, text: 'pve.lan:8006 would not make the machine: no room' };
  const r = await ask(alice, 'holder');
  assert.equal(r.ok, false);
  assert.match(r.text, /no room/);
  assert.equal(core.joinTokens.outstanding().filter((t) => t.hostId === 'lab-box').length, 0);
  box.answer = { ok: true, text: 'Making lab-box' };
  assert.equal((await ask(alice, 'holder')).ok, true, 'asked again, the same name goes through');
});

test('a name the fleet has had is refused as taken, in words that offer no pin', async () => {
  const { core, ask } = await lastingFleet();
  const key = await generateKeyPair();
  await core.hostIds.enrol({ hostId: 'lab-box', publicJwk: key.publicJwk, enrolledBy: alice.email });
  const r = await ask(alice, 'holder');
  assert.equal(r.error?.code, 'name_taken');
  assert.equal(r.text, 'A machine named lab-box is already in this fleet, or was. Pick another name. Nothing was made.');
});

test('the host a lasting machine joins as carries where it was made, to its owner and the admin only', async () => {
  const { core, ask } = await lastingFleet();
  const made = await ask(alice, 'holder');
  assert.equal(made.ok, true);
  const minted = /** @type {any} */ ([...core.joinTokens.tokens.values()].find((t) => t.hostId === 'lab-box'));
  // Spent as a machine spends it: the token's own secret is only in what was sent, so mint one the same way here.
  core.joinTokens.tokens.delete(minted.id);
  const again = await core.joinTokens.mint({ hostId: 'lab-box', actor: alice.email, hours: 1, madeOn: { kind: 'proxmox', address: ADDRESS } });
  assert.equal(again.ok, true);
  // Kept across a restart of the coordinator, as a token waiting is.
  const restored = new CoordinatorCore({ logger: quiet });
  restored.joinTokens.restore(core.joinTokens.serialise());
  assert.deepEqual([...restored.joinTokens.tokens.values()].find((t) => t.hostId === 'lab-box')?.madeOn, { kind: 'proxmox', address: ADDRESS });
  const key = await generateKeyPair();
  const joined = await core.enrolJoin({ token: /** @type {any} */ (again).token, publicJwk: key.publicJwk, hostId: 'lab-box' });
  assert.equal(joined.status, 200);
  assert.deepEqual(core.hostIds.get('lab-box')?.madeOn, { kind: 'proxmox', address: ADDRESS });
  core.hostConnected('lab-box', () => {});
  const seen = (/** @type {any} */ who) => core.snapshot(who).hosts.find((/** @type {any} */ h) => h.hostId === 'lab-box')?.lasting;
  assert.deepEqual(seen(alice), { kind: 'proxmox', address: ADDRESS });
  assert.deepEqual(seen(eli), { kind: 'proxmox', address: ADDRESS });
  assert.equal(seen(bob), undefined, 'an address on alice’s network is not bob’s to see');
  // And its row says it joined.
  core.registry.recordHealth('holder', /** @type {any} */ ({ ...core.registry.get('holder')?.health, xo: [cluster({ holder: true, lasting: [{ name: 'lab-box', state: 'Running', cpus: 4, memory: 8 * 1024 ** 3, disk: 64 * 1024 ** 3, behind: 'fence', madeAt: Date.now() }] })] }));
  const listed = core.snapshot(alice).hypervisors.find((/** @type {any} */ h) => h.address === ADDRESS)?.lasting;
  assert.deepEqual(listed.map((/** @type {any} */ m) => [m.name, m.joined, m.behind]), [['lab-box', 'yes', 'fence']]);
});

test('removed: out of the fleet only once the box says its VM is gone', async () => {
  const { core, box, ask } = await lastingFleet();
  const key = await generateKeyPair();
  await core.hostIds.enrol({ hostId: 'lab-box', publicJwk: key.publicJwk, enrolledBy: alice.email, madeOn: { kind: 'proxmox', address: ADDRESS } });
  core.hostConnected('lab-box', () => {});
  box.answer = { ok: false, unreachable: true, text: 'pve.lan:8006 could not be reached from here' };
  const failed = await ask(alice, 'holder', { op: 'remove', name: 'lab-box' });
  assert.equal(failed.ok, false);
  assert.equal(core.hostIds.get('lab-box')?.revokedAt, null, 'a box that could not reach it leaves it in the fleet');
  // Somebody else may not remove it, whatever box they ask.
  assert.equal((await ask(bob, 'holder', { op: 'remove', name: 'lab-box' })).error?.code, 'not_yours');
  box.answer = { ok: true, text: 'lab-box is removed with its disk.' };
  const done = await ask(alice, 'holder', { op: 'remove', name: 'lab-box' });
  assert.equal(done.ok, true);
  assert.ok(core.hostIds.get('lab-box')?.revokedAt, 'revoked once the box said so');
  // A host that joined some other way is no lasting machine.
  await core.hostIds.enrol({ hostId: 'plain', publicJwk: (await generateKeyPair()).publicJwk, enrolledBy: alice.email });
  assert.equal((await ask(alice, 'holder', { op: 'remove', name: 'plain' })).error?.code, 'bad_params');
});

test('a hypervisor’s row says which box to sign for, the holder first, and why not when it cannot', async () => {
  const { core, row } = await lastingFleet();
  const r = row();
  assert.equal(r.lastingBy, 'holder', 'its own machine first, and never the box from before 32');
  assert.equal(r.lastingWhy, null);
  assert.deepEqual(r.lasting, []);
  assert.deepEqual(r.nested, { state: 'yes', why: null, node: 'pve1', vendor: 'intel' });
  assert.equal(r.diskResize, true);
  // The images say which can make one, and how big a disk is.
  const image = core.snapshot(alice).vmImages.find((/** @type {any} */ i) => i.template === IMAGE);
  assert.deepEqual([image.nested, image.disk], ['yes', 16]);

  /** Every box reports `xo` as given. @param {Record<string, unknown>} over @param {number} [protocol] */
  const all = (over, protocol = PROTOCOL_VERSION) => {
    for (const id of ['holder', 'ops', 'old']) core.registry.recordHealth(id, /** @type {any} */ ({ ...core.registry.get(id)?.health, protocol: id === 'old' ? LASTING_PROTOCOL - 1 : protocol, xo: [cluster(over)] }));
  };
  all({ images: [{ id: FLAT, name: 'x', nested: 'no', nestedWhy: 'node_off', nestedNode: 'pve2' }] });
  assert.deepEqual([row().lastingWhy, row().lastingBy], ['nested_off', 'holder'], 'removing still has a box to ask');
  all({ images: [{ id: OLD_IMAGE, name: 'x', nested: null, nestedWhy: 'not_checked' }] });
  assert.equal(row().lastingWhy, 'nested_unknown');
  all({ kind: 'xo', images: [{ id: OLD_IMAGE, name: 'x', nested: 'no', nestedWhy: 'no_hvm' }] });
  assert.equal(core.snapshot(alice).hypervisors.find((/** @type {any} */ h) => h.kind === 'xo').lastingWhy, 'no_hvm');
  all({ images: [] });
  assert.equal(row().lastingWhy, 'no_image');
  all({ reachable: false, images: [] });
  assert.deepEqual([row().lastingWhy, row().lastingBy], ['unreachable', null]);
  all({}, LASTING_PROTOCOL - 1);
  assert.deepEqual([row().lastingWhy, row().lastingBy, row().lasting], ['outdated', null, null], 'nothing said by a box from before 32 is cannot tell');
});

test('a box’s word about microVMs reaches the phones in its words, and nothing else does', () => {
  const core = new CoordinatorCore({ logger: quiet });
  const platform = (/** @type {Record<string, unknown>} */ p) => {
    core.registry.connect('box', () => {});
    core.registry.recordHealth('box', /** @type {any} */ ({ hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 1, running: 0, free: 1, sessions: [], platform: { os: 'linux', ...p } }));
    return core.snapshot(eli).hosts.find((/** @type {any} */ h) => h.hostId === 'box')?.health?.platform;
  };
  assert.deepEqual(platform({ kvm: 'unavailable', kvmWhy: 'no_access' }), { os: 'linux', kvm: 'unavailable', kvmWhy: 'no_access' });
  assert.deepEqual(platform({ kvm: 'yes', kvmWhy: 'tired' }), { os: 'linux' }, 'a word that is not one is left out, never defaulted');
});
