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
import { LEFT_FILE, LEFT_REDIAL_MS, leftText, readLeft } from '../src/fleet/host/left-fleet.js';
import { RELOCATE_DIAL_AFTER_MS } from '../src/fleet/host/relocation.js';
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
  /** @param {string} id */
  const forget = (id) => sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `forgetfleet-${String(++n).padStart(4, '0')}`, verb: 'forgetfleet', params: { fleet: id }, issuedAt: Date.now() });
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
  assert.match(r.text, /^This machine's fleet was deleted on \d{4}-\d{2}-\d{2}\. To join another, enrol it there: fleetwright-sidecar enrol <pin>\.$/);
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

test('after being told, the transport does not dial again within the day, and dials once when it is up', async (t) => {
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
  t.mock.timers.tick(LEFT_REDIAL_MS - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(dials, 0, 'it dialled again within the day');
  t.mock.timers.tick(1);
  await new Promise((r) => setImmediate(r));
  assert.equal(dials, 1);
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

test('a box names the fleet it pinned in the requests it signs for the minter, and a box that pinned none names nothing', async (t) => {
  const keys = await generateKeyPair();
  const hostKey = { publicJwk: keys.publicJwk, sign: (/** @type {string} */ m) => sign(keys.privateJwk, m) };
  const minter = await generateKeyPair();
  for (const fleet of [A, null]) {
    // The key list's request (intent-keys.js).
    /** @type {any[]} */
    const asked = [];
    const intentKeys = new IntentKeys({
      origin: 'https://yumi.fltwrt.com',
      dir: tempDir(t),
      hostKey,
      fleet: () => fleet,
      ask: async (request, signature) => (asked.push({ request, signature }), { ok: false, text: 'not now' }),
      fetchImpl: /** @type {any} */ (async () => new Response(JSON.stringify({ ok: true, v: 1, key: {}, signing: { kty: 'EC', crv: 'P-256', x: minter.publicJwk.x, y: minter.publicJwk.y } }), { headers: { 'content-type': 'application/json' } })),
    });
    await intentKeys.refresh();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].request.fleet, fleet ?? undefined);
    assert.equal(await verify(keys.publicJwk, asked[0].signature, signingInput('vault-keys', asked[0].request)), true);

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
      ...(fleet ? { fleet } : {}),
    });
    t.after(() => sidecar.stop());
    await sidecar.syncVault();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].request.fleet, fleet ?? undefined);
    assert.equal(await verify(keys.publicJwk, sent[0].signature, signingInput('vault-box', sent[0].request)), true);
  }
});

test('the sentence names the day in UTC and the command to join another fleet', () => {
  assert.equal(leftText(Date.parse('2027-01-11T23:30:00Z')), "This machine's fleet was deleted on 2027-01-11. To join another, enrol it there: fleetwright-sidecar enrol <pin>.");
});
