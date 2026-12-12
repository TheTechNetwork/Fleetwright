// Box-wide verbs against admins the machine pins itself.
//
//   node --test test/pinned-admins.test.js
//
// A coordinator can name anybody an admin, and anybody a member, and the
// minter lists keys for whoever it names a member: a throwaway account it
// signed up itself signs as `signed`. So the first pin is set on the box by
// whoever runs it and never over the wire, and over the wire only an admin
// the box already pins, with their own signature, changes the list. Nobody
// pinned is the behaviour from before, on purpose: every box already deployed
// keeps working with nothing to set up. The coordinator's half (who is shown
// the addresses) is test/pinned-admins-coordinator.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs, { chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { IntentKeys, KEY_LIST_MAX_AGE_MS, MINTER_ASK_AGAIN_MS } from '../src/fleet/host/intent-keys.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { adminCommand, rootRefusal, seedPins } from '../src/fleet/host/pinned-admins.js';
import { loadSidecarConfig, validateSidecarConfig } from '../src/fleet/host/config.js';
import { PIN_SENTENCES, PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { startStubHub } from './helpers/stub-hub.js';

const ADA = 'ada@example.com';
const BEA = 'bea@example.com';

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pinned-admins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {string} dir @param {object} record */
const pinFile = (dir, record) => writeFileSync(path.join(dir, 'pinned-admins.json'), `${JSON.stringify(record)}\n`);
/** @param {string} dir */
const pins = (dir) => JSON.parse(readFileSync(path.join(dir, 'pinned-admins.json'), 'utf8'));

/**
 * Put `fn` in place of one of node:fs's functions for the rest of a test,
 * where pinned-admins.js's own imports see it too (syncBuiltinESMExports).
 *
 * @param {import('node:test').TestContext} t
 * @param {'statSync'|'lstatSync'} name
 * @param {(real: Function, ...args: any[]) => unknown} fn
 */
function hookFs(t, name, fn) {
  const real = fs[name];
  // @ts-ignore  replaced for the test, and put back after it
  fs[name] = (/** @type {any[]} */ ...args) => fn(real, ...args);
  syncBuiltinESMExports();
  t.after(() => {
    // @ts-ignore
    fs[name] = real;
    syncBuiltinESMExports();
  });
}

/**
 * A box, its hub, and what its signature check says about the next intent.
 *
 * The constructor builds IntentKeys only when the process holds a vault key,
 * so a test that wants a verdict assigns the checker handle() calls. `listed`
 * stands in for the people the minter lists keys for now.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ dir?: string|null, facts?: Record<string, unknown>, verdict?: string|null, record?: object }} [opts]
 */
async function box(t, { dir, facts = {}, verdict = 'signed', record } = {}) {
  const stateDir = dir === undefined ? tempDir(t) : dir;
  if (record && stateDir) pinFile(stateDir, record);
  const stub = await startStubHub({ facts });
  t.after(() => stub.close());
  const say = { verdict, listed: /** @type {Set<string>} */ (new Set()) };
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send() {}, start: async () => true, stop: async () => true }),
    hostId: 'ops-box',
    healthIntervalMs: 0,
    watch: false,
    xoStateDir: stateDir,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  sidecar.intentKeys = /** @type {any} */ ({
    check: async () => ({ verdict: say.verdict }),
    isSigner: () => true,
    problem: null,
    get directory() { return say.listed; },
    get current() { return say.listed; },
    report: () => ({ keys: 1, keysAt: null, checked: {} }),
  });
  return { stub, sidecar, say, dir: /** @type {string} */ (stateDir) };
}

let seq = 0;
/** @param {string} verb @param {Record<string, unknown>} [params] @param {string|null} [actor] */
const intent = (verb, params = {}, actor = ADA) => ({
  v: PROTOCOL_VERSION, kind: 'intent', id: `idem-pin-${String(++seq).padStart(4, '0')}`, verb, params, actor, issuedAt: Date.now(),
});
/** @param {any} sidecar @param {string} email @param {'add'|'remove'} op @param {string} actor */
const pin = (sidecar, email, op, actor) => sidecar.handle(intent('pinadmin', { email, op }, actor));

test('with nobody pinned, the box acts as before: an unsigned reboot reaches the machine and nothing is written', async (t) => {
  const { sidecar, stub, say, dir } = await box(t, { verdict: null });
  assert.equal((await sidecar.handle(intent('reboot'))).ok, true);
  say.verdict = 'unsigned';
  assert.equal((await sidecar.handle(intent('update', { restart: 'yes' }, BEA))).ok, true);
  assert.deepEqual(stub.commands, ['/reboot', '/update --restart']);
  assert.equal(existsSync(path.join(dir, 'pinned-admins.json')), false);
  // AND SAYS SO, so a phone knows the verb exists here and that nobody is
  // pinned, which draws every button as it is drawn today.
  assert.deepEqual((await sidecar.health()).admins, { pinned: [] });
});

