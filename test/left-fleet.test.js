// A box whose fleet was deleted (protocol 29, `forgetfleet`,
// src/fleet/host/left-fleet.js), and a box naming its fleet in what it asks
// the minter for (protocol 29, minter/vault.js boxFleet).
//
//   node --test test/left-fleet.test.js
//
// A real sidecar in front of a stand-in hub, with a transport that records
// what it is told; and the real WebSocket transport under mock timers, for
// the one thing a test of the sidecar alone cannot see: that it does not
// dial again within the day.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { WebSocketTransport } from '../src/fleet/host/transports/websocket.js';
import { enrol } from '../src/fleet/host/identity.js';
import { IntentKeys } from '../src/fleet/host/intent-keys.js';
import { LEFT_FILE, LEFT_REDIAL_MS, leftText, readLeft, joiningAnother } from '../src/fleet/host/left-fleet.js';
import { RELOCATE_DIAL_AFTER_MS, RELOCATION_FILE } from '../src/fleet/host/relocation.js';
import { MINTER_KEY_FILE } from '../src/fleet/host/intent-keys.js';
import { FLEET_FILE } from '../src/fleet/host/fleet-pin.js';
import { PIN_FILE } from '../src/fleet/host/pinned-admins.js';
import { forgetInput } from '../src/fleet/protocol/forget-fleet.js';
import { enrolNextStep } from '../src/fleet/host/enrol-next.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { generateKeyPair, sign, verify, signingInput } from '../src/fleet/crypto.js';
import { startStubHub } from './helpers/stub-hub.js';

const A = 'k3v9q2m7x4t8w1p6r5zc';
const B = 'b7n2c9d4f1g6h3j8k5mq';

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'left-fleet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Box `pi` in fleet `fleet` (or none), with a transport that writes down
 * every slowing and every hang-up it is asked for.
 *
 * @param {import('node:test').TestContext} t @param {{ fleet?: string|null, dir?: string }} [o]
 */
async function box(t, { fleet = A, dir = tempDir(t) } = {}) {
  const stub = await startStubHub();
  t.after(() => stub.close());
  /** @type {Array<[string, number]>} */
  const told = [];
  const transport = {
    origin: 'https://yumi.fltwrt.com',
    onMessage() {},
    send() {},
    start: async () => true,
    stop: async () => true,
    slow: (/** @type {number} */ ms) => void told.push(['slow', ms]),
    leave: (/** @type {number} */ ms) => void told.push(['leave', ms]),
  };
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ (transport),
    hostId: 'pi',
    healthIntervalMs: 0,
    watch: false,
    xoStateDir: dir,
    ...(fleet ? { fleet } : {}),
  });
  t.after(() => sidecar.stop());
  let n = 0;
  /** @param {string} id @param {unknown} [farewell] */
  const forget = (id, farewell) => sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `forgetfleet-${String(++n).padStart(4, '0')}`, verb: 'forgetfleet', params: { fleet: id, ...(farewell === undefined ? {} : { farewell }) }, issuedAt: Date.now() });
  return { sidecar, told, dir, forget };
}

const settle = () => new Promise((r) => setTimeout(r, RELOCATE_DIAL_AFTER_MS + 100));

test('a box told its own fleet was deleted writes it down, says what to do, and hangs up for a day; its sessions are not touched', async (t) => {
  const { sidecar, told, dir, forget } = await box(t);
  const r = await forget(A);
  assert.equal(r.ok, true, r.text);
  const kept = readLeft(dir);
  assert.equal(kept?.fleet, A);
  assert.equal(r.text, leftText(/** @type {number} */ (kept?.at)));
  await settle();
  assert.deepEqual(told, [['leave', LEFT_REDIAL_MS]]);
  const { left } = await sidecar.health();
  assert.deepEqual(left, { fleet: A, at: kept?.at, text: r.text });
  // STARTED AGAIN, it reads that back and dials once a day from the start.
  const again = await box(t, { dir });
  await again.sidecar.start();
  assert.deepEqual(again.told, [['slow', LEFT_REDIAL_MS]]);
  assert.equal((await again.sidecar.health()).left?.fleet, A);
});

