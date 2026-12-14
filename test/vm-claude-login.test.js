// A machine from somebody's pool, and the Claude login it runs on.
//
//   node --test test/vm-claude-login.test.js
//
// docs/security.md, G14: a session machine booted with its owner's Claude
// login on its cloud-init drive, and Xen Orchestra lets every box holding the
// fleet's token export that drive (`disk.exportContent`, measured on 5.211.0)
// until boot destroys it. So one box's token read another person's login.
// Now the drive carries only the ticket, and the machine asks for the login
// once it has enrolled, over its own socket; the box that made it hands it
// over sealed to the machine's key.
//
// Driven through the real pieces: the coordinator core, the box's sidecar
// with its pools (Xen Orchestra played by a stand-in that records what it was
// asked and keeps the VMs it made), the machine's enrolment from the file its
// drive held, and the machine's sidecar and hub over their real loopback API,
// as test/claude-login.test.js drives a runner's.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { XoPools } from '../src/fleet/host/xo-pools.js';
import { VM_IMAGE } from '../src/fleet/host/vm-image.js';
import { enrolVmOnce, keepEnrolling, vmLogin, forgetJoin } from '../src/fleet/host/vm-join.js';
import { readAssignedName } from '../src/fleet/host/identity.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { runnerTokenFile } from '../src/core/runner-login.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { startStubHub } from './helpers/stub-hub.js';
import { admit } from './helpers/enrolled-hosts.js';

const ELI = 'eli@example.com';
const CLAUDE = `sk-ant-oat01-${'e'.repeat(40)}`;
const IMAGE = '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c';
const TICKET = `fwt_${'1'.repeat(12)}_${'2'.repeat(48)}`;

/**
 * Xen Orchestra as the fleet's limited user sees it: the pool, the image and
 * the uplink in the fleet's set, and every VM it makes kept, running, in that
 * set, under the id vm.create answers with, as xo-server does.
 */
function pool() {
  /** @type {any[]} */
  const objects = [
    { type: 'pool', id: 'pool-1', name_label: 'rack' },
    { type: 'VM-template', id: IMAGE, name_label: 'Fleetwright Debian 13', $pool: 'pool-1', tags: [VM_IMAGE.tag] },
    { type: 'network', id: 'net-uplink', name_label: 'fleetwright-uplink', $pool: 'pool-1' },
  ];
  /** @type {Array<{ method: string, params: any }>} */
  const calls = [];
  const rpc = {
    async call(/** @type {string} */ method, /** @type {any} */ params = {}) {
      calls.push({ method, params });
      if (method === 'session.signIn') return { id: 'u1', permission: 'none' };
      if (method === 'xo.getAllObjects') {
        const f = params.filter || {};
        return Object.fromEntries(objects.filter((o) => Object.entries(f).every(([k, v]) => o[k] === v)).map((o) => [o.id, o]));
      }
      if (method === 'resourceSet.getAll') return [{ id: 'set-1', name: 'fleetwright', subjects: ['u1'], objects: objects.filter((o) => o.type !== 'VM').map((o) => o.id) }];
      if (method === 'vm.create') {
        const id = `vm-uuid-${calls.filter((c) => c.method === 'vm.create').length}`;
        objects.push({ type: 'VM', id, name_label: params.name_label, tags: params.tags, resourceSet: params.resourceSet, power_state: 'Running', $pool: 'pool-1' });
        return id;
      }
      return true;
    },
    close() {},
  };
  return { rpc, calls, objects };
}

/** @param {() => boolean} ok @param {string} what */
async function until(ok, what) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), what);
}

/**
 * Eli's box, holding her pool and, from her vault, her Claude login, admitted
 * to a coordinator; a machine asked for and made on it; and the join file its
 * drive carries, which another box holding the fleet's token can export.
 *
 * @param {import('node:test').TestContext} t
 */