test('a throwaway account the coordinator listed cannot pin itself on a box nobody pinned', async (t) => {
  // The attack: a coordinator names an account it signed up a member, the
  // minter lists its key, it signs a pinadmin naming itself, and it becomes
  // the box's only admin, unremovable, keeping the pin after it is "removed".
  // The first pin is not taken from the wire at all.
  const { sidecar, stub, say, dir } = await box(t);
  const r = await pin(sidecar, 'mallory@example.com', 'add', 'mallory@example.com');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'pinned_admins');
  assert.match(r.text, /the first admin is pinned on the machine itself, by whoever runs it: fleetwright-sidecar pin-admin/);
  assert.equal(existsSync(path.join(dir, 'pinned-admins.json')), false, 'a refusal wrote a record');
  say.verdict = 'unsigned';
  assert.equal((await sidecar.handle(intent('reboot', {}, BEA))).ok, true, 'the box stopped taking the fleet’s word');
  assert.deepEqual(stub.commands, ['/reboot']);
});

test('the fleet admin cannot pin themselves on a member’s box and lock the member out', async (t) => {
  // The coordinator lets the admin reach every box (scheduler.js administers),
  // and the box is the member's. Over the wire nobody unpinned changes its
  // pins, so the member still updates it, as the fleet's word says they may.
  const { sidecar, stub, say } = await box(t);
  const r = await pin(sidecar, 'admin@example.com', 'add', 'admin@example.com');
  assert.equal(r.ok, false);
  say.verdict = 'unsigned';
  assert.equal((await sidecar.handle(intent('update', { restart: 'yes' }, BEA))).ok, true);
  assert.deepEqual(stub.commands, ['/update --restart']);
});

test('a delegation does not change who is pinned, even from a pinned admin', async (t) => {
  const { sidecar, say, dir } = await box(t, { record: { admins: [ADA] }, verdict: 'delegated' });
  const r = await pin(sidecar, BEA, 'add', ADA);
  assert.equal(r.ok, false);
  assert.match(r.text, /A delegation does not carry it/);
  for (const verdict of ['unsigned', 'bad-signature', 'unknown-key', null]) {
    say.verdict = verdict;
    assert.equal((await pin(sidecar, BEA, 'add', ADA)).ok, false, String(verdict));
  }
  assert.deepEqual(pins(dir), { admins: [ADA] });
});

test('a pinned admin adds and removes others with their own signature, and the last is removed only on the box', async (t) => {
  const { sidecar, say, dir } = await box(t, { record: { admins: [ADA] } });
  // Both sign, so the minter lists both: a removal keeps somebody who can.
  say.listed.add(ADA).add(BEA);
  const stranger = await pin(sidecar, 'cy@example.com', 'add', BEA);
  assert.equal(stranger.ok, false);
  assert.match(stranger.text, /bea@example.com is not a pinned admin on this machine/);

  const added = await pin(sidecar, 'Bea@Example.com', 'add', ADA);
  assert.equal(added.ok, true, added.text);
  assert.match(added.text, /^Pinned bea@example.com\./);
  assert.deepEqual(pins(dir), { admins: [ADA, BEA] });
  assert.match((await pin(sidecar, BEA, 'add', ADA)).text, /already pinned/);

  assert.equal((await pin(sidecar, ADA, 'remove', BEA)).ok, true);
  const last = await pin(sidecar, BEA, 'remove', BEA);
  assert.equal(last.ok, false);
  assert.match(last.text, /That is the last admin pinned on this machine/);
  assert.deepEqual(pins(dir), { admins: [BEA] });
});