test('a box told another fleet was deleted, or that pinned none, carries on: nothing written, nothing hung up', async (t) => {
  for (const [what, fleet] of /** @type {Array<[string, string|null]>} */ ([['in fleet b', B], ['in no fleet', null]])) {
    const { sidecar, told, dir, forget } = await box(t, { fleet });
    const r = await forget(A);
    assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'wrong_fleet', 'This machine is in another fleet than the one that was deleted, so it carries on.'], what);
    await settle();
    assert.deepEqual(told, [], what);
    assert.equal(existsSync(path.join(dir, LEFT_FILE)), false, what);
    assert.equal((await sidecar.health()).left, null, what);
  }
});

test('after being told, the transport does not dial again within the day, nor within the day after a dial that fails', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let dials = 0;
  const transport = new WebSocketTransport({
    origin: 'https://yumi.fltwrt.com',
    hostId: 'pi',
    // Each dial asks for a proof first; failing here stands in for an
    // address that no longer answers, and counts the dial.
    proof: async () => { dials += 1; throw new Error('this fleet was deleted'); },
  });
  t.after(() => transport.stop());
  transport.leave(LEFT_REDIAL_MS);
  /** @param {number} ms */
  const tick = async (ms) => { t.mock.timers.tick(ms); for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
  await tick(LEFT_REDIAL_MS - 1);
  assert.equal(dials, 0, 'it dialled again within the day');
  await tick(1);
  assert.equal(dials, 1);
  // THE DIAL FAILED, as it will at an address whose fleet is gone: the next
  // is a day away too, not the backoff's seconds.
  await tick(LEFT_REDIAL_MS - 1);
  assert.equal(dials, 1, 'a failed dial was tried again within the day');
  await tick(1);
  assert.equal(dials, 2);
  // AND NOTHING SLOWS IT ONCE ITS FLEET ANSWERS AGAIN (sidecar.js #rejoined).
  transport.slow(0);
  assert.equal(transport.floorMs, 0);
});

test('enrolling again deletes the note that the last fleet was deleted, and a refused enrolment keeps it', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, LEFT_FILE), `${JSON.stringify({ fleet: A, at: Date.now() })}\n`);
  const keys = await generateKeyPair();
  /** @param {boolean} ok */
  const coordinator = (ok) => /** @type {any} */ (async () => new Response(JSON.stringify(ok ? { ok: true, hostId: 'pi' } : { ok: false, text: 'That pin is not one this fleet issued.' }), { status: ok ? 200 : 403 }));
  await assert.rejects(enrol({ origin: 'https://koji.fltwrt.com', code: '123456', hostId: 'pi', publicJwk: keys.publicJwk, fetchImpl: coordinator(false), stateDir: dir }), /not one this fleet issued/);
  assert.equal(readLeft(dir)?.fleet, A);
  await enrol({ origin: 'https://koji.fltwrt.com', code: '123456', hostId: 'pi', publicJwk: keys.publicJwk, fetchImpl: coordinator(true), stateDir: dir });
  assert.equal(existsSync(path.join(dir, LEFT_FILE)), false);
});