async function madeForEli(t) {
  const core = new CoordinatorCore({});
  /** Every frame between the coordinator and the two hosts, both ways. @type {any[]} */
  const wire = [];
  const xo = pool();
  const pools = new XoPools({ connect: /** @type {any} */ (async () => xo.rpc), connectPlain: /** @type {any} */ (async () => xo.rpc) });
  pools.adopt([{ email: ELI, items: [
    { name: 'hypervisor:xo.lan', value: JSON.stringify({ v: 1, address: 'xo.lan', pin: 'a'.repeat(64), token: 'xo-limited-token', resourceSet: 'set-1' }) },
    { name: 'claude', value: CLAUDE },
  ] }]);
  await pools.refresh();
  const stub = await startStubHub();
  t.after(() => stub.close());
  const box = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null }),
    transport: /** @type {any} */ ({ origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {}, send: () => true }),
    hostId: 'eli-box', watch: false, healthIntervalMs: 0, renewIntervalMs: 0, vaultIntervalMs: 0, xoPools: pools,
  });
  await admit(core, 'eli-box', {
    enrolledBy: ELI,
    send: (/** @type {any} */ frame) => {
      wire.push(frame);
      void box.handle(frame).then((reply) => {
        wire.push(reply);
        if (reply?.kind === 'reply') void core.onHostMessage('eli-box', reply);
      });
    },
  });
  core.registry.recordHealth('eli-box', { hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], xo: pools.report() });
  const asked = await core.dispatch({ verb: 'provision', params: { platform: 'vm', template: IMAGE }, actor: ELI, requester: { email: ELI, admin: false } });
  assert.equal(asked.ok, true, asked.text);
  const drive = String(xo.calls.find((c) => c.method === 'vm.create')?.params.cloudConfig);
  const joinFile = JSON.parse(/** @type {string} */ (drive.split('\n').find((l) => l.trim().startsWith('{"v":1'))).trim());
  return { core, wire, box, asked, drive, joinFile };
}

/**
 * The join file where the machine's sidecar reads it, mode 600, in a
 * directory of its own.
 *
 * @param {import('node:test').TestContext} t @param {object} joinFile
 */