test('once somebody is pinned, the box-wide verbs need one of them, signed or delegated', async (t) => {
  const { sidecar, stub, say } = await box(t, { record: { admins: [ADA] }, verdict: 'unsigned' });
  // `held` is an apply, and the one that may remove packages: a person this
  // box does not pin must not do through the held-back plan what Apply
  // system upgrade refuses them.
  for (const [verb, params] of /** @type {const} */ ([['reboot', {}], ['upgrade', { apply: 'yes' }], ['upgrade', { held: '3f9c2a7d10b4e865' }], ['update', {}]])) {
    const r = await sidecar.handle(intent(verb, params));
    assert.equal(r.ok, false, verb);
    assert.match(r.text, /not signed by one of them/, verb);
  }
  // Asking what is waiting installs nothing, and anybody the fleet lets ask may.
  assert.equal((await sidecar.handle(intent('upgrade', {}, BEA))).ok, true);

  say.verdict = 'signed';
  const other = await sidecar.handle(intent('reboot', {}, BEA));
  assert.match(other.text, /bea@example.com is not a pinned admin on this machine, and this reaches everybody’s work on it/);
  assert.equal((await sidecar.handle(intent('update', { restart: 'yes' }, ADA))).ok, true);
  say.verdict = 'delegated';
  assert.equal((await sidecar.handle(intent('reboot', {}, ADA))).ok, true);
  assert.equal((await sidecar.handle(intent('upgrade', { held: '3f9c2a7d10b4e865' }, ADA))).ok, true);
  assert.deepEqual(stub.commands, ['/upgrade', '/update --restart', '/reboot', '/upgrade --held 3f9c2a7d10b4e865']);
});

test('a signed person may restore their own binned session, and somebody else’s only if pinned', async (t) => {
  const { sidecar, stub } = await box(t, {
    record: { admins: [ADA] },
    facts: { bin: [{ name: 'mine', createdBy: `fleet:${BEA}` }, { name: 'theirs', createdBy: `fleet:${ADA}` }, { name: 'web', createdBy: 'web' }] },
  });
  assert.equal((await sidecar.handle(intent('restore', { name: 'mine' }, BEA))).ok, true);
  assert.match((await sidecar.handle(intent('restore', { name: 'theirs' }, BEA))).text, /that session is somebody else’s/);
  assert.match((await sidecar.handle(intent('restore', { name: 'web' }, BEA))).text, /cannot tell whose that session is/);
  assert.match((await sidecar.handle(intent('restore', { name: 'gone' }, BEA))).text, /cannot tell whose/);
  assert.equal((await sidecar.handle(intent('restore', { name: 'theirs' }, ADA))).ok, true);
  assert.deepEqual(stub.commands, ['/restore mine', '/restore theirs']);
});

test('a record that cannot be read refuses the box-wide verbs, is not written over from the wire, and says so', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'pinned-admins.json'), '{');
  const { sidecar, stub } = await box(t, { dir });
  assert.match((await sidecar.handle(intent('reboot'))).text, /cannot be read/);
  assert.equal((await pin(sidecar, ADA, 'add', ADA)).ok, false);
  assert.equal(readFileSync(path.join(dir, 'pinned-admins.json'), 'utf8'), '{');
  assert.deepEqual(stub.commands, []);
  const { admins } = await sidecar.health();
  assert.equal(admins.pinned, null, 'cannot tell was reported as somebody or nobody');
  assert.match(admins.problem, /cannot be read/);
});

test('somebody removed from the fleet loses their pin, unless they were the only admin', async (t) => {
  const { sidecar, stub, say, dir } = await box(t, { record: { admins: [ADA, BEA] } });
  say.listed.add(ADA);
  const r = await sidecar.handle(intent('forgetperson', {}, BEA));
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(stub.forgotten, [BEA]);
  assert.match(r.text, /bea@example.com is no longer pinned as an admin here/);
  assert.deepEqual(pins(dir), { admins: [ADA] });
  // Somebody never pinned changes nothing.
  assert.equal((await sidecar.handle(intent('forgetperson', {}, 'cy@example.com'))).ok, true);
  assert.deepEqual(pins(dir), { admins: [ADA] });
});

test('the only admin leaving fails closed, and the box’s health says what to do in words', async (t) => {
  const { sidecar, stub, say, dir } = await box(t, { record: { admins: [ADA] } });
  const r = await sidecar.handle(intent('forgetperson', {}, ADA));
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /was the last admin pinned here who could sign and stays pinned/);
  assert.deepEqual(pins(dir), { admins: [ADA], left: [ADA] });

  // Their key is no longer listed, so nobody signs as them: everybody else,
  // the fleet's admin included, is refused, and nothing falls back to the
  // coordinator's word.
  for (const actor of [BEA, 'admin@example.com']) assert.equal((await sidecar.handle(intent('reboot', {}, actor))).ok, false, actor);
  say.verdict = 'unsigned';
  assert.equal((await sidecar.handle(intent('reboot', {}, BEA))).ok, false);
  assert.deepEqual(stub.commands, []);
  const { admins } = await sidecar.health();
  assert.deepEqual(admins, { pinned: [ADA], stranded: 'left', left: PIN_SENTENCES.left });
  assert.match(PIN_SENTENCES.left, /^Every admin pinned on this machine has left the fleet, so nobody can update, upgrade or reboot it, change its release channel or session image, or restore somebody else’s work on it\. A new admin is pinned on the machine itself: fleetwright-sidecar pin-admin/);

  // Let back in, their key is listed again and the sentence would be false.
  say.listed.add(ADA);
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA] });
});

