// The host at protocol 27: the fleet a box is in, pinned, and checked in
// every signature (CONTRACT-T §15.12, isolation 12's host half).
//
//   node --test test/host-fleet.test.js
//
// A real sidecar in front of a stand-in hub, with real P-256 signatures over
// the bytes in test/fixtures/parity/intent-signing-fleet.json, the file both
// phones build against: what a phone signs there is what this box checks
// here. The pin is read back through the path a restarted box takes, the env
// file through loadEnvFile and loadSidecarConfig; and the installer's own
// section that keeps that file is run against one.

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
import { keyId } from '../src/fleet/protocol/intent-signature.js';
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
 * Box `pi`, taking only what a person signed, pinned to `fleet` (or nothing)
 * as a restarted box is from FLEETWRIGHT_FLEET_ID, with Nina's phone on its
 * key list. `envFile` and `dir` are where it pins a fleet it is told.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ fleet?: string|null, envFile?: string|null, dir?: string|null, now?: number }} [opts]
 */
async function box(t, { fleet = null, envFile = null, dir = null, now = Date.now() } = {}) {
  const stub = await startStubHub();
  t.after(() => stub.close());
  let stopped = 0;
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send() {}, start: async () => true, stop: async () => { stopped += 1; return true; } }),
    hostId: 'pi',
    healthIntervalMs: 0,
    watch: false,
    // The fixture's intents were signed at one moment, long gone; freshness is not what this is about.
    maxSkewMs: 0,
    requireSigned: 'all',
    xoStateDir: dir,
    fleet,
    fleetFile: envFile,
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
  return { sidecar, stub, signed, stopped: () => stopped };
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

test('a box with no pin takes the first fleet it is told, in its env file, and refuses another after, staying connected', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, 'fleetwright-sidecar.env');
  // No newline at the end, as a hand-edited file often has none: the pin must not glue onto the last line.
  const before = 'FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com\n#   FLEETWRIGHT_FLEET_ID=k3v9q2m7x4t8w1p6r5zc\nFLEETWRIGHT_HUB_TOKEN=abc';
  writeFileSync(envFile, before, { mode: 0o600 });
  const { sidecar, stopped } = await box(t, { envFile, dir });
  assert.deepEqual((await sidecar.health()).fleet, { id: null, pinnedIn: null });

  assert.deepEqual(await sidecar.handle(told(A)), { kind: 'none' });
  assert.equal(readFileSync(envFile, 'utf8'), `${before}\nFLEETWRIGHT_FLEET_ID=${A}\n`, 'everything that was there is kept, and the pin is a line of its own');
  assert.deepEqual((await sidecar.health()).fleet, { id: A, pinnedIn: envFile });
  // Told again, as on every connection: nothing changes.
  await sidecar.handle(told(A));
  assert.equal(readFileSync(envFile, 'utf8'), `${before}\nFLEETWRIGHT_FLEET_ID=${A}\n`);

  // ANOTHER FLEET, LATER: refused, said, and the connection kept.
  assert.deepEqual(await sidecar.handle(told(B)), { kind: 'none' });
  const { fleet } = await sidecar.health();
  assert.deepEqual({ ...fleet, refused: { ...fleet.refused, at: 0 } }, { id: A, pinnedIn: envFile, refused: { id: B, at: 0, code: 'fleet_changed' } });
  assert.equal(readFileSync(envFile, 'utf8'), `${before}\nFLEETWRIGHT_FLEET_ID=${A}\n`, 'the pin was rewritten');
  assert.equal(stopped(), 0, 'the box hung up');
  // And not kept beside the settings a frame supplies, for anything else to read.
  assert.equal(sidecar.config.has('fleet'), false);
});

test('the pin survives a restart: read back from the env file, a box pinned to a refuses a frame naming b', async (t) => {
  const dir = tempDir(t);
  const envFile = path.join(dir, 'fleetwright-sidecar.env');
  writeFileSync(envFile, `FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com\nFLEETWRIGHT_FLEET_ID=${A}\n`, { mode: 0o600 });
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  loadEnvFile(envFile, env);
  const cfg = loadSidecarConfig(env);
  assert.deepEqual(validateSidecarConfig(cfg).errors, []);
  const { sidecar } = await box(t, { fleet: cfg.fleetId, envFile, dir });

  await sidecar.handle(told(B));
  const { fleet } = await sidecar.health();
  assert.deepEqual([fleet?.id, fleet?.pinnedIn, fleet?.refused?.id, fleet?.refused?.code], [A, envFile, B, 'fleet_changed']);
  assert.equal(readFileSync(envFile, 'utf8'), `FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com\nFLEETWRIGHT_FLEET_ID=${A}\n`);

  // A line that is not a fleet's id stops the box, rather than being read as no pin and taking the next fleet named.
  const typo = validateSidecarConfig(loadSidecarConfig({ FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example.com', FLEETWRIGHT_FLEET_ID: 'bbb' })).errors;
  assert.ok(typo.some((e) => e.startsWith('FLEETWRIGHT_FLEET_ID is bbb, which is not a fleet’s id')), typo.join('\n'));
});

test('where the env file cannot be written the pin is kept beside the key, says so, and holds across a restart', async (t) => {
  const dir = tempDir(t);
  // A box whose file is not where it was looked for: none is made there.
  const envFile = path.join(dir, 'missing', 'fleetwright-sidecar.env');
  const first = await box(t, { envFile, dir });
  await first.sidecar.handle(told(A));
  const { fleet } = await first.sidecar.health();
  assert.deepEqual([fleet?.id, fleet?.pinnedIn], [A, path.join(dir, 'fleet-id')]);
  assert.match(String(fleet?.problem), /could not be written in the env file/);
  assert.equal(existsSync(envFile), false, 'an env file was made where there was none');

  const again = await box(t, { envFile, dir });
  await again.sidecar.handle(told(B));
  const after = (await again.sidecar.health()).fleet;
  assert.deepEqual([after?.id, after?.refused?.code], [A, 'fleet_changed']);
});

// --- the installer ---------------------------------------------------------------

test('an upgrade keeps the pin: the installer leaves the line as the sidecar wrote it', (t) => {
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

test('the sidecar’s unit lets it write its own env file, and nothing else in /etc', () => {
  const unit = readFileSync(path.join(ROOT, 'install/fleetwright-sidecar.service'), 'utf8');
  const directive = (/** @type {string} */ k) => unit.split('\n').filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1));
  // ProtectSystem=full leaves /etc read-only to it; the pin is written in place into the file systemd hands it.
  assert.deepEqual(directive('ProtectSystem'), ['full']);
  assert.deepEqual(directive('ReadWritePaths'), directive('EnvironmentFile').map((f) => `-${f}`));
  assert.deepEqual(directive('EnvironmentFile'), ['/etc/fleetwright-sidecar.env']);
});