function onTheMachine(t, joinFile) {
  const dir = mkdtempSync(join(tmpdir(), 'fw-vm-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'vm-join.json');
  writeFileSync(file, JSON.stringify(joinFile), { mode: 0o600 });
  return { file, hostKeyFile: join(dir, 'host-key.json') };
}

/**
 * The machine's hub, over its real loopback API, and where it keeps what it
 * was handed.
 *
 * @param {import('node:test').TestContext} t @param {string} name
 */
async function machineHub(t, name) {
  const stateDir = mkdtempSync(join(tmpdir(), 'fw-vm-hub-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir, bind: '127.0.0.1', port: 0, token: '', hostname: name, workdir: join(stateDir, 'work'), maxSessions: 1, sandbox: false });
  const hubToken = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions: /** @type {any} */ ({ list: () => [], running: () => [] }), login: /** @type {any} */ ({}), token: hubToken });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const hub = new HubClient({ baseUrl: `http://127.0.0.1:${/** @type {any} */ (adapter.server).address().port}`, token: hubToken });
  /** What the hub was handed: whose machine, and the login or nothing. */
  const handed = () => ({
    record: existsSync(join(stateDir, 'runner-login.json')) ? JSON.parse(readFileSync(join(stateDir, 'runner-login.json'), 'utf8')) : null,
    token: existsSync(runnerTokenFile(cfg)) ? readFileSync(runnerTokenFile(cfg), 'utf8') : null,
  });
  return { hub, handed };
}

/**
 * The machine's sidecar, wired to forget its file as bin/fleetwright-sidecar
 * wires it. Its socket to the coordinator is open while `link.open` is: a
 * closed one sends nothing and says so, as WebSocketTransport does. With no
 * coordinator, what it sends is never answered. Returned once its first
 * hand-over is over, or as soon as it has started with `settle: false`.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ hub: HubClient, name: string, file: string, link: { open: boolean }, core?: CoordinatorCore, wire?: any[], mintTimeoutMs?: number, settle?: boolean }} m
 */
async function machineSidecar(t, { hub, name, file, link, core, wire = [], mintTimeoutMs, settle = true }) {
  const machine = new Sidecar({
    hub,
    transport: /** @type {any} */ ({
      origin: 'https://fleet.test', onMessage() {}, start: async () => true, stop: async () => {},
      send: (/** @type {any} */ frame) => {
        if (!link.open) return false;
        wire.push(frame);
        if (core) void core.onHostMessage(name, frame);
        return true;
      },
    }),
    hostId: name, watch: false, healthIntervalMs: 0, renewIntervalMs: 0, ...(mintTimeoutMs ? { mintTimeoutMs } : {}),
    vmLogin: vmLogin(file), onVmLoginHanded: () => forgetJoin(file),
  });
  core?.hostConnected(name, (/** @type {any} */ frame) => {
    wire.push(frame);
    void machine.handle(frame);
  });
  await machine.start();
  t.after(() => machine.stop());
  if (settle) await machine.claudeLoginReady;
  return machine;
}

test('a machine’s drive carries no Claude login, and the box that made it hands the login over once the machine has joined', async (t) => {
  const { core, wire, box, asked, drive, joinFile } = await madeForEli(t);

  // WHAT THE DRIVE HOLDS, which another box holding the fleet's token can export.
  assert.ok(!drive.includes(CLAUDE), 'the drive carries the Claude login');
  assert.equal(joinFile.claude, undefined);

  // THE MACHINE ENROLS with the ticket from its drive, as its first boot does.
  const { file, hostKeyFile } = onTheMachine(t, joinFile);
  const key = await generateKeyPair();
  const name = await enrolVmOnce({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk,
    fetchImpl: /** @type {any} */ (async (/** @type {URL} */ url, /** @type {any} */ init) => {
      assert.equal(new URL(url).pathname, '/api/enroll/vm');
      const r = await core.enrolVm(JSON.parse(init.body));
      return new Response(JSON.stringify(r.body), { status: r.status });
    }),
  });
  assert.equal(name, asked.vm);
  assert.deepEqual(vmLogin(file), { email: ELI, token: null }, 'it knows whose it is, and holds no login yet');

  // ITS SIDECAR AND HUB, over the hub's real loopback API.
  const { hub, handed } = await machineHub(t, String(name));
  await machineSidecar(t, { hub, name: String(name), file, link: { open: true }, core, wire });

  // HANDED OVER: the hub runs Eli's sessions on her login, and the file is gone.
  assert.equal(handed().record?.email, ELI);
  assert.equal(handed().token, CLAUDE);
  assert.equal(existsSync(file), false);
  // ASKED OF THE BOX THAT MADE IT, and never readable on the way.
  const ask = wire.find((f) => f?.kind === 'intent' && f.verb === 'vmlogin');
  assert.deepEqual([ask?.params.name, ask?.actor], [name, ELI]);
  assert.ok(!JSON.stringify(wire).includes(CLAUDE), 'the Claude login crossed the coordinator readable');
  await until(() => core.events.some((e) => e.event === 'vm.claude'), 'the hand-over was recorded');

  // ONCE: asked again, by the coordinator or by anything else holding the
  // name, the box hands nothing.
  const again = await box.handle({ v: PROTOCOL_VERSION, kind: 'intent', id: 'idem-vmlogin-2', verb: 'vmlogin', params: { name: String(name), key: ask.params.key }, actor: ELI, issuedAt: Date.now() });
  assert.equal(/** @type {any} */ (again).ok, false);
  assert.equal(/** @type {any} */ (again).sealed, undefined);
  // AND NOBODY CAN ASK FOR IT THROUGH THE FLEET'S FRONT DOOR.
  const forged = await core.dispatch({ verb: 'vmlogin', params: { name: String(name), key: ask.params.key }, actor: ELI, requester: { email: ELI, admin: true } });
  assert.equal(forged.error?.code, 'coordinator_only');
});

// THE TICKET A MACHINE NEVER GOT TO SPEND. An enrolment that never reached
// the coordinator (no network yet, a dropped fetch) leaves the ticket in the
// file, unspent, and it is the only thing a restart can enrol with. The hub
// still comes up and is told "no login", and that answer used to be the cue
// to forget the file, so the ticket went seconds after the hub did. The
// machine smoke's step 3 failed on exactly this whenever its hub came up
// before the sidecar first asked it (scripts/machine-smoke.mjs).
test('a machine whose enrolment never reached the coordinator keeps its ticket when its hub takes "no login"', async (t) => {
  const { file, hostKeyFile } = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60 });
  const key = await generateKeyPair();
  await assert.rejects(enrolVmOnce({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk,
    fetchImpl: /** @type {any} */ (async () => { throw new TypeError('fetch failed'); }),
  }), /fetch failed/);

  const { hub, handed } = await machineHub(t, 'vm-unjoined');
  await machineSidecar(t, { hub, name: 'vm-unjoined', file, link: { open: false } });

  assert.equal(handed().record?.email, ELI, 'the hub was not told whose machine this is');
  assert.equal(handed().token, null);
  assert.ok(existsSync(file), 'the file went, with a ticket nobody had spent');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).ticket, TICKET);
});