test('an admin who left stays out of the count, so the next one to leave is kept and the box says why it refuses', async (t) => {
  // The sequence that left a box with nobody able to sign and nothing said:
  // Ada, the only admin, leaves and is kept as left; the operator pins Bea
  // on the box; Bea leaves too. Counting Ada as an admin dropped Bea, wrote
  // no `left`, and health went quiet while the box refused everybody.
  const { sidecar, stub, say, dir } = await box(t, { record: { admins: [ADA] } });
  say.listed.add(ADA);
  await sidecar.handle(intent('forgetperson', {}, ADA));
  say.listed.delete(ADA);
  assert.deepEqual(pins(dir), { admins: [ADA], left: [ADA] });

  const repinned = await adminCommand(dir, 'pin-admin', [BEA]);
  assert.equal(repinned.code, 0, repinned.text);
  assert.deepEqual(pins(dir), { admins: [BEA] }, 'the admin who left is still pinned beside the new one');
  say.listed.add(BEA);
  assert.deepEqual((await sidecar.health()).admins, { pinned: [BEA] });

  await sidecar.handle(intent('forgetperson', {}, BEA));
  say.listed.delete(BEA);
  assert.deepEqual(pins(dir), { admins: [BEA], left: [BEA] });
  assert.deepEqual((await sidecar.health()).admins, { pinned: [BEA], stranded: 'left', left: PIN_SENTENCES.left });
  // Nobody fell back to the coordinator's word: an unsigned reboot, which is
  // the fleet naming an admin, is still refused.
  say.verdict = 'unsigned';
  assert.equal((await sidecar.handle(intent('reboot', {}, 'admin@example.com'))).ok, false);
  assert.deepEqual(stub.commands, []);
});

test('a pinned admin who cannot sign does not count as the one who stays', async (t) => {
  // A record that still holds an admin who left beside a current one: the
  // current one leaving is the last admin who can sign leaving.
  const { sidecar, say, dir } = await box(t, { record: { admins: [ADA, BEA], left: [ADA] } });
  say.listed.add(BEA);
  await sidecar.handle(intent('forgetperson', {}, BEA));
  assert.deepEqual(pins(dir), { admins: [ADA, BEA], left: [ADA, BEA] });
});

test('a mistyped pin is nobody who can sign, and the box says so rather than going quiet', async (t) => {
  const typo = 'bea@exmaple.com';
  const { sidecar, say, dir } = await box(t, { record: { admins: [ADA, typo] } });
  say.listed.add(ADA);
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA, typo] });

  // Ada leaving leaves only the typo, which no key is listed for: she is the
  // last admin who can sign, so she stays, and the box refuses everybody.
  await sidecar.handle(intent('forgetperson', {}, ADA));
  say.listed.delete(ADA);
  assert.deepEqual(pins(dir), { admins: [ADA, typo], left: [ADA] });
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA, typo], stranded: 'unlisted', left: PIN_SENTENCES.unlisted });

  // The typo alone from the start says the same.
  const only = await box(t, { record: { admins: [typo] } });
  only.say.listed.add(ADA);
  assert.equal((await only.sidecar.health()).admins.stranded, 'unlisted');
});

test('removing an admin from a phone keeps somebody who can sign, not just somebody on the list', async (t) => {
  // Ada and a mistyped address are pinned. Ada, signed, removes herself: the
  // typo would be all that is left, which nobody can sign as, and the box
  // would be stranded from the wire, which is done only on the box.
  const typo = 'bea@exmaple.com';
  const { sidecar, say, dir } = await box(t, { record: { admins: [ADA, typo] } });
  say.listed.add(ADA);
  const r = await pin(sidecar, ADA, 'remove', ADA);
  assert.equal(r.ok, false, r.text);
  assert.match(r.text, /That is the last admin pinned on this machine who can sign/);
  assert.deepEqual(pins(dir), { admins: [ADA, typo] });
});

test('a key list too old to check with strands the box, and its health says so', async (t) => {
  // IntentKeys.check takes no signature against a list past twice its age,
  // so the box refuses everybody; reported from the list it still held,
  // health said it was not stranded and the phones drew the buttons.
  const { sidecar } = await box(t, { record: { admins: [ADA] } });
  let now = Date.now();
  const keys = new IntentKeys({
    origin: 'https://coord.example.workers.dev', dir: null, now: () => now,
    hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }),
  });
  keys.directory = new Map([[ADA, []]]);
  keys.listAt = now;
  sidecar.intentKeys = keys;
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA] });
  now += 2 * KEY_LIST_MAX_AGE_MS + 1;
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA], stranded: 'unchecked', left: PIN_SENTENCES.unchecked });
});