test('a box names the fleet it pinned in what it signs for the minter only where the minter says it takes it, and a box that pinned none names nothing', async (t) => {
  const keys = await generateKeyPair();
  const hostKey = { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) };
  const minter = await generateKeyPair();
  // A MINTER FROM BEFORE says nothing of fleets, and refuses a signature
  // over a field it does not know: a box on one names nothing.
  for (const [what, fleet, fleets, named] of /** @type {Array<[string, string|null, boolean, boolean]>} */ ([
    ['a minter that takes it', A, true, true],
    ['a minter from before', A, false, false],
    ['a box in no fleet', null, true, false],
  ])) {
    const wellKnown = /** @type {any} */ (async () => new Response(JSON.stringify({ ok: true, v: 1, key: {}, signing: { kty: 'EC', crv: 'P-256', x: minter.publicJwk.x, y: minter.publicJwk.y }, ...(fleets ? { fleets: true } : {}) }), { headers: { 'content-type': 'application/json' } }));
    // The key list's request (intent-keys.js).
    /** @type {any[]} */
    const asked = [];
    const intentKeys = new IntentKeys({
      origin: 'https://yumi.fltwrt.com',
      dir: tempDir(t),
      hostKey,
      fleet: () => fleet,
      ask: async (request, signature) => (asked.push({ request, signature }), { ok: false, text: 'not now' }),
      fetchImpl: wellKnown,
    });
    await intentKeys.refresh();
    assert.equal(asked.length, 1, what);
    assert.equal(asked[0].request.fleet, named ? fleet : undefined, what);
    assert.equal(await verify(keys.publicJwk, asked[0].signature, signingInput('vault-keys', asked[0].request)), true, what);

    // The vault's request (sidecar.js #askVault).
    const stub = await startStubHub();
    t.after(() => stub.close());
    /** @type {any[]} */
    const sent = [];
    const sidecar = new Sidecar({
      hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
      transport: /** @type {any} */ ({ origin: 'https://yumi.fltwrt.com', onMessage() {}, start: async () => true, stop: async () => {}, send: (/** @type {any} */ f) => (f.kind === 'vault' ? (sent.push(f), true) : true) }),
      hostId: 'pi',
      watch: false,
      healthIntervalMs: 0,
      renewIntervalMs: 0,
      vaultIntervalMs: 600_000,
      mintTimeoutMs: 50,
      vaultKey: hostKey,
      xoStateDir: tempDir(t),
      fetchImpl: wellKnown,
      ...(fleet ? { fleet } : {}),
    });
    t.after(() => sidecar.stop());
    await sidecar.syncVault();
    assert.equal(sent.length, 1, what);
    assert.equal(sent[0].request.fleet, named ? fleet : undefined, what);
    assert.equal(await verify(keys.publicJwk, sent[0].signature, signingInput('vault-box', sent[0].request)), true, what);
  }
});

test('a box that pins its admins, or keeps its minter\'s key, takes its fleet being deleted only on the minter\'s signed word', async (t) => {
  const minter = await generateKeyPair();
  const other = await generateKeyPair();
  /** A farewell as the minter signs it (worker/src/minter.js /fleet/forget). @param {any} key @param {string} fleet @param {number} [at] */
  const farewell = async (key, fleet, at = Date.now()) => {
    const f = { v: /** @type {1} */ (1), fleet, at };
    return JSON.stringify({ forget: f, signature: await sign(key.privateJwk, forgetInput(f)) });
  };
  for (const [what, setUp] of /** @type {Array<[string, (dir: string) => void]>} */ ([
    ['pins its admins', (dir) => {
      writeFileSync(path.join(dir, PIN_FILE), `${JSON.stringify({ admins: ['eli@a.test'] })}\n`);
      writeFileSync(path.join(dir, MINTER_KEY_FILE), `${JSON.stringify({ kty: 'EC', crv: 'P-256', x: minter.publicJwk.x, y: minter.publicJwk.y })}\n`);
    }],
    ['keeps its minter\'s key', (dir) => writeFileSync(path.join(dir, MINTER_KEY_FILE), `${JSON.stringify({ kty: 'EC', crv: 'P-256', x: minter.publicJwk.x, y: minter.publicJwk.y })}\n`)],
  ])) {
    const dir = tempDir(t);
    setUp(dir);
    const { told, forget } = await box(t, { dir });
    for (const [why, word] of /** @type {Array<[string, unknown]>} */ ([
      ['no word', undefined],
      ['another key', await farewell(other, A)],
      ['another fleet', await farewell(minter, B)],
      ['a word from the future', await farewell(minter, A, Date.now() + 3_600_000)],
      ['not a word at all', 'gone'],
    ])) {
      const r = await forget(A, word);
      assert.deepEqual([r.ok, r.error?.code], [false, 'farewell_unsigned'], `${what}, ${why}: ${r.text}`);
    }
    await settle();
    assert.deepEqual(told, [], what);
    assert.equal(readLeft(dir), null, what);
    const r = await forget(A, await farewell(minter, A));
    assert.equal(r.ok, true, `${what}: ${r.text}`);
    assert.equal(readLeft(dir)?.fleet, A, what);
  }
});

