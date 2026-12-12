// The host at protocol 27: the fleet a box is in, pinned, and checked in
// every signature (CONTRACT-T §15.12, isolation 12's host half).
//
//   node --test test/host-fleet.test.js
//
// A real sidecar in front of a stand-in hub, with real P-256 signatures over
// the bytes in test/fixtures/parity/intent-signing-fleet.json, the file both
// phones build against: what a phone signs there is what this box checks
// here. The pin is read back through the path a restarted box takes, an
// operator's line in the env file through loadEnvFile and loadSidecarConfig;
// and the installer's own section that keeps that file is run against one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { IntentKeys } from '../src/fleet/host/intent-keys.js';
import { loadSidecarConfig, validateSidecarConfig } from '../src/fleet/host/config.js';
import { loadEnvFile } from '../src/core/env-file.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { delegationSigningInput, intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { startStubHub } from './helpers/stub-hub.js';

const ROOT = new URL('..', import.meta.url).pathname;
const fixture = JSON.parse(readFileSync(new URL('./fixtures/parity/intent-signing-fleet.json', import.meta.url), 'utf8'));
const { a: A, b: B } = fixture.fleets;
/** One start to box `pi`, as a phone in fleet a and a phone in fleet b sign it. */
const [IN_A, IN_B] = fixture.cases;
/** A day's grant a phone in fleet a made. */
const GRANT = fixture.delegations.find((/** @type {any} */ d) => d.fleet === A);
const NINA = 'nina@example.test';

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'host-fleet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Box `pi`, taking only what a person signed (or as `requireSigned` says),
 * pinned to `fleet` (or nothing) as a restarted box is by an operator's
 * FLEETWRIGHT_FLEET_ID, with Nina's phone on its key list. `dir` is its state
 * directory, where it pins a fleet it is told; `fleetSignatures` its
 * FLEETWRIGHT_FLEET_SIGNATURES.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ fleet?: string|null, dir?: string|null, now?: number, fleetSignatures?: 'transition'|'required', requireSigned?: 'all'|'off' }} [opts]
 */
async function box(t, { fleet = null, dir = null, now = Date.now(), fleetSignatures = 'transition', requireSigned = 'all' } = {}) {
  const stub = await startStubHub();
  t.after(() => stub.close());
  let stopped = 0;
  /** What the box sent its coordinator. @type {any[]} */
  const sent = [];
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send(/** @type {any} */ m) { sent.push(m); }, start: async () => true, stop: async () => { stopped += 1; return true; } }),
    hostId: 'pi',
    healthIntervalMs: 0,
    watch: false,
    // The fixture's intents were signed at one moment, long gone; freshness is not what this is about.
    maxSkewMs: 0,
    requireSigned,
    xoStateDir: dir,
    fleet,
    fleetSignatures,
  });
  t.after(() => sidecar.stop());
  const { publicJwk, privateJwk } = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) };
  const kid = await keyId(key);
  const keys = new IntentKeys({
    origin: 'https://coord.example.workers.dev', dir: null, now: () => now,
    hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }),
  });
  keys.directory = new Map([[NINA, [{ kid, key, label: 'Nina’s iPhone' }]]]);
  keys.listAt = now;
  sidecar.intentKeys = keys;
  /** @param {string} bytes  exactly what a phone signs */
  const signed = async (bytes) => ({ sig: await sign(privateJwk, bytes), kid });
  return { sidecar, stub, signed, sent, stopped: () => stopped };
}

/** @param {string} fleet */
const told = (fleet) => ({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet } });

// --- isolation 12, the host's half -------------------------------------------