test('a fleet address that answers without the minter’s key is said to be that, and a key put there by hand is used', async (t) => {
  // REACHED IS NOT GIVEN. On a fleet whose deploy gave the minter no route
  // (a fork on workers.dev, a token that cannot write routes) the key path
  // is a 404 or the coordinator's own page. That read as "could not be
  // reached", with a JSON error for a reason, and the box's vault sentence
  // told somebody to look at a network that was fine.
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-unrouted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keysFor = (/** @type {() => Promise<Response>} */ answer) => new IntentKeys({
    origin: 'https://coord.example.workers.dev', dir, fetchImpl: /** @type {any} */ (answer),
    hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }),
  });
  for (const [answer, gave] of /** @type {Array<[() => Promise<Response>, string]>} */ ([
    [async () => new Response('Not found', { status: 404 }), 'HTTP 404'],
    [async () => new Response('<!doctype html><title>Fleetwright</title>', { status: 200, headers: { 'content-type': 'text/html' } }), 'a page that is not the minter’s answer'],
  ])) {
    const keys = keysFor(answer);
    assert.equal(await keys.minterKey(), null);
    assert.equal(keys.unrouted, true);
    assert.equal(keys.problem, `https://coord.example.workers.dev/.well-known/fleetwright-minter answers with ${gave}, which is a fleet whose minter has no route at the fleet’s own address, so this box has nothing to check signatures with`);
  }
  // Not reached at all is the other thing, and still says so.
  const offline = keysFor(async () => { throw new Error('getaddrinfo ENOTFOUND coord.example.workers.dev'); });
  assert.equal(await offline.minterKey(), null);
  assert.equal(offline.unrouted, false);
  assert.match(String(offline.problem), /^the minter’s address could not be reached for its signing key: getaddrinfo ENOTFOUND/);

  // GIVEN BY HAND (docs/vault.md, "A fleet whose minter has no route"): the
  // public half in the box's own directory is the pin, with the address
  // still answering 404.
  const minters = await generateKeyPair();
  const { kty, crv, x, y } = minters.publicJwk;
  writeFileSync(path.join(dir, 'minter-signing.json'), `${JSON.stringify({ kty, crv, x, y })}\n`);
  const given = keysFor(async () => new Response('Not found', { status: 404 }));
  assert.deepEqual(await given.minterKey(), { kty: 'EC', crv: 'P-256', x, y });

  // AND NOT ASKED AGAIN ON EVERY CALL while the address keeps not answering:
  // once, then the kept key, until MINTER_ASK_AGAIN_MS has passed.
  let asked = 0;
  let now = 0;
  const quiet = new IntentKeys({
    origin: 'https://coord.example.workers.dev', dir, now: () => now,
    fetchImpl: /** @type {any} */ (async () => { asked += 1; return new Response('Not found', { status: 404 }); }),
    hostKey: { publicJwk: { x: 'x', y: 'y' }, sign: async () => '' }, ask: async () => ({ ok: false }),
  });
  for (let i = 0; i < 5; i += 1) assert.deepEqual(await quiet.minterKey(), { kty: 'EC', crv: 'P-256', x, y });
  assert.equal(asked, 1, 'the well-known was asked on every call');
  now += MINTER_ASK_AGAIN_MS;
  await quiet.minterKey();
  assert.equal(asked, 2);
});

test('with no list to check with, a box whose every admin left says it checks nobody, and says so when it refuses', async (t) => {
  // Reported as `left`, the phones read it as a box that still checks
  // signatures and drew Restore of the person's own work, which the box
  // then refused as "not signed by one of them", a signature it never checked.
  const { sidecar, say } = await box(t, { record: { admins: [ADA], left: [ADA] } });
  // A list it last held, but none it may check with now.
  sidecar.intentKeys = /** @type {any} */ ({ ...sidecar.intentKeys, directory: new Set(), current: null });
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA], stranded: 'unchecked', left: PIN_SENTENCES.unchecked });
  say.verdict = 'no-directory';
  const r = await sidecar.handle(intent('reboot', {}, BEA));
  assert.equal(r.ok, false);
  assert.match(String(r.text), /cannot check anybody’s signature right now/);
});

test('a box that can check no signature, and pins somebody, says it takes those verbs from nobody', async (t) => {
  const { sidecar } = await box(t, { record: { admins: [ADA] } });
  sidecar.intentKeys = null;
  assert.equal((await sidecar.handle(intent('reboot'))).ok, false);
  assert.deepEqual((await sidecar.health()).admins, { pinned: [ADA], stranded: 'unchecked', left: PIN_SENTENCES.unchecked });
});

