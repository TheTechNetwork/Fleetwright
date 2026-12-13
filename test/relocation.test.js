// A box following its fleet to a new address (protocol 28, docs/sidecar.md
// "Which address it uses", docs/tenancy.md M1 and M2).
//
//   node --test test/relocation.test.js
//
// A real sidecar in front of a stand-in hub, holding a minter key made here
// as the one it pinned, and a transport that records where it is told to
// dial. Moves are signed with that key, as the minter signs them
// (worker/src/minter.js `/relocate`). What a box must never do is go
// somewhere the move does not name, for a fleet it is not in, or to an
// address that answers with another minter's key; and once gone, it must
// come back if the new address does not confirm it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { loadSidecarConfig } from '../src/fleet/host/config.js';
import { RELOCATION_FILE, RELOCATE_CONFIRM_MS, RELOCATE_DIAL_AFTER_MS, relocateCommand, readRelocation } from '../src/fleet/host/relocation.js';
import { seedPins } from '../src/fleet/host/pinned-admins.js';
import { IntentKeys, MINTER_KEY_FILE } from '../src/fleet/host/intent-keys.js';
import { intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { moveInput } from '../src/fleet/protocol/relocate.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { startStubHub } from './helpers/stub-hub.js';

const FROM = 'https://fleet.thetech.network';
const TO = 'https://bbb.fltwrt.com';
/** A literal as a pattern that matches only itself. @param {string} s */
const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const A = 'k3v9q2m7x4t8w1p6r5zc';
const B = 'b7n2c9d4f1g6h3j8k5mq';
const DAY = 24 * 60 * 60_000;

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'relocation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Box `pi` in fleet `fleet`, keeping `minter`'s public half as the key it
 * pinned, at FROM. `served` is the signing key each address answers with.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ fleet?: string, dir?: string, served?: Record<string, any>, relocateTo?: any, at?: string, fetchImpl?: any }} [o]
 *   `fetchImpl` in place of the one that serves `served`
 */
async function box(t, { fleet = A, dir = tempDir(t), served, relocateTo, at = FROM, fetchImpl } = {}) {
  const minter = await generateKeyPair();
  const pub = { kty: 'EC', crv: 'P-256', x: String(minter.publicJwk.x), y: String(minter.publicJwk.y) };
  writeFileSync(path.join(dir, MINTER_KEY_FILE), `${JSON.stringify(pub)}\n`);
  const stub = await startStubHub();
  t.after(() => stub.close());
  /** Every address the box was told to dial, in order. @type {string[]} */
  const dialled = [];
  const transport = {
    origin: at,
    onMessage() {},
    send() {},
    start: async () => true,
    stop: async () => true,
    retarget(/** @type {string} */ origin) { dialled.push(origin); this.origin = origin; },
  };
  const keys = served ?? { [TO]: pub };
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ (transport),
    hostId: 'pi',
    healthIntervalMs: 0,
    watch: false,
    xoStateDir: dir,
    fleet,
    ...(relocateTo ? { relocateTo } : {}),
    fetchImpl: fetchImpl ?? /** @type {any} */ (async (/** @type {string} */ url) => {
      const origin = new URL(url).origin;
      if (!url.endsWith('/.well-known/fleetwright-minter') || !keys[origin]) return new Response('not here', { status: 404 });
      return new Response(JSON.stringify({ ok: true, v: 1, key: {}, signing: keys[origin] }), { headers: { 'content-type': 'application/json' } });
    }),
  });
  t.after(() => sidecar.stop());
  /** A move as the minter signs it. @param {Record<string, unknown>} [over] */
  const move = async (over = {}) => {
    const m = { v: 1, fleet: A, from: FROM, to: TO, notBefore: Date.now() - DAY, notAfter: Date.now() + 20 * DAY, ...over };
    return JSON.stringify({ move: m, signature: await sign(minter.privateJwk, moveInput(/** @type {any} */ (m))) });
  };
  let n = 0;
  /** @param {string} moveText @param {string} [actor] */
  const relocate = (moveText, actor = 'eli@example.com') =>
    sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: `relocate-${String(++n).padStart(4, '0')}`, verb: 'relocate', params: { move: moveText }, actor, issuedAt: Date.now() });
  /** @param {string} id */
  const frame = (id) => sidecar.handle({ v: PROTOCOL_VERSION, kind: 'config', values: { fleet: id } });
  return { sidecar, transport, dialled, dir, move, relocate, frame, pub };
}

/** Past the half second a box waits after its reply before it dials (RELOCATE_DIAL_AFTER_MS). */
const settle = () => new Promise((r) => setTimeout(r, RELOCATE_DIAL_AFTER_MS + 100));