test('isolation 12: a start a phone signed for pi in fleet b does not run at pi in fleet a; one signed for a does, and so does one from before 27, counted', async (t) => {
  /** @type {Array<[string, string|null, string, boolean, 'v1'|'v2'|null]>} */
  const cases = [
    ['signed for fleet a, at a box pinned to a', A, IN_A.v2, true, 'v2'],
    ['signed for fleet b, at a box pinned to a', A, IN_B.v2, false, null],
    ['signed before 27, with no fleet, at a box pinned to a', A, IN_A.v1, true, 'v1'],
    // A box no coordinator has named a fleet to cannot say a fleet's signature was made for it.
    ['signed for fleet a, at a box pinned to nothing', null, IN_A.v2, false, null],
  ];
  for (const [name, fleet, bytes, runs, held] of cases) {
    const { sidecar, stub, signed } = await box(t, { fleet });
    const r = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await signed(bytes)) });
    if (runs) {
      assert.equal(r.ok, true, `${name}: ${r.text}`);
      assert.equal(stub.commands.length, 1, `${name}: the start did not reach the hub`);
    } else {
      assert.deepEqual([r.ok, r.error?.code], [false, 'signature_required'], name);
      assert.deepEqual(stub.commands, [], `${name}: something reached the hub`);
    }
    // HOW MANY HELD AS EACH, so an operator sees v1 still in use before anything stops taking it.
    const { signatures } = await sidecar.health();
    assert.deepEqual([signatures.v1, signatures.v2], [held === 'v1' ? 1 : 0, held === 'v2' ? 1 : 0], name);
  }
});

test('isolation 12: a day’s grant a phone made in fleet a covers nothing at a box pinned to b', async (t) => {
  const now = GRANT.grant.issuedAt + 60_000;
  const stop = { id: 'idem-host-fleet-0001', actor: NINA, issuedAt: now, verb: 'stop', params: { name: 'build' } };
  for (const [fleet, covers] of /** @type {const} */ ([[A, true], [B, false]])) {
    const { sidecar, stub, signed } = await box(t, { fleet, now });
    const { sig, kid } = await signed(GRANT.v2);
    const r = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...stop, delegation: { grant: { ...GRANT.grant, fleet: GRANT.fleet }, sig, kid } });
    assert.deepEqual([r.ok, r.error?.code], covers ? [true, undefined] : [false, 'signature_required'], `at a box pinned to ${fleet}: ${r.text}`);
    assert.equal(stub.commands.length, covers ? 1 : 0);
  }
});

// --- the pin -------------------------------------------------------------------

test('a box with no pin takes the first fleet it is told, in its state directory, and refuses another after, staying connected', async (t) => {
  const dir = tempDir(t);
  const { sidecar, stopped } = await box(t, { dir });
  assert.deepEqual((await sidecar.health()).fleet, { id: null, pinnedIn: null, signatures: 'transition' });

  assert.deepEqual(await sidecar.handle(told(A)), { kind: 'none' });
  assert.equal(readFileSync(path.join(dir, 'fleet-id'), 'utf8'), `${A}\n`);
  assert.deepEqual((await sidecar.health()).fleet, { id: A, pinnedIn: 'state', signatures: 'transition' });
  // Told again, as on every connection: nothing changes.
  await sidecar.handle(told(A));
  assert.equal(readFileSync(path.join(dir, 'fleet-id'), 'utf8'), `${A}\n`);

  // ANOTHER FLEET, LATER: refused, said, and the connection kept.
  assert.deepEqual(await sidecar.handle(told(B)), { kind: 'none' });
  const { fleet } = await sidecar.health();
  assert.deepEqual({ ...fleet, refused: { ...fleet.refused, at: 0 } }, { id: A, pinnedIn: 'state', signatures: 'transition', refused: { id: B, at: 0, code: 'fleet_changed' } });
  assert.equal(readFileSync(path.join(dir, 'fleet-id'), 'utf8'), `${A}\n`, 'the pin was rewritten');
  assert.equal(stopped(), 0, 'the box hung up');
  // And not kept beside the settings a frame supplies, for anything else to read.
  assert.equal(sidecar.config.has('fleet'), false);
});