test('the release channel and the session image are the pinned admins’, and asking which one is not', async (t) => {
  // `channel` decides what code `update` installs, and `sandbox` the image
  // every next session runs in: as box-wide as the update itself.
  const { sidecar, stub } = await box(t, { record: { admins: [ADA] } });
  for (const verb of ['channel', 'sandbox']) {
    const to = verb === 'channel' ? 'rolling' : 'browser';
    const r = await sidecar.handle(intent(verb, { to }, BEA));
    assert.equal(r.ok, false, verb);
    assert.match(r.text, /bea@example.com is not a pinned admin on this machine/, verb);
    assert.equal((await sidecar.handle(intent(verb, {}, BEA))).ok, true, `asking ${verb}`);
    assert.equal((await sidecar.handle(intent(verb, { to }, ADA))).ok, true, verb);
  }
  assert.deepEqual(stub.commands, ['/channel', '/channel rolling', '/sandbox', '/sandbox browser']);

  // A box that pins nobody takes them as before.
  const open = await box(t, { verdict: 'unsigned' });
  assert.equal((await open.sidecar.handle(intent('channel', { to: 'rolling' }, BEA))).ok, true);
});

// WHICH ENGINES AND PAID PROVIDERS A BOX TURNS OFF (v25) is as box-wide as
// its image: a person the box does not pin may not turn Codex or an
// OpenRouter key back on for everybody's next session, nor turn it off. "" is
// a write too. Reading is nobody's to refuse.
test('turning engines and API providers off or on is the pinned admins’, and asking is not', async (t) => {
  const { sidecar, stub } = await box(t, { record: { admins: [ADA] } });
  // And what sessions started by sessions run on here (v26), set or cleared.
  for (const params of [{ engines: '' }, { providers: 'openrouter' }, { engines: 'codex', providers: '' }, { spawnEngines: 'claude-code' }, { spawnEngines: '' }]) {
    const r = await sidecar.handle(intent('boxengines', params, BEA));
    assert.equal(r.ok, false, JSON.stringify(params));
    assert.match(r.text, /bea@example.com is not a pinned admin on this machine/);
  }
  assert.equal((await sidecar.handle(intent('boxengines', {}, BEA))).ok, true, 'asking');
  assert.equal((await sidecar.handle(intent('boxengines', { engines: '' }, ADA))).ok, true);
  assert.equal((await sidecar.handle(intent('boxengines', { spawnEngines: 'claude-code' }, ADA))).ok, true);
  assert.deepEqual(stub.commands, ['/boxengines', '/boxengines --engines=', '/boxengines --spawn-engines=claude-code']);
});

test('on a box that pins nobody, forgetting somebody needs no lock and no write', async (t) => {
  // As on main: the reply is the hub's. A lock this process cannot take, held
  // by a change that died or by a directory it cannot write, must not turn a
  // forgetperson for somebody never pinned into a failure the coordinator
  // retries forever.
  const { sidecar, stub, dir } = await box(t);
  writeFileSync(path.join(dir, 'pinned-admins.lock'), 'held');
  const started = Date.now();
  const r = await sidecar.handle(intent('forgetperson', {}, BEA));
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(stub.forgotten, [BEA]);
  assert.ok(Date.now() - started < 2000, 'it waited for the lock');
  assert.equal(existsSync(path.join(dir, 'pinned-admins.json')), false);
});

test('a lock left by a change that died is broken, and so is the break of a breaker that died', async (t) => {
  const dir = tempDir(t);
  const lockFile = path.join(dir, 'pinned-admins.lock');
  writeFileSync(lockFile, 'a process that died');
  writeFileSync(`${lockFile}.break`, '');
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(lockFile, old, old);
  utimesSync(`${lockFile}.break`, old, old);
  assert.equal((await adminCommand(dir, 'pin-admin', [ADA])).code, 0);
  assert.deepEqual(pins(dir), { admins: [ADA] });
  // Nothing of either, or of the temp file, is left behind.
  assert.deepEqual(readdirSync(dir), ['pinned-admins.json']);
});