test('a box takes a move its minter signed for its own fleet, says so, dials the new address, and is confirmed by the fleet named there', async (t) => {
  const { sidecar, dialled, dir, move, relocate, frame } = await box(t);
  const r = await relocate(await move());
  assert.deepEqual([r.ok, r.text], [true, `Moving to ${TO}. If this machine cannot connect there within ten minutes it comes back.`]);
  const kept = readRelocation(dir);
  assert.deepEqual({ ...kept, at: 0 }, { from: FROM, to: TO, at: 0, confirmedAt: null });
  await settle();
  assert.deepEqual(dialled, [TO]);
  assert.equal((await sidecar.health()).relocation.state, 'moving');
  await frame(A);
  assert.equal(typeof readRelocation(dir)?.confirmedAt, 'number', 'the confirmation was not kept');
  const { relocation } = await sidecar.health();
  assert.deepEqual([relocation.state, relocation.from, relocation.to], ['moved', FROM, TO]);
});

test('M1: a move made for fleet a is refused by a box in fleet b, and nothing is written or dialled', async (t) => {
  const { dialled, dir, move, relocate } = await box(t, { fleet: B });
  const r = await relocate(await move());
  assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'relocate_fleet', 'This move is for another fleet than the one this machine is in.']);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
  await settle();
  assert.deepEqual(dialled, []);
});

test('M2: a box moved to an address whose coordinator names another fleet goes back at once', async (t) => {
  // The minter signed a move to bbb's address, and that address answers for
  // another fleet: the first frame there names it, and the box goes home.
  const { sidecar, dialled, dir, move, relocate, frame } = await box(t);
  assert.equal((await relocate(await move())).ok, true);
  await settle();
  await frame(B);
  assert.deepEqual(dialled, [TO, FROM]);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false, 'the move was kept');
  const { relocation, fleet } = await sidecar.health();
  assert.deepEqual([relocation.state, relocation.why], ['reverted', 'wrong_fleet']);
  assert.equal(fleet.id, A, 'the box changed fleet');
});

test('a move not signed by the kept key, for another time, from another address or to one it does not take, is refused by name', async (t) => {
  const { move, relocate, dir } = await box(t);
  const other = await generateKeyPair();
  const forged = JSON.stringify({ move: JSON.parse(await move()).move, signature: await sign(other.privateJwk, moveInput(JSON.parse(await move()).move)) });
  assert.equal((await relocate(forged)).error?.code, 'relocate_unsigned');
  assert.equal((await relocate(await move({ notBefore: Date.now() + DAY, notAfter: Date.now() + 2 * DAY }))).error?.code, 'relocate_window');
  const from = await relocate(await move({ from: 'https://elsewhere.example' }));
  assert.deepEqual([from.error?.code, from.text], ['relocate_from', `This move is from https://elsewhere.example, and this machine is at ${FROM}.`]);
  assert.equal((await relocate(await move({ to: 'https://fleet.example.org' }))).error?.code, 'relocate_to');
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
});

test('a box listing no other address, or none at all, is held to it', async (t) => {
  const listed = await box(t, { relocateTo: { none: false, listed: ['https://fleet.example.org'] }, served: { 'https://fleet.example.org': undefined } });
  listed.transport.origin = FROM;
  // Listed, but answering with nothing: the minter key check refuses it, so only `to` is under test here.
  const r = await listed.relocate(await listed.move({ to: 'https://fleet.example.org' }));
  assert.equal(r.error?.code, 'relocate_minter');
  const none = await box(t, { relocateTo: { none: true, listed: [] } });
  assert.equal((await none.relocate(await none.move())).error?.code, 'relocate_to');
});

test('a new address answering with another minter key than the kept one is refused, and the box stays', async (t) => {
  const stranger = await generateKeyPair();
  const { relocate, move, dialled, dir } = await box(t, { served: { [TO]: { kty: 'EC', crv: 'P-256', x: String(stranger.publicJwk.x), y: String(stranger.publicJwk.y) } } });
  const r = await relocate(await move());
  assert.deepEqual([r.ok, r.error?.code, r.text], [false, 'relocate_minter', `${TO} answers with another minter key than the one this machine keeps, so it stays where it is.`]);
  await settle();
  assert.deepEqual(dialled, []);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
});