test('a box that pins the fleet it is told reports it at once, and not again when told the same', async (t) => {
  // The coordinator tells a box its fleet on its first report and places
  // work by its reports since. With the pin said only at the next one, up to
  // a health interval later, a child under a grant made without the fleet
  // could be placed here on a report that still said no fleet, and refused
  // on arrival.
  const { sidecar, sent } = await box(t, { dir: tempDir(t) });
  const reports = () => sent.filter((m) => m.kind === 'health').map((m) => m.health.fleet?.id ?? null);
  /** A report takes a hub round trip to build; this box sends none on a timer (healthIntervalMs 0). @param {number} ms */
  const settle = async (ms) => {
    for (const end = Date.now() + ms; Date.now() < end && !reports().length;) await new Promise((r) => setTimeout(r, 10));
  };
  await sidecar.handle(told(A));
  await settle(2000);
  assert.deepEqual(reports(), [A], 'the pin waited for the next report');
  // Told again, as on every connection, and nothing has changed to report.
  await sidecar.handle(told(A));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(reports(), [A]);
});

test('the pin survives a restart, and an operator’s line in the env file wins over it', async (t) => {
  const dir = tempDir(t);
  const first = await box(t, { dir });
  await first.sidecar.handle(told(A));
  // Restarted with no line of the operator's: the state directory's pin, and a frame naming b refused.
  const again = await box(t, { dir });
  await again.sidecar.handle(told(B));
  const kept = (await again.sidecar.health()).fleet;
  assert.deepEqual([kept?.id, kept?.pinnedIn, kept?.refused?.id, kept?.refused?.code], [A, 'state', B, 'fleet_changed']);

  // THE OPERATOR MOVES IT: FLEETWRIGHT_FLEET_ID set by hand to b, read as a restarted box reads it.
  const envFile = path.join(dir, 'fleetwright-sidecar.env');
  const text = `FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com\nFLEETWRIGHT_FLEET_ID=${B}\n`;
  writeFileSync(envFile, text, { mode: 0o600 });
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  loadEnvFile(envFile, env);
  const cfg = loadSidecarConfig(env);
  assert.deepEqual(validateSidecarConfig(cfg).errors, []);
  const moved = await box(t, { fleet: cfg.fleetId, dir });
  await moved.sidecar.handle(told(A));
  const now = (await moved.sidecar.health()).fleet;
  assert.deepEqual([now?.id, now?.pinnedIn, now?.refused?.id], [B, 'env', A]);
  assert.equal(readFileSync(envFile, 'utf8'), text, 'the sidecar wrote its env file');

  // A line that is not a fleet's id stops the box, rather than being read as no pin and taking the next fleet named.
  const typo = validateSidecarConfig(loadSidecarConfig({ FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example.com', FLEETWRIGHT_FLEET_ID: 'bbb' })).errors;
  assert.ok(typo.some((e) => e.startsWith('FLEETWRIGHT_FLEET_ID is bbb, which is not a fleet’s id')), typo.join('\n'));
});

test('where the state directory cannot be written the pin is held in memory, and health says so in a word, never with a path', async (t) => {
  const dir = tempDir(t);
  // A state directory that is a file: nothing can be made under it.
  const blocked = path.join(dir, 'not-a-directory');
  writeFileSync(blocked, '');
  const { sidecar } = await box(t, { dir: blocked });
  await sidecar.handle(told(A));
  const { fleet } = await sidecar.health();
  assert.deepEqual(fleet, { id: A, pinnedIn: 'memory', signatures: 'transition' });
  assert.doesNotMatch(JSON.stringify(fleet), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'health, which every member reads, named a path on the box');
});

// --- what a box pinned to a fleet takes that was signed without it -------------

test('transition: a pinned box takes a v1 signature and a v1 grant naming it, counted, and never a v1 grant for every box', async (t) => {
  // The grant for every box names no box and no fleet, so the coordinator of
  // any fleet Nina is in could carry it to a box called pi: it is the one
  // that let isolation hold only for what was signed with the fleet.
  const now = GRANT.grant.issuedAt + 60_000;
  const stop = { id: 'idem-host-fleet-0101', actor: NINA, issuedAt: now, verb: 'stop', params: { name: 'build' } };
  const grant = (/** @type {string[]} */ hosts, /** @type {string} */ id) => ({ ...GRANT.grant, id, hosts });
  /** @type {Array<[string, string|null, any, boolean]>} */
  const cases = [
    ['a v1 grant for every box, at a box pinned to a', A, grant(['*'], 'mcp-day-anyhost-0101'), false],
    ['a v1 grant naming pi, at a box pinned to a', A, grant(['pi'], 'mcp-day-named-00101'), true],
    ['a v1 grant for every box, at a box pinned to nothing', null, grant(['*'], 'mcp-day-anyhost-0102'), true],
  ];
  for (const [name, fleet, g, runs] of cases) {
    const { sidecar, stub, signed } = await box(t, { fleet, now });
    const { sig, kid } = await signed(delegationSigningInput(g));
    const r = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...stop, id: `${stop.id}-${g.id}`, delegation: { grant: g, sig, kid } });
    if (runs) {
      assert.equal(r.ok, true, `${name}: ${r.text}`);
      assert.equal(stub.commands.length, 1, name);
    } else {
      assert.deepEqual([r.ok, r.error?.code], [false, 'fleet_signature_required'], `${name}: ${r.text}`);
      assert.match(r.text, /^pi did not take this stop: what nina@example\.test delegated for it was made for every box and names no fleet, and this box, pinned to its fleet, does not take such a grant \(FLEETWRIGHT_FLEET_SIGNATURES=transition\)\. Allow it again in an up-to-date Fleetwright app/);
      assert.deepEqual(stub.commands, [], name);
      const { signatures } = await sidecar.health();
      assert.deepEqual([signatures.checked['fleet-required'], signatures.v1], [1, 0], name);
    }
  }
  // A v1 signature is still taken there, and counted: what an operator watches before turning on `required`.
  const { sidecar, signed } = await box(t, { fleet: A });
  assert.equal((await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await signed(IN_A.v1)) })).ok, true);
  const health = await sidecar.health();
  assert.equal(health.signatures.v1, 1);
  assert.equal(health.fleet.signatures, 'transition');
});