test('a box that guards nothing does not check a farewell, and one that guards itself with no minter key says that is why', async (t) => {
  const minter = await generateKeyPair();
  const f = { v: /** @type {1} */ (1), fleet: A, at: Date.now() };
  const genuine = JSON.stringify({ forget: f, signature: await sign(minter.privateJwk, forgetInput(f)) });
  // GUARDING NOTHING, holding no key of the minter's: the genuine farewell
  // is taken as the bare verb is, not refused for a key it never held.
  const open = await box(t);
  const r = await open.forget(A, genuine);
  assert.equal(r.ok, true, r.text);
  assert.equal(readLeft(open.dir)?.fleet, A);
  // PINNING ITS ADMINS, with no key kept and none to be had: refused, and
  // the sentence says it holds no key, not that the word was unsigned.
  const dir = tempDir(t);
  writeFileSync(path.join(dir, PIN_FILE), `${JSON.stringify({ admins: ['eli@a.test'] })}\n`);
  const guarded = await box(t, { dir });
  const no = await guarded.forget(A, genuine);
  assert.deepEqual([no.ok, no.error?.code, no.text], [false, 'farewell_no_key', 'This machine takes its fleet being deleted only on the word of its minter, and it holds no key of the minter’s to check that word with, so it carries on.']);
  assert.equal(readLeft(dir), null);
});

test('a config frame from its fleet in the half second before the hang-up keeps it: no day-long wait after it', async (t) => {
  const { sidecar, told, dir, forget } = await box(t);
  assert.equal((await forget(A)).ok, true);
  await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet: A } });
  await settle();
  assert.equal(readLeft(dir), null);
  assert.equal((await sidecar.health()).left, null);
  assert.deepEqual(told, [['slow', 0]], 'it hung up for a day after its fleet answered');
});

test('its fleet answering again by name undoes it: the note goes and the box dials as usual; another fleet naming itself does not', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, LEFT_FILE), `${JSON.stringify({ fleet: A, at: Date.now() })}\n`);
  const { sidecar, told } = await box(t, { dir });
  await sidecar.start();
  assert.deepEqual(told, [['slow', LEFT_REDIAL_MS]]);
  await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet: B } });
  assert.equal(readLeft(dir)?.fleet, A, 'another fleet undid it');
  await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet: A } });
  assert.equal(readLeft(dir), null);
  assert.equal((await sidecar.health()).left, null);
  assert.deepEqual(told.at(-1), ['slow', 0]);
});