test('a waiter that found a dead lock does not break the live one another waiter took in its place', async (t) => {
  // Two changes meet a dead lock. This one looks and finds it stale; before
  // it does anything else, the other breaks it and takes a fresh lock of its
  // own. Breaking "the stale lock" now would remove the other's live one,
  // and both changes would be inside at once.
  const dir = tempDir(t);
  const lockFile = path.join(dir, 'pinned-admins.lock');
  writeFileSync(lockFile, 'a process that died');
  const old = (Date.now() - 60_000) / 1000;
  utimesSync(lockFile, old, old);
  let raced = false;
  hookFs(t, 'statSync', (real, at, ...rest) => {
    const st = real(at, ...rest);
    if (!raced && at === lockFile) {
      raced = true;
      rmSync(lockFile);
      writeFileSync(lockFile, 'the other change, alive');
    }
    return st;
  });
  const change = adminCommand(dir, 'pin-admin', [ADA]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(raced, true, 'the waiter never looked at the lock');
  assert.equal(existsSync(path.join(dir, 'pinned-admins.json')), false, 'a change went in while another held the lock');
  assert.equal(readFileSync(lockFile, 'utf8'), 'the other change, alive', 'the live lock was broken');
  rmSync(lockFile); // the other change is done
  assert.equal((await change).code, 0);
  assert.deepEqual(pins(dir), { admins: [ADA] });
});

test('root does not write inside the sidecar’s own directory, and says which command does', async (t) => {
  // What root makes inside a directory another account owns, that account
  // can swap for a link between root's calls (docs/security.md, G10). So the
  // command line run as root refuses and names the form that runs as the
  // owner, rather than writing and handing the file over.
  const dir = tempDir(t);
  if (process.getuid?.() === 0) chownSync(dir, 65534, 65534);
  t.mock.method(process, 'getuid', () => 0);
  assert.notEqual(statSync(dir).uid, 0);
  const r = await adminCommand(dir, 'pin-admin', [ADA]);
  assert.notEqual(r.code, 0);
  assert.match(r.text, /sudo -u \S+ fleetwright-sidecar pin-admin ada@example\.com/);
  assert.equal(existsSync(path.join(dir, 'pinned-admins.json')), false);
  assert.equal(existsSync(path.join(dir, 'pinned-admins.lock')), false);
  // Reading is not writing.
  assert.equal((await adminCommand(dir, 'admins', [])).code, 0);
});

test('root does not write where another account can change the way in, above the directory or through a link', async (t) => {
  // Who owns each directory is pretended, so this runs the same as root and
  // as anybody else: everything outside the test's own directory is root's
  // and 0755, and inside it as listed. Links are real, and resolved for real.
  const base = tempDir(t);
  /** @type {Record<string, [number, number]>} uid and permission bits, by path under base */
  const owners = { user: [1001, 0o755], link: [1001, 0o777], 'user/root': [0, 0o755], sticky: [0, 0o1777], 'sticky/root': [0, 0o755], shared: [0, 0o775], 'shared/root': [0, 0o755], root: [0, 0o700] };
  for (const d of ['user/root', 'sticky/root', 'shared/root', 'root']) mkdirSync(path.join(base, d), { recursive: true });
  symlinkSync(path.join(base, 'root'), path.join(base, 'link'));
  hookFs(t, 'lstatSync', (real, at, ...rest) => {
    const st = real(at, ...rest);
    const rel = path.relative(base, String(at));
    const [uid, bits] = rel.startsWith('..') ? [0, 0o755] : (owners[rel] ?? [0, 0o700]);
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid, mode: (st.mode & 0o170000) | bits });
  });
  t.mock.method(process, 'getuid', () => 0);
  const at = (/** @type {string} */ rel) => rootRefusal(path.join(base, rel), 'admins');

  assert.match(at('link') ?? '', /belongs to \S+, .* sudo -u \S+ fleetwright-sidecar admins, or runuser -u \S+ -- fleetwright-sidecar admins/, 'a link the account owns, to root’s directory');
  assert.match(at('user/root') ?? '', /leads through .*user, which belongs to/, 'root’s directory inside the account’s');
  assert.match(at('user/not-yet') ?? '', /leads through .*user, which belongs to/, 'a directory root would make inside the account’s');
  assert.match(at('shared/root') ?? '', /can be written by accounts other than root/, 'a directory others may write, without the sticky bit');
  assert.match(at('sticky') ?? '', /can be written by accounts other than root/, 'a sticky directory as the record’s own');
  assert.equal(at('sticky/root'), null, 'root’s directory inside a sticky one, as under /tmp');
  assert.equal(at('root'), null);
  assert.equal(at('root/not-yet'), null);
});