test('required: a pinned box takes only what names its fleet, and says which setting refused the rest', async (t) => {
  const now = GRANT.grant.issuedAt + 60_000;
  const stop = { id: 'idem-host-fleet-0201', actor: NINA, issuedAt: now, verb: 'stop', params: { name: 'build' } };
  const named = { ...GRANT.grant, id: 'mcp-day-named-00201', hosts: ['pi'] };
  const { sidecar, stub, signed } = await box(t, { fleet: A, now, fleetSignatures: 'required' });
  assert.equal((await sidecar.health()).fleet.signatures, 'required');

  const v1 = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await signed(IN_A.v1)) });
  assert.deepEqual([v1.ok, v1.error?.code], [false, 'fleet_signature_required']);
  assert.match(v1.text, /^pi did not take this start: it was signed without this box's fleet, and this box takes only what names its fleet \(FLEETWRIGHT_FLEET_SIGNATURES=required\)\. Send it again from an up-to-date Fleetwright app/);
  const grant = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...stop, delegation: { grant: named, ...(await signed(delegationSigningInput(named))) } });
  assert.deepEqual([grant.ok, grant.error?.code], [false, 'fleet_signature_required']);
  assert.match(grant.text, /FLEETWRIGHT_FLEET_SIGNATURES=required/);
  assert.deepEqual(stub.commands, []);

  // What names its fleet runs.
  const v2 = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await signed(IN_A.v2)) });
  assert.equal(v2.ok, true, v2.text);
  const { signatures } = await sidecar.health();
  assert.deepEqual([signatures.v1, signatures.v2, signatures.checked['fleet-required']], [0, 1, 2]);

  // A box pinned to no fleet takes v1 as it always did, whatever the setting.
  const unpinned = await box(t, { fleetSignatures: 'required' });
  assert.equal((await unpinned.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await unpinned.signed(IN_A.v1)) })).ok, true);

  // And a box that takes unsigned work runs a v1 one as it runs an unsigned
  // one, counted: refusing the signature would refuse nothing it lets in.
  const open = await box(t, { fleet: A, fleetSignatures: 'required', requireSigned: 'off' });
  const taken = await open.sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...IN_A.intent, ...(await open.signed(IN_A.v1)) });
  assert.equal(taken.ok, true, taken.text);
  assert.equal((await open.sidecar.health()).signatures.checked['fleet-required'], 1);
});