// AND A FILE KEPT FOR ITS TICKET KEEPS NO LOGIN. A box older than G14's fix
// put its owner's Claude login in the file, which the hub is handed as it
// is. When the ticket in the same file was never spent, the file is kept for
// it, and the login is taken out: in plain text beside a ticket it is a
// second secret for no reason, and the hub has it now, which the file says.
test('a join file kept for a ticket nobody spent loses the Claude login an older box put in it, and one whose ticket was spent goes', (t) => {
  const unspent = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, claude: CLAUDE, minutes: 60 });
  assert.equal(forgetJoin(unspent.file), false);
  assert.ok(!readFileSync(unspent.file, 'utf8').includes(CLAUDE), 'the login is still on the disk');
  assert.deepEqual(JSON.parse(readFileSync(unspent.file, 'utf8')), { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60, handed: true });
  assert.equal(statSync(unspent.file).mode & 0o777, 0o600, 'rewritten readable by others');
  assert.equal(existsSync(`${unspent.file}.new`), false);

  const spent = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: null, owner: ELI, claude: CLAUDE, minutes: 60 });
  assert.equal(forgetJoin(spent.file), true);
  assert.equal(existsSync(spent.file), false);
});

// AND THE LOGIN STAYS THE HUB'S ACROSS A RESTART. The file kept for its
// ticket has no login in it any more, so a restart that again got no answer
// to its ticket used to find none, ask a box too old to hand one over, and
// tell the hub "none", which deleted the one it held.
test('a machine restarted with its ticket still unspent keeps the login an older box’s file handed its hub', async (t) => {
  const { file, hostKeyFile } = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, claude: CLAUDE, minutes: 60 });
  const key = await generateKeyPair();
  const unanswered = { file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk, fetchImpl: /** @type {any} */ (async () => { throw new TypeError('fetch failed'); }) };
  const { hub, handed } = await machineHub(t, 'vm-111111111111');

  await assert.rejects(enrolVmOnce(unanswered), /fetch failed/);
  await machineSidecar(t, { hub, name: 'vm-111111111111', file, link: { open: false } });
  assert.equal(handed().token, CLAUDE);
  assert.ok(!readFileSync(file, 'utf8').includes(CLAUDE));

  // RESTARTED, and its ticket again gets no answer.
  await assert.rejects(enrolVmOnce(unanswered), /fetch failed/);
  /** @type {any[]} */
  const wire = [];
  await machineSidecar(t, { hub, name: 'vm-111111111111', file, link: { open: true }, wire, mintTimeoutMs: 40 });
  assert.equal(handed().token, CLAUDE, 'the restart lost the login the hub held');
  assert.equal(wire.filter((f) => f?.kind === 'claude-login').length, 0, 'it asked for a login the hub holds');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).ticket, TICKET, 'the ticket went with nothing having spent it');
});

// THE TICKET TRIED AGAIN, while nothing has answered it. Tried once as the
// sidecar started and never again, a machine whose request got no answer
// sat unenrolled until a restart that nothing gives a machine, and its
// socket never opened to ask for its login either.
test('a machine whose ticket got no answer tries it again, less often each time, until an answer: a name, or a refusal that spends it', async (t) => {
  const { file, hostKeyFile } = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60 });
  const key = await generateKeyPair();
  /** @type {number[]} */
  const waits = [];
  const sleep = async (/** @type {number} */ ms) => { waits.push(ms); };
  let tries = 0;
  const name = await keepEnrolling({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk, sleep,
    fetchImpl: /** @type {any} */ (async () => {
      tries += 1;
      if (tries < 3) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true, hostId: 'vm-111111111111' }), { status: 200 });
    }),
  });
  assert.equal(name, 'vm-111111111111');
  assert.deepEqual(waits, [5_000, 10_000, 20_000]);
  assert.equal(readAssignedName(hostKeyFile), 'vm-111111111111', 'enrolled, and not recorded under the name it was given');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).ticket, null);
  // NOTHING LEFT TO TRY: the ticket is spent, and it neither waits nor asks.
  assert.equal(await keepEnrolling({ file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk, sleep, fetchImpl: /** @type {any} */ (async () => assert.fail('asked again')) }), null);
  assert.equal(waits.length, 3);

  // A REFUSAL IS AN ANSWER, and spends the ticket: it stops there.
  const refused = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60 });
  let asked = 0;
  assert.equal(await keepEnrolling({
    file: refused.file, origin: 'https://fleet.test', hostKeyFile: refused.hostKeyFile, publicJwk: key.publicJwk, sleep: async () => {},
    fetchImpl: /** @type {any} */ (async () => { asked += 1; return new Response(JSON.stringify({ ok: false, text: 'spent' }), { status: 403 }); }),
  }), null);
  assert.equal(asked, 1);
  assert.equal(JSON.parse(readFileSync(refused.file, 'utf8')).ticket, null);
});

