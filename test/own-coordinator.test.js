// A box of the person's own in the coordinator (docs/api-engines.md, "A
// machine on a box of your own"): its image among the machine images, marked
// `own` and named for the box; making one asked of that box with a ticket;
// the machine listed, and gone at the box's next look once the box has ended
// it. And the one kind of `sandbox` place this release lists: a box from
// before it could report a machine rented at a sandbox provider, which is
// left out of every list and never asked for (core.js, xoFor).
//
//   node --test test/own-coordinator.test.js
//
// The box is played by a transport that answers from a function, as in
// test/pool-vms-coordinator.test.js. What the entry looks like is the
// driver's own report, which test/own-pools.test.js holds against the hub.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const ELI = 'eli@example.com';
const eli = { email: ELI, admin: true };
const sam = { email: 'sam@example.com', admin: false };

const health = (/** @type {any[]} */ xo) => ({ kind: 'health', health: { hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], xo } });

test('a box of the person’s own is a place marked own and named for the box, and its machine goes at the box’s next look', async () => {
  const core = new CoordinatorCore({});
  core.registry.connect('deb132', () => {});
  const OWN = '6f1e2d3c-4b5a-8697-8a1b-2c3d4e5f6a7b';
  const own = (/** @type {any} */ over = {}) => ({ address: 'own:deb132', owner: ELI, kind: 'sandbox', own: true, provider: 'deb132', reachable: true, pools: [], images: [{ id: OWN, name: 'Linux, with the fleet' }], networks: [], machines: [], ...over });
  core.registry.recordHealth('deb132', health([own()]).health);
  const mine = core.snapshot(eli);
  assert.deepEqual(mine.vmImages.map((/** @type {any} */ i) => [i.template, i.kind, i.provider, i.own, i.address]), [[OWN, 'sandbox', 'deb132', true, 'own:deb132']]);
  assert.deepEqual(mine.hypervisors.map((/** @type {any} */ h) => [h.address, h.kind, h.provider, h.own, h.images]), [['own:deb132', 'sandbox', 'deb132', true, 1]]);
  assert.deepEqual(core.snapshot(sam).vmImages, [], 'a box makes these for the people it is approved for, and says whose each is');

  // A HYPERVISOR'S ENTRY THAT SAYS `own` is what it was before: only a
  // `sandbox` place is a box of the person's own.
  core.registry.recordHealth('deb132', health([own({ address: 'xo.lan', kind: 'xo', pools: ['p'] })]).health);
  assert.deepEqual(core.snapshot(eli).hypervisors.map((/** @type {any} */ h) => [h.kind, h.own]), [['xo', false]]);

  // WHY IT OFFERS NO IMAGE YET reaches the person while the box is reached:
  // it is building one.
  core.registry.recordHealth('deb132', health([own({ images: [], problem: 'This machine is building its machine image, which takes a few minutes the first time and after an update.' })]).health);
  assert.deepEqual(core.snapshot(eli).hypervisors.map((/** @type {any} */ h) => [h.address, h.images, h.boxes[0].problem]), [
    ['own:deb132', 0, 'This machine is building its machine image, which takes a few minutes the first time and after an update.'],
  ]);

  // MADE AS ANY MACHINE IS: the box is asked, with a ticket, and the record names the box it is on.
  core.registry.recordHealth('deb132', health([own()]).health);
  /** @type {any[]} */
  const asked = [];
  core.send = /** @type {any} */ (async (/** @type {any} */ host, /** @type {any} */ spec) => {
    asked.push({ hostId: host.hostId, spec });
    return { ok: true, text: 'Made it on deb132.' };
  });
  const r = /** @type {any} */ (await core.dispatch({ verb: 'provision', params: { platform: 'vm', template: OWN }, actor: `fleet:${ELI}`, requester: eli }));
  assert.equal(r.ok, true, r.text);
  assert.ok(asked[0].spec.params.ticket, 'the machine enrols with a ticket, as a VM does');
  assert.equal(core.events.find((e) => e.event === 'vm.requested')?.text, `${ELI} asked for a machine from Linux, with the fleet on deb132, as ${r.vm}`);
  const key = await generateKeyPair();
  assert.equal((await core.enrolVm({ ticket: asked[0].spec.params.ticket, publicJwk: key.publicJwk })).status, 200);
  core.registry.connect(r.vm, () => {}, { ephemeral: true, owner: ELI, actsFor: ELI });
  const until = Date.now() + 1_800_000;
  await core.onHostMessage('deb132', health([own({ machines: [{ name: r.vm, id: r.vm, state: 'Running', until, madeAt: until - 1_800_000, cpus: null, memory: null, image: 'Linux, with the fleet' }] })]));
  const [listed] = core.snapshot(eli).vmMachines;
  assert.deepEqual([listed.name, listed.kind, listed.provider, listed.own, listed.state, listed.until], [r.vm, 'sandbox', 'deb132', true, 'Running', until]);
  // THE BOX COULD NOT LOOK (its Podman did not answer): that says nothing about the machine.
  core.hostDisconnected(r.vm, 'socket closed: 1006');
  const retired = () => core.events.filter((e) => e.event === 'host.retired').map((e) => e.hostId);
  await core.onHostMessage('deb132', health([own({ reachable: false, problem: 'Podman could not list this machine’s containers' })]));
  assert.deepEqual(retired(), []);
  // IT LOOKED, AND THE CONTAINER IS GONE: its time was up, and the box ended it.
  await core.onHostMessage('deb132', health([own()]));
  assert.deepEqual(retired(), [r.vm]);
});