test('enrolling in another fleet forgets the last one\'s pin and any move, and says to start the running sidecar again', async (t) => {
  const keys = await generateKeyPair();
  const ok = /** @type {any} */ (async () => new Response(JSON.stringify({ ok: true, hostId: 'pi' }), { status: 200 }));
  /** @param {boolean} [left] */
  const pinned = (left = false) => {
    const dir = tempDir(t);
    writeFileSync(path.join(dir, FLEET_FILE), `${A}\n`);
    writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: 'https://fleet.thetech.network', to: 'https://yumi.fltwrt.com', at: 1, confirmedAt: 2 })}\n`);
    if (left) writeFileSync(path.join(dir, LEFT_FILE), `${JSON.stringify({ fleet: A, at: Date.now() })}\n`);
    return dir;
  };
  // WHICH IS ANOTHER FLEET: its own was deleted, or the address is not the last one.
  assert.equal(joiningAnother({ dir: pinned(true), origin: 'https://yumi.fltwrt.com', assignedBy: 'https://yumi.fltwrt.com' }), true);
  assert.equal(joiningAnother({ dir: pinned(), origin: 'https://koji.fltwrt.com', assignedBy: 'https://yumi.fltwrt.com' }), true);
  assert.equal(joiningAnother({ dir: pinned(), origin: 'https://yumi.fltwrt.com/', assignedBy: 'https://yumi.fltwrt.com' }), false);
  assert.equal(joiningAnother({ dir: pinned(), origin: 'https://yumi.fltwrt.com', assignedBy: null }), false);
  // A BOX ROUND C MOVED, enrolled again at its own fleet's new address: it
  // enrolled at the old one, which a move never rewrites, and it uses the
  // new one. The same fleet, so its move and its pin stay, and it does not
  // go back to the old address (second server review, B2).
  const moved = pinned();
  assert.equal(joiningAnother({ dir: moved, origin: 'https://yumi.fltwrt.com', assignedBy: 'https://fleet.thetech.network' }), false);
  // From anywhere else it is another fleet, moved or not.
  assert.equal(joiningAnother({ dir: moved, origin: 'https://koji.fltwrt.com', assignedBy: 'https://fleet.thetech.network' }), true);
  assert.equal(joiningAnother({ dir: moved, origin: 'https://fleet.thetech.network', assignedBy: 'https://koji.fltwrt.com' }), true);
  // MID-MOVE, the new address not yet confirmed: enrolled again at the old
  // address it is still this fleet, and at the new one too; elsewhere not.
  const moving = tempDir(t);
  writeFileSync(path.join(moving, FLEET_FILE), `${A}\n`);
  writeFileSync(path.join(moving, RELOCATION_FILE), `${JSON.stringify({ from: 'https://fleet.thetech.network', to: 'https://yumi.fltwrt.com', at: 1, confirmedAt: null })}\n`);
  assert.equal(joiningAnother({ dir: moving, origin: 'https://fleet.thetech.network', assignedBy: 'https://fleet.thetech.network' }), false, 'a box mid-move enrolled at its old address was called another fleet');
  assert.equal(joiningAnother({ dir: moving, origin: 'https://yumi.fltwrt.com', assignedBy: 'https://fleet.thetech.network' }), false);
  assert.equal(joiningAnother({ dir: moving, origin: 'https://koji.fltwrt.com', assignedBy: 'https://fleet.thetech.network' }), true);
  // CONFIRMED, the old address is still the same fleet's alias: enrolled
  // there again, its pin and move stay.
  assert.equal(joiningAnother({ dir: moved, origin: 'https://fleet.thetech.network', assignedBy: 'https://fleet.thetech.network' }), false, 'a box enrolled again at its fleet\'s old address after a confirmed move was called another fleet');
  // ENROLLED AT THE NEW ADDRESS, then again at the old one, still aliased:
  // the same fleet.
  assert.equal(joiningAnother({ dir: moved, origin: 'https://fleet.thetech.network', assignedBy: 'https://yumi.fltwrt.com' }), false, 'a box enrolled at the new address and then the old was called another fleet');

  const dir = pinned(true);
  await enrol({ origin: 'https://koji.fltwrt.com', code: '123456', hostId: 'pi', publicJwk: keys.publicJwk, fetchImpl: ok, stateDir: dir, joining: true });
  for (const file of [FLEET_FILE, RELOCATION_FILE, LEFT_FILE]) assert.equal(existsSync(path.join(dir, file)), false, file);
  // THE SAME FLEET ENROLLED AGAIN keeps its pin.
  const same = pinned();
  await enrol({ origin: 'https://yumi.fltwrt.com', code: '123456', hostId: 'pi', publicJwk: keys.publicJwk, fetchImpl: ok, stateDir: same });
  assert.equal(existsSync(path.join(same, FLEET_FILE)), true);

  // A RUNNING SIDECAR holds the fleet it left: restart, the one time the verb is that.
  const base = { unitInstalled: true, state: 'active', tty: false, quiet: false, maxBackoffMs: 60_000, platform: 'linux' };
  assert.deepEqual(enrolNextStep({ ...base, joined: true }), { kind: 'tell-restart', text: 'The sidecar is still running for the fleet this machine left. Start it again to join this one:  sudo systemctl restart fleetwright-sidecar' });
  assert.equal(enrolNextStep(base).kind, 'connects-itself');
  assert.equal(enrolNextStep({ ...base, state: 'inactive', joined: true }).kind, 'tell-start');
});

test('the sentence names the day in UTC and how to join another fleet: its address, then a pin from it', () => {
  assert.equal(leftText(Date.parse('2027-01-11T23:30:00Z')), "This machine's fleet was deleted on 2027-01-11. To join another, set FLEETWRIGHT_COORDINATOR_URL in its env file to that fleet's address and run fleetwright-sidecar enrol with a pin from it.");
});