// The key at the new address is asked of that address and nowhere it
// redirects, and only for as long as the coordinator waits for the reply: a
// key that comes late, or never, writes nothing.
test('the new address is asked for its key without redirects and for a bounded time, and no answer writes nothing', async (t) => {
  /** @type {any[]} */
  const asked = [];
  const { relocate, move, dialled, dir } = await box(t, {
    fetchImpl: async (/** @type {string} */ url, /** @type {any} */ init) => {
      asked.push({ url, redirect: init?.redirect, signal: init?.signal });
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    },
  });
  const r = await relocate(await move());
  assert.equal(r.error?.code, 'relocate_minter');
  assert.deepEqual(asked.map((a) => [a.url, a.redirect, a.signal instanceof AbortSignal]), [[`${TO}/.well-known/fleetwright-minter`, 'error', true]]);
  await settle();
  assert.deepEqual(dialled, []);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
});

test('a move forgotten with --back while the box dials is not written back when the new address answers', async (t) => {
  const { sidecar, dir, move, relocate, frame } = await box(t);
  assert.equal((await relocate(await move())).ok, true);
  await settle();
  relocateCommand(dir, FROM, ['--back']);
  await frame(A);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false, 'the confirmation wrote back a move a person forgot');
  assert.notEqual((await sidecar.health()).relocation?.state, 'moved');
});

test('a box that pins its admins takes a move from them alone', async (t) => {
  const dir = tempDir(t);
  seedPins(dir, ['eli@example.com']);
  const { sidecar, relocate, move, pub } = await box(t, { dir });
  // Eli's phone on the box's key list, as the minter lists it.
  const phone = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(phone.publicJwk.x), y: String(phone.publicJwk.y) };
  const kid = await keyId(key);
  const keys = new IntentKeys({ origin: FROM, dir: null, hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }) });
  keys.directory = new Map([['eli@example.com', [{ kid, key, label: 'Eli’s phone' }]]]);
  keys.listAt = Date.now();
  keys.pinned = pub;
  sidecar.intentKeys = keys;

  const unsigned = await relocate(await move(), 'mallory@example.com');
  assert.equal(unsigned.ok, false);
  assert.equal(unsigned.text, 'This machine has pinned admins, and this request was not signed by one of them. Nothing was done.');
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);

  // Signed by Eli's phone, the move left out of the bytes as the fleet writes it.
  const intent = { id: 'relocate-signed-0001', actor: 'eli@example.com', issuedAt: Date.now(), verb: 'relocate', params: { move: await move() } };
  const sig = await sign(phone.privateJwk, intentSigningInput(intent, 'pi', A));
  const r = await sidecar.handle({ v: PROTOCOL_VERSION, kind: 'intent', ...intent, sig, kid });
  assert.equal(r.ok, true, r.text);
});

test('a move not confirmed within ten minutes goes back, a restart in between included', async (t) => {
  // Kept eleven minutes ago and never confirmed: the box started on the new
  // address (config.js) and has no time left there.
  const dir = tempDir(t);
  writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: FROM, to: TO, at: Date.now() - RELOCATE_CONFIRM_MS - 60_000, confirmedAt: null })}\n`);
  const { sidecar, dialled } = await box(t, { dir, at: TO });
  await sidecar.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(dialled, [FROM]);
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
  const { relocation } = await sidecar.health();
  assert.deepEqual([relocation.state, relocation.why], ['reverted', 'unreachable']);
  // A new address that refuses the box sends it back without the wait.
  const again = await box(t);
  assert.equal((await again.relocate(await again.move())).ok, true);
  await settle();
  again.sidecar.relocationRefused('this host is not enrolled');
  assert.deepEqual(again.dialled, [TO, FROM]);
  assert.equal((await again.sidecar.health()).relocation.why, 'refused');
});

test('the address the sidecar uses is the move while the env file names its from, and a hand edit wins', (t) => {
  const dir = tempDir(t);
  const env = (/** @type {string} */ url) => ({ FLEETWRIGHT_COORDINATOR_URL: url, FLEETWRIGHT_HOST_KEY: path.join(dir, 'host-key.json') });
  writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: FROM, to: TO, at: 1, confirmedAt: 2 })}\n`);
  assert.equal(loadSidecarConfig(env(FROM)).coordinatorUrl, TO);
  assert.equal(loadSidecarConfig(env(`${FROM}/`)).coordinatorUrl, TO);
  assert.equal(loadSidecarConfig(env('https://my-own.example')).coordinatorUrl, 'https://my-own.example');
  assert.equal(loadSidecarConfig(env(FROM)).coordinatorEnvUrl, FROM);
});