test('a sandbox place that is not a box of the person’s own is listed nowhere and never asked for', async () => {
  // What a box from before this release reported for a key at a sandbox
  // provider: `sandbox`, a provider's name, and not `own`. Beside it on the
  // same box, a box of the person's own, which is listed as before.
  const core = new CoordinatorCore({});
  core.registry.connect('deb132', () => {});
  const RENTED = '1a2b3c4d-5e6f-8a7b-9c8d-0e1f2a3b4c5d';
  const OWN = '6f1e2d3c-4b5a-8697-8a1b-2c3d4e5f6a7b';
  const rented = (/** @type {any} */ over = {}) => ({ address: 'e2b', owner: ELI, kind: 'sandbox', provider: 'E2B', reachable: true, pools: [], images: [{ id: RENTED, name: 'Linux, rented' }], networks: [], machines: [], ...over });
  const own = { address: 'own:deb132', owner: ELI, kind: 'sandbox', own: true, provider: 'deb132', reachable: true, pools: [], images: [{ id: OWN, name: 'Linux, with the fleet' }], networks: [], machines: [] };
  // A machine that box made there, still connected, as one made before an update would be.
  core.registry.connect('vm-0123456789ab', () => {}, { ephemeral: true, owner: ELI, actsFor: ELI });
  core.registry.recordHealth('deb132', health([rented({ machines: [{ name: 'vm-0123456789ab', id: 'sbx-1', state: 'Running', until: Date.now() + 60_000 }] }), own]).health);
  // `own` that is not `true` is not own.
  core.registry.recordHealth('deb132', health([rented({ own: 'yes', machines: [{ name: 'vm-0123456789ab', id: 'sbx-1', state: 'Running', until: Date.now() + 60_000 }] }), own]).health);

  const mine = core.snapshot(eli);
  assert.deepEqual(mine.vmImages.map((/** @type {any} */ i) => i.template), [OWN], 'a sandbox provider’s image is offered');
  assert.deepEqual(mine.hypervisors.map((/** @type {any} */ h) => h.address), ['own:deb132'], 'a sandbox provider is listed as a place');
  assert.deepEqual(mine.vmMachines.map((/** @type {any} */ m) => m.name), [], 'a machine at a sandbox provider is listed');
  const box = core.snapshot({ email: ELI, admin: false }).hosts.find((/** @type {any} */ h) => h.hostId === 'deb132');
  assert.deepEqual(box.health.xo.map((/** @type {any} */ e) => e.address), ['own:deb132'], 'the box’s own report shows its person a sandbox provider');

  // NEVER ASKED FOR: no box is sent a ticket for a machine there.
  /** @type {any[]} */
  const asked = [];
  core.send = /** @type {any} */ (async (/** @type {any} */ host, /** @type {any} */ spec) => {
    asked.push({ hostId: host.hostId, spec });
    return { ok: true, text: 'Made it at E2B.' };
  });
  const r = /** @type {any} */ (await core.dispatch({ verb: 'provision', params: { platform: 'vm', template: RENTED }, actor: `fleet:${ELI}`, requester: eli }));
  assert.equal(r.ok, false, 'a machine was made at a sandbox provider');
  assert.deepEqual(asked, []);
});