test('on the box, whoever runs it lists, pins, unpins and resets, the first and the last included', async (t) => {
  const dir = tempDir(t);
  assert.match((await adminCommand(dir, 'admins', [])).text, /^Nobody is pinned on this machine/);
  const first = await adminCommand(dir, 'pin-admin', ['Ada@Example.com', BEA]);
  assert.equal(first.code, 0, first.text);
  assert.equal(first.text, 'Pinned admins on this machine: ada@example.com, bea@example.com.');
  assert.deepEqual(pins(dir), { admins: [ADA, BEA] });
  assert.equal((await adminCommand(dir, 'pin-admin', ['not an address'])).code, 2);
  assert.equal((await adminCommand(dir, 'unpin-admin', ['cy@example.com'])).code, 1);
  assert.equal((await adminCommand(dir, 'unpin-admin', [BEA])).code, 0);
  const last = await adminCommand(dir, 'unpin-admin', [ADA], { envAdmins: [ADA] });
  assert.equal(last.code, 0, 'the last admin is removed here');
  assert.match(last.text, /FLEETWRIGHT_ADMINS in this machine’s env file pins ada@example.com again when the sidecar next starts/);
  assert.deepEqual(pins(dir), { admins: [] });

  // THE WAY BACK from an admin who left, and from a record that will not read.
  pinFile(dir, { admins: [ADA], left: [ADA] });
  assert.match((await adminCommand(dir, 'admins', [])).text, /has left the fleet/);
  const back = await adminCommand(dir, 'pin-admin', [BEA]);
  assert.match(back.text, /No longer pinned, as they had left the fleet: ada@example\.com\./);
  assert.deepEqual(pins(dir), { admins: [BEA] });
  writeFileSync(path.join(dir, 'pinned-admins.json'), 'not json');
  assert.equal((await adminCommand(dir, 'admins', [])).code, 1);
  const reset = await adminCommand(dir, 'reset-admins', [], { envAdmins: [ADA] });
  assert.match(reset.text, /FLEETWRIGHT_ADMINS in this machine’s env file pins ada@example.com again when the sidecar next starts/);
  assert.deepEqual(pins(dir), { admins: [] });
});

test('FLEETWRIGHT_ADMINS pins the first admins when nobody is pinned, and never overrules the record after', async (t) => {
  const env = (/** @type {string} */ v) => loadSidecarConfig({ FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example', FLEETWRIGHT_ADMINS: v });
  assert.deepEqual(env(`${ADA}, ${BEA}`).admins, [ADA, BEA]);
  assert.match(validateSidecarConfig(env('ada')).errors.join('\n'), /FLEETWRIGHT_ADMINS names ada, which is not a fleet address/);

  const dir = tempDir(t);
  assert.deepEqual(await seedPins(dir, [ADA]), [ADA]);
  await adminCommand(dir, 'pin-admin', [BEA]);
  await adminCommand(dir, 'unpin-admin', [ADA]);
  assert.equal(await seedPins(dir, [ADA]), null, 'a restart undid an unpin');
  assert.deepEqual(pins(dir), { admins: [BEA] });
});

test('the commands are the sidecar’s own, run from its entrypoint with its env file', async (t) => {
  const dir = tempDir(t);
  const run = (/** @type {string[]} */ args) =>
    execFileSync(process.execPath, [new URL('../bin/fleetwright-sidecar', import.meta.url).pathname, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, FLEETWRIGHT_SIDECAR_ENV_FILE: path.join(dir, 'none.env'), FLEETWRIGHT_HOST_KEY: path.join(dir, 'host-key.json') },
    });
  run(['pin-admin', ADA]);
  assert.match(run(['admins']), /Pinned admins on this machine: ada@example.com\./);
  assert.deepEqual(pins(dir), { admins: [ADA] });
});

test('changes made at the same time from the box and from the wire all land', async (t) => {
  // Two processes each reading the record before the other wrote it lose one
  // change. Four command lines at once, and the running sidecar beside them.
  const { sidecar, dir } = await box(t, { record: { admins: [ADA] } });
  const exec = promisify(execFile);
  const bin = new URL('../bin/fleetwright-sidecar', import.meta.url).pathname;
  const env = { PATH: process.env.PATH, HOME: dir, FLEETWRIGHT_SIDECAR_ENV_FILE: path.join(dir, 'none.env'), FLEETWRIGHT_HOST_KEY: path.join(dir, 'host-key.json') };
  const local = ['c1', 'c2', 'c3', 'c4'].map((n) => exec(process.execPath, [bin, 'pin-admin', `${n}@example.com`], { env }));
  const wire = ['w1', 'w2', 'w3', 'w4'].map((n) => pin(sidecar, `${n}@example.com`, 'add', ADA));
  const replies = await Promise.all(wire);
  await Promise.all(local);
  for (const r of replies) assert.equal(r.ok, true, r.text);
  assert.deepEqual(
    [...pins(dir).admins].sort(),
    [ADA, ...['c1', 'c2', 'c3', 'c4', 'w1', 'w2', 'w3', 'w4'].map((n) => `${n}@example.com`)].sort(),
  );
});