test('relocate says which address the box uses, and --back forgets the move', (t) => {
  const dir = tempDir(t);
  assert.deepEqual(relocateCommand(dir, FROM, []), { code: 0, text: `This machine uses ${FROM}. It has not been moved.` });
  writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: FROM, to: TO, at: Date.parse('2027-01-05T10:00:00Z'), confirmedAt: null })}\n`);
  assert.deepEqual(relocateCommand(dir, FROM, []), { code: 0, text: `This machine uses ${TO}, moved from ${FROM} on 2027-01-05.` });
  assert.deepEqual(relocateCommand(dir, FROM, ['--back']), { code: 0, text: `Back to ${FROM}. Restart the sidecar to reconnect: sudo systemctl restart fleetwright-sidecar` });
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
  // An env file edited since: the move was not in use, and it says where the
  // box is rather than "back".
  writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: FROM, to: TO, at: 1, confirmedAt: 2 })}\n`);
  assert.deepEqual(relocateCommand(dir, 'https://my-own.example', ['--back']), {
    code: 0,
    text: "This machine's env file names https://my-own.example, which the sidecar uses from its next start; one running now keeps the address it started with until then. The move it kept was not in use, and is forgotten.",
  });
  assert.equal(existsSync(path.join(dir, RELOCATION_FILE)), false);
});

// THE INSTALLER'S HALF, run as the installer runs it: the functions out of
// install/install.sh, under bash, against an env file and a state directory
// of the test's own. Root folds a confirmed move into the env file on an
// upgrade; one still on its ten minutes, or overruled by a hand edit, is left.
test('an upgrade folds a confirmed move into the env file and deletes it, and leaves one that is not', (t) => {
  const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');
  const fn = (/** @type {string} */ name) => {
    const body = new RegExp(`^${re(name)}\\(\\) \\{[\\s\\S]*?\\n\\}`, 'm').exec(SH)?.[0];
    assert.ok(body, `${name} is gone from install.sh`);
    return body;
  };
  const script = [
    'ok() { printf "ok %s\\n" "$*"; }',
    'warn() { printf "warn %s\\n" "$*"; }',
    ...['run_as', 'put_env', 'get_env', 'relocation_file', 'effective_url', 'fold_relocation'].map(fn),
    'printf "uses %s\\n" "$(effective_url)"',
    'fold_relocation',
    'printf "after %s\\n" "$(effective_url)"',
  ].join('\n');
  /** @param {string} envUrl @param {number|null} confirmedAt @param {string} [before]  lines ahead of it */
  const run = (envUrl, confirmedAt, before = '') => {
    const dir = tempDir(t);
    const envFile = path.join(dir, 'sidecar.env');
    writeFileSync(envFile, `${before}FLEETWRIGHT_COORDINATOR_URL=${envUrl}\nFLEETWRIGHT_HOST_KEY=${path.join(dir, 'host-key.json')}\n`);
    writeFileSync(path.join(dir, RELOCATION_FILE), `${JSON.stringify({ from: FROM, to: TO, at: 1, confirmedAt })}\n`);
    const out = execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, SIDECAR_ENV: envFile, SIDECAR_USER: os.userInfo().username, NODE_BIN: process.execPath },
    });
    return { out, env: readFileSync(envFile, 'utf8'), kept: existsSync(path.join(dir, RELOCATION_FILE)) };
  };
  const folded = run(FROM, 2);
  assert.match(folded.out, new RegExp(`uses ${re(TO)}\\n`));
  assert.match(folded.env, new RegExp(`^FLEETWRIGHT_COORDINATOR_URL=${re(TO)}$`, 'm'));
  assert.equal(folded.kept, false);
  assert.match(folded.out, new RegExp(`after ${re(TO)}\\n`));

  const moving = run(FROM, null);
  assert.match(moving.env, new RegExp(`^FLEETWRIGHT_COORDINATOR_URL=${re(FROM)}$`, 'm'), 'a move still on its ten minutes was folded');
  assert.equal(moving.kept, true);
  assert.match(moving.out, new RegExp(`uses ${re(TO)}\\n`));

  // TWO LINES FOR THE ADDRESS: the last is the one in force, the fold reads
  // it, and the write leaves one line, so a stale first line cannot be the
  // one rewritten while the last goes on naming the old address.
  const twice = run(FROM, 2, 'FLEETWRIGHT_COORDINATOR_URL=https://stale.example\n');
  assert.deepEqual(twice.env.split('\n').filter((l) => l.startsWith('FLEETWRIGHT_COORDINATOR_URL=')), [`FLEETWRIGHT_COORDINATOR_URL=${TO}`]);
  assert.match(twice.out, new RegExp(`after ${re(TO)}\n`));

  const edited = run('https://my-own.example', 2);
  assert.match(edited.env, /^FLEETWRIGHT_COORDINATOR_URL=https:\/\/my-own\.example$/m);
  assert.match(edited.out, /uses https:\/\/my-own\.example\n/);
});