// AN ASK THAT CAME BACK EMPTY, here because the socket was not open yet.
// The file is kept for a later ask, and with its ticket spent it holds
// nothing secret: whose machine this is, where its fleet is, how long it
// lives.
test('a machine that enrolled but was given no login keeps its file, with its ticket spent and nothing secret in it', async (t) => {
  const { file, hostKeyFile } = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60 });
  const key = await generateKeyPair();
  const name = await enrolVmOnce({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk,
    fetchImpl: /** @type {any} */ (async () => new Response(JSON.stringify({ ok: true, hostId: 'vm-222222222222' }), { status: 200 })),
  });
  assert.equal(name, 'vm-222222222222');

  const { hub, handed } = await machineHub(t, String(name));
  await machineSidecar(t, { hub, name: String(name), file, link: { open: false } });

  assert.equal(handed().token, null);
  assert.ok(existsSync(file), 'the file went before any login was handed');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { v: 1, coordinator: 'https://fleet.test', ticket: null, owner: ELI, minutes: 60 });
});

// AND ASKED AGAIN when the socket opens (bin/fleetwright-sidecar wires the
// transport's onConnect to coordinatorConnected), rather than never for the
// life of the process: the file goes only once the login is the hub's.
test('a machine whose first ask for its login found no socket asks again when the socket opens, and only then forgets its file', async (t) => {
  const { core, wire, asked, joinFile } = await madeForEli(t);
  const { file, hostKeyFile } = onTheMachine(t, joinFile);
  const key = await generateKeyPair();
  const name = String(await enrolVmOnce({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk,
    fetchImpl: /** @type {any} */ (async (/** @type {URL} */ _url, /** @type {any} */ init) => {
      const r = await core.enrolVm(JSON.parse(init.body));
      return new Response(JSON.stringify(r.body), { status: r.status });
    }),
  }));
  assert.equal(name, asked.vm);

  const link = { open: false };
  const { hub, handed } = await machineHub(t, name);
  const machine = await machineSidecar(t, { hub, name, file, link, core, wire });
  assert.equal(handed().token, null);
  assert.ok(existsSync(file));

  link.open = true;
  machine.coordinatorConnected();
  await machine.claudeLoginReady;
  assert.equal(handed().token, CLAUDE);
  assert.equal(existsSync(file), false);
});

// THE SOCKET OPENING WHILE AN ASK IS STILL OUT. The ask may have gone before
// the socket did, or its answer been lost with one that dropped; it comes
// back empty with the socket already open, and nothing would open it again.
// So an opening during an ask is kept for when it ends, and asks once more
// however many there were: once per empty answer, never in a loop.
test('a socket that opens while an ask for the login is still out gets one more ask when it comes back empty, however often it opened', async (t) => {
  const { file, hostKeyFile } = onTheMachine(t, { v: 1, coordinator: 'https://fleet.test', ticket: TICKET, owner: ELI, minutes: 60 });
  const key = await generateKeyPair();
  await enrolVmOnce({
    file, origin: 'https://fleet.test', hostKeyFile, publicJwk: key.publicJwk,
    fetchImpl: /** @type {any} */ (async () => new Response(JSON.stringify({ ok: true, hostId: 'vm-333333333333' }), { status: 200 })),
  });
  /** @type {any[]} */
  const wire = [];
  const asks = () => wire.filter((f) => f?.kind === 'claude-login').length;
  const { hub, handed } = await machineHub(t, 'vm-333333333333');
  const machine = await machineSidecar(t, { hub, name: 'vm-333333333333', file, link: { open: true }, wire, mintTimeoutMs: 40, settle: false });

  // OPENED THREE TIMES while the first ask waits for an answer that is lost.
  machine.coordinatorConnected();
  machine.coordinatorConnected();
  machine.coordinatorConnected();
  await machine.claudeLoginReady;
  assert.equal(asks(), 2, 'not asked exactly once more for the openings during the first ask');
  assert.equal(handed().token, null);
  assert.ok(existsSync(file));

  // AND THAT EMPTY ANSWER WAITS FOR THE NEXT OPENING, which asks once.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(asks(), 2, 'asked again with nothing opening');
  machine.coordinatorConnected();
  await machine.claudeLoginReady;
  assert.equal(asks(), 3);
});