test('FLEETWRIGHT_FLEET_SIGNATURES is transition unless it says required, and anything else stops the box', () => {
  const base = { FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example.com' };
  assert.equal(loadSidecarConfig(base).fleetSignatures, 'transition');
  assert.equal(loadSidecarConfig({ ...base, FLEETWRIGHT_FLEET_SIGNATURES: 'Required' }).fleetSignatures, 'required');
  const typo = validateSidecarConfig(loadSidecarConfig({ ...base, FLEETWRIGHT_FLEET_SIGNATURES: 'strict' })).errors;
  assert.ok(typo.some((e) => e.startsWith('FLEETWRIGHT_FLEET_SIGNATURES is not transition or required')), typo.join('\n'));
});

// --- the installer ---------------------------------------------------------------

test('an upgrade keeps an operator’s pin: the installer leaves the line as it was written', (t) => {
  const SH = readFileSync(path.join(ROOT, 'install/install.sh'), 'utf8');
  const start = SH.indexOf('# --- 3b. sidecar configuration');
  const end = SH.indexOf('# --- 4. service units');
  assert.ok(start > 0 && end > start, 'the sidecar configuration section moved');
  const dir = tempDir(t);
  const sidecarEnv = path.join(dir, 'fleetwright-sidecar.env');
  const hubEnv = path.join(dir, 'fleetwright.env');
  const tokenFile = path.join(dir, 'sidecar-token');
  const before = `FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com\nFLEETWRIGHT_HUB_URL=http://127.0.0.1:8790\nFLEETWRIGHT_HUB_TOKEN=old\nFLEETWRIGHT_FLEET_ID=${A}\n`;
  writeFileSync(sidecarEnv, before, { mode: 0o600 });
  writeFileSync(hubEnv, 'FLEETWRIGHT_PORT=8790\n');
  // A rotated sidecar token, so the reconcile rewrites the file this runs on.
  writeFileSync(tokenFile, 'rotated\n');
  const r = spawnSync('bash', ['-c', `set -euo pipefail\nsay() { :; }; ok() { :; }; warn() { :; }\n${SH.slice(start, end)}`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, SIDECAR_ENV: sidecarEnv, ENV_FILE: hubEnv, SIDECAR_TOKEN_FILE: tokenFile, NODE_BIN: process.execPath, SELF_DIR: ROOT },
  });
  assert.equal(r.status, 0, r.stderr);
  const after = readFileSync(sidecarEnv, 'utf8');
  assert.match(after, /^FLEETWRIGHT_HUB_TOKEN=rotated$/m, 'the section did not run on the file');
  assert.match(after, new RegExp(`^FLEETWRIGHT_FLEET_ID=${A}$`, 'm'), 'the pin was lost');
});

test('the sidecar’s unit leaves all of /etc read-only to it, its own env file included', () => {
  // That file holds FLEETWRIGHT_REQUIRE_SIGNED and FLEETWRIGHT_ADMINS, which
  // exist so that nothing reaching the sidecar can choose them. It was opened
  // for writing so the sidecar could pin a fleet in it; the pin is in its
  // state directory now, and nothing under /etc is writable to it.
  const unit = readFileSync(path.join(ROOT, 'install/fleetwright-sidecar.service'), 'utf8');
  const directive = (/** @type {string} */ k) => unit.split('\n').filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1));
  assert.deepEqual(directive('ProtectSystem'), ['full']);
  assert.deepEqual(directive('ReadWritePaths').filter((p) => p.replace(/^-/, '').startsWith('/etc')), []);
  assert.deepEqual(directive('EnvironmentFile'), ['/etc/fleetwright-sidecar.env']);
});
