// Eight defects in the join and retention paths — the first five found by
// reading them end to end for docs/auth-and-join.md, the last three in boxes'
// journals — each written as the behaviour that was missing rather than as
// the line that was wrong, because every one of them was a field or a call
// that existed at every layer but one, and a test of any single function
// could not see it.
//
//   1. a pin minted `ephemeral` produced a PERMANENT host record, so the
//      retirement that fires on disconnect never fired for a pin-enrolled runner
//   2. that runner's owner was always null, because the pin's actor is a bare
//      email and the reader wanted `fleet:<email>`
//   3. admin rows were swept with everybody else's after thirty days, and the
//      two checks that read revoked admin rows then read nothing
//   4. a revoked host stayed in the registry as `offline` until a restart
//   5. an Actions runner enrolled under the coordinator's name and dialled
//      under the workflow's, because the enrol step set an env var in a process
//      that had already exited
//   6. a temporary machine whose socket went while the coordinator was being
//      deployed or evicted kept its key, because no close reached the
//      coordinator that came up after; and one that was retired was revoked
//      only in memory until the next host connected, so an eviction in between
//      brought it back. Both sat under Machines as "not reporting" for good
//   7. a machine from a hypervisor enrolled under the name the coordinator
//      gave it and dialled under its hostname, because the sidecar wrote the
//      name into a frozen config and the write threw where the enrol was
//      logged, so the journal said "could not enrol itself" about a machine
//      that had just done so
//   8. a pool's own machine was given no vault key, as no machine from a
//      hypervisor is, so it never asked for the one item Let it in granted
//      it, held no pool, and was never the holder its name says it is

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Coordinator } from './helpers/node-coordinator.js';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { ClientRegistry } from '../src/fleet/coordinator/clients.js';
import { emailOf } from '../src/fleet/coordinator/enrollment.js';
import { generateKeyPair } from '../src/fleet/crypto.js';
import { recordAssignedName, readAssignedName, assignedNameFile } from '../src/fleet/host/identity.js';
import { loadSidecarConfig } from '../src/fleet/host/config.js';
import { Authorizations, s256 } from '../src/mcp/oauth.js';
import { Fleet } from '../worker/src/fleet-do.js';
import worker from '../worker/src/worker.js';

/** The Node stand-in's admin token (test/helpers/node-coordinator.js). The Worker has none: its admin signs in. */
const ADMIN = 'a-token-at-least-16ch';
/** Sign-in configured, which is what lets any request past the Worker. */
const SIGNIN = { FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com', FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright' };
const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** The Worker, wired to a real Durable Object over an in-memory storage stub. */
function workerFleet() {
  const storage = new Map();
  const state = {
    storage: {
      get: async (/** @type {string} */ k) => storage.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => storage.set(k, JSON.parse(JSON.stringify(v))),
    },
    blockConcurrencyWhile: (/** @type {() => any} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
  };
  const fleet = new Fleet(/** @type {any} */ (state), SIGNIN);
  const env = { FLEET: { idFromName: () => 'id', get: () => fleet }, ...SIGNIN };
  return {
    core: fleet.core,
    storage,
    /** An admin's phone, as signing in issues it. */
    admin: async () => /** @type {string} */ (/** @type {any} */ (await fleet.core.clients.issue('admin phone (admin@example.com)', { admin: true, email: 'admin@example.com' })).token),
    call: (/** @type {string} */ p, /** @type {string} */ method, /** @type {any} */ body, /** @type {Record<string,string>} */ headers = {}) =>
      worker.fetch(
        new Request(`https://fleet.example${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
        /** @type {any} */ (env),
      ),
  };
}

/** @param {import('node:test').TestContext} t */
async function nodeFleet(t) {
  const c = new Coordinator({ apiToken: ADMIN, logger: silent });
  const port = await c.listen(0, '127.0.0.1');
  t.after(() => c.close());
  return {
    core: c.core,
    admin: async () => ADMIN,
    call: (/** @type {string} */ p, /** @type {string} */ method, /** @type {any} */ body, /** @type {Record<string,string>} */ headers = {}) =>
      fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }),
  };
}

const bearer = (/** @type {string} */ token) => ({ authorization: `Bearer ${token}` });

/**
 * Sign somebody in without a provider: a device credential issued straight
 * from the core, the way /api/session would after verifying an ID token.
 * @param {CoordinatorCore} core @param {string} email
 */
async function member(core, email) {
  const issued = await core.issueClient({ email, name: 'Someone' }, 'a phone');
  assert.ok('token' in issued && issued.token, 'the test needs a credential');
  return issued.token;
}

for (const [name, build] of /** @type {const} */ ([
  ['the Node coordinator', nodeFleet],
  ['the Worker', async () => workerFleet()],
])) {
  test(`1+2. on ${name}, a pin minted ephemeral enrols an ephemeral host that belongs to whoever minted it`, async (t) => {
    const fleet = await build(t);
    const token = await member(fleet.core, 'minter@example.com');

    const minted = await (await fleet.call('/api/enroll', 'POST', { kind: 'host', ephemeral: true }, bearer(token))).json();
    assert.ok(minted.code, 'a pin was minted');

    const { publicJwk } = await generateKeyPair();
    const enrolled = await fleet.call('/api/enroll/host', 'POST', { code: minted.code, hostId: 'gha-throwaway-1', publicJwk });
    assert.equal(enrolled.status, 200, await enrolled.text());

    const record = fleet.core.hostIds.get('gha-throwaway-1');
    assert.ok(record, 'the host is enrolled');
    // THE RECORD IS WHAT hostConnected READS. Before this, mint kept the flag
    // and the redemption dropped it, so the record said permanent and the
    // runner was never retired.
    assert.equal(record.ephemeral, true, 'the record carries ephemeral');
    assert.equal(record.owner, 'minter@example.com', 'and names who minted the pin');
  });

  test(`1. on ${name}, a plain pin still enrols a permanent, unowned host`, async (t) => {
    const fleet = await build(t);
    const token = await member(fleet.core, 'minter@example.com');
    const minted = await (await fleet.call('/api/enroll', 'POST', { kind: 'host' }, bearer(token))).json();
    const { publicJwk } = await generateKeyPair();
    const enrolled = await fleet.call('/api/enroll/host', 'POST', { code: minted.code, hostId: 'real-box', publicJwk });
    assert.equal(enrolled.status, 200);
    const record = fleet.core.hostIds.get('real-box');
    assert.equal(record?.ephemeral, false);
    assert.equal(record?.owner ?? null, null, 'a permanent box is the fleet\'s, not one person\'s');
  });

  test(`4. on ${name}, a revoked host leaves the live picture in the same act`, async (t) => {
    const fleet = await build(t);
    const { publicJwk } = await generateKeyPair();
    await fleet.core.hostIds.enrol({ hostId: 'doomed', publicJwk });
    // Connected, as if its socket were open — the registry is what /api/hosts
    // and snapshot() read.
    fleet.core.registry.connect('doomed', () => {});
    assert.ok(fleet.core.snapshot().hosts.some((h) => h.hostId === 'doomed'), 'listed while connected');

    const res = await fleet.call('/api/hosts/doomed', 'DELETE', undefined, bearer(await fleet.admin()));
    assert.equal(res.status, 200, await res.text());

    // Not "offline". Gone. A removed host that still shows in the list reads
    // exactly like the removal not working, which is how it was reported.
    assert.equal(fleet.core.snapshot().hosts.some((h) => h.hostId === 'doomed'), false, 'not in the snapshot');
    assert.equal(fleet.core.registry.get('doomed'), null, 'not in the registry');
    assert.ok(fleet.core.hostIds.get('doomed')?.revokedAt, 'and its key is refused from here on');
    assert.ok(fleet.core.events.some((e) => e.event === 'host.revoked' && e.hostId === 'doomed'), 'recorded once, by the core');
  });
}

test('4. a socket closing after the revocation does not resurrect the entry as offline', async () => {
  const core = new CoordinatorCore({ logger: silent });
  const { publicJwk } = await generateKeyPair();
  await core.hostIds.enrol({ hostId: 'doomed', publicJwk });
  core.registry.connect('doomed', () => {});
  assert.equal(core.revokeHost('doomed'), true);
  // Both coordinators close the socket AFTER revoking, and the close handler
  // reports a disconnect. That must be a no-op for a host that is gone.
  core.hostDisconnected('doomed', 'socket closed: 1008 revoked');
  assert.equal(core.registry.get('doomed'), null);
  assert.equal(core.revokeHost('doomed'), false, 'revoking twice is agreement, and records nothing new');
});

test('2. emailOf reads a person however the fleet spells them', () => {
  assert.equal(emailOf('someone@example.com'), 'someone@example.com');
  assert.equal(emailOf('fleet:Someone@Example.com'), 'someone@example.com');
  assert.equal(emailOf('the admin token'), null, 'a label is not a person');
  assert.equal(emailOf(null), null);
  assert.equal(emailOf(''), null);
});

test('3. admin rows survive the thirty-day sweep, so the fleet is founded once', async () => {
  let now = 1_000_000;
  const clients = new ClientRegistry({ now: () => now });

  const founder = await clients.issue('owner phone', { admin: true });
  const other = await clients.issue('member phone');
  assert.ok(founder.ok && other.ok);
  founder.client.email = 'owner@example.com';
  clients.revoke(founder.client.id);
  clients.revoke(other.client.id);

  // Thirty-one days later, something makes the store sweep.
  now += 31 * 24 * 3_600_000;
  await clients.issue('a new phone');

  assert.equal(clients.clients.has(other.client.id), false, 'an ordinary revoked row is swept');
  assert.equal(clients.clients.has(founder.client.id), true, 'the founding row is not');
  // These two are what the founding rule consults (core.issueClient).
  // With the row swept, the next stranger to sign in founded the fleet again
  // and the owner returning after a month came back as a member.
  assert.equal(clients.everHadAdmin(), true);
  assert.equal(clients.emailHasAdmin('owner@example.com'), true);
});

test('5. the name a coordinator assigned this key is what the sidecar dials under', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-assigned-'));
  const hostKeyFile = path.join(dir, 'host-key.json');
  const env = { FLEETWRIGHT_HOST_KEY: hostKeyFile, FLEETWRIGHT_HOST_ID: 'gha-mac-123-1', FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example' };

  // A permanent host: nobody assigned a name, so what it asked for stands.
  assert.equal(readAssignedName(hostKeyFile), null);
  assert.equal(loadSidecarConfig(env).hostId, 'gha-mac-123-1');

  // enrol-actions: the coordinator derived the name from the job token, in a
  // process that exits before the sidecar starts. The record beside the key is
  // how the second process learns it.
  const file = recordAssignedName(hostKeyFile, { hostId: 'gha-owner-repo-123-1', origin: 'https://fleet.example' });
  assert.equal(file, assignedNameFile(hostKeyFile));
  assert.equal(readAssignedName(hostKeyFile), 'gha-owner-repo-123-1');
  assert.equal(loadSidecarConfig(env).hostId, 'gha-owner-repo-123-1', 'the assigned name wins over the workflow\'s guess');
});

test('5. a broken record is nobody, not a host called undefined', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-assigned-'));
  const hostKeyFile = path.join(dir, 'host-key.json');
  writeFileSync(assignedNameFile(hostKeyFile), '{"hostId": 42}');
  assert.equal(readAssignedName(hostKeyFile), null);
  writeFileSync(assignedNameFile(hostKeyFile), 'not json');
  assert.equal(readAssignedName(hostKeyFile), null);
});

test('the PKCE verifier is still checked, just not byte-by-byte-and-stop', async () => {
  const auth = new Authorizations();
  const reg = auth.register({ redirect_uris: ['https://client.example/cb'], client_name: 'test' });
  assert.ok(reg.ok);
  const verifier = 'v'.repeat(43);
  const challenge = await s256(verifier);
  const issue = () => auth.issueCode({ email: 'a@example.com', name: null, clientId: reg.clientId, redirectUri: 'https://client.example/cb', challenge });
  const good = issue();
  assert.ok(good.ok);
  const spent = await auth.redeem({ code: good.code, clientId: reg.clientId, redirectUri: 'https://client.example/cb', verifier });
  assert.equal(spent.ok, true);
  const bad = issue();
  assert.ok(bad.ok);
  const refused = await auth.redeem({ code: bad.code, clientId: reg.clientId, redirectUri: 'https://client.example/cb', verifier: 'w'.repeat(43) });
  assert.equal(refused.ok, false);
});

test('7. a machine that enrolled itself dials under that name on the boot that enrolled it', () => {
  // Found in a holder's journal: "could not enrol itself: Cannot assign to
  // read only property 'hostId'". The enrol had succeeded and the name was
  // recorded beside the key, so a RESTART dialled right; the first boot dialled
  // under the hostname, which cloud-init happened to have set to the same
  // word on that holder, and would not have on a temporary runner. The
  // contract has two halves: the config is frozen, and the sidecar never
  // writes to it — the name a boot learns is carried beside the config.
  const dir = mkdtempSync(path.join(tmpdir(), 'fleet-frozen-'));
  const cfg = loadSidecarConfig({ FLEETWRIGHT_HOST_KEY: path.join(dir, 'host-key.json'), FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example' });
  assert.ok(Object.isFrozen(cfg), 'the sidecar config is frozen');
  const bin = readFileSync(new URL('../bin/fleetwright-sidecar', import.meta.url), 'utf8');
  const writes = bin.match(/\bcfg\.\w+\s*=(?!=)/g) ?? [];
  assert.deepEqual(writes, [], 'the sidecar writes nothing into its frozen config');
});

test('8. a pool’s own machine asks the vault, which is the only way its pool’s token reaches it', () => {
  // holder-b2eca0's journal, fourteen hours after it was let in: no vault
  // line at all, where every other box says `vault: holding` every ten
  // minutes. bin/fleetwright-sidecar hands a machine from a hypervisor no
  // vault key, because nobody approves a machine's key; Let it in does
  // exactly that for the pool's own machine, with `only` the pool's item,
  // and nothing else delivers it (docs/hypervisors.md, "It holds nothing
  // until you approve it"). Without it the box holds no pool, its health
  // marks no `holder`, the coordinator never asks it first and never says
  // `holds`, and the phone has nothing to draw Make it again from.
  const bin = readFileSync(new URL('../bin/fleetwright-sidecar', import.meta.url), 'utf8');
  const m = bin.match(/vaultKey:\s*key\s*&&\s*\(([^)]*)\)/);
  assert.ok(m, 'the sidecar decides its vault key from more than "joined from a hypervisor"');
  const terms = m[1].split('||').map((t) => t.trim());
  assert.ok(terms.includes('!cfg.vmJoin'), 'a machine from a hypervisor still has none');
  assert.ok(terms.includes('cfg.holderFor'), 'the pool’s own machine has one');
});

test('a plain `enrol <pin>` records the name beside the key, like the Actions path', () => {
  // The recorder existed for ephemeral runners, whose name the coordinator
  // derives. A permanent box had the same exposure from the other direction:
  // its default name is the hostname, cloud images rewrite that on first boot,
  // and a box enrolled as `vm` that woke up as `web-1` dialled as web-1 and
  // was refused with its own key on disk. Found by running the installer on a
  // box, not by a test — so this is the test.
  const bin = readFileSync(new URL('../bin/fleetwright-sidecar', import.meta.url), 'utf8');
  const start = bin.indexOf('async function doEnrol(');
  const end = bin.indexOf('async function', start + 1);
  assert.ok(start > 0 && end > start, 'doEnrol moved');
  const body = bin.slice(start, end);
  // The name it enrolled under: its own for a pin, and for a join token the
  // one the fleet answers with, which the token was made for (#357).
  assert.match(body, /const enrolledAs = token && typeof res\?\.hostId === 'string' \? res\.hostId : cfg\.hostId;/);
  assert.match(body, /recordAssignedName\(cfg\.hostKeyFile, \{ hostId: enrolledAs, origin: cfg\.coordinatorUrl \}\)/);
  // After the enrol succeeded and before afterEnrol, so a refused pin records nothing.
  assert.ok(body.indexOf('await enrol(') < body.indexOf('recordAssignedName('), 'recorded before the coordinator answered');
  assert.ok(body.indexOf('recordAssignedName(') < body.indexOf('await afterEnrol('), 'recorded after the sidecar was already told to start');
});

test('6. a temporary machine missing ten minutes is retired, counted from when it went missing, not from when it connected', async () => {
  let now = Date.UTC(2026, 9, 11, 6, 0);
  const core = new CoordinatorCore({ logger: silent, now: () => now });
  core.hostIds.now = () => now;
  for (const [hostId, ephemeral] of /** @type {const} */ ([['vm-gone', true], ['vm-back', true], ['real-box', false]])) {
    const { publicJwk } = await generateKeyPair();
    await core.hostIds.enrol({ hostId, publicJwk, ephemeral });
  }
  // Connected hours ago, and then the coordinator was deployed: nothing is in
  // the registry, and every last-seen time is old.
  now += 3 * 3_600_000;
  assert.deepEqual(core.retireStranded(), [], 'nobody has yet had the chance to dial back in');
  now += 5 * 60_000;
  core.hostConnected('vm-back', () => {});
  now += 6 * 60_000;
  assert.deepEqual(core.retireStranded(), ['vm-gone']);
  assert.ok(core.hostIds.get('vm-gone')?.revokedAt, 'its key is refused from here on');
  assert.equal(core.hostIds.list().some((h) => h.hostId === 'vm-gone'), false, 'and it is no longer a row under Machines');
  assert.equal(core.hostIds.get('vm-back')?.revokedAt, null, 'the one that came back is kept');
  assert.equal(core.hostIds.get('real-box')?.revokedAt, null, 'a permanent box may be away as long as it likes');
  assert.ok(core.events.some((e) => e.event === 'host.retired' && e.hostId === 'vm-gone'));
});

test('6. a temporary machine whose socket dropped keeps its key, and is let back in', async () => {
  // Revoked on the drop, a runner whose connection blipped six minutes in
  // spent the rest of its hour refused as "that host has been revoked".
  let now = Date.UTC(2026, 9, 24, 22, 39);
  const core = new CoordinatorCore({ logger: silent, now: () => now });
  core.hostIds.now = () => now;
  const { publicJwk } = await generateKeyPair();
  await core.hostIds.enrol({ hostId: 'gha-runner-1', publicJwk, ephemeral: true });
  core.hostConnected('gha-runner-1', () => {});
  now += 6 * 60_000;
  core.hostDisconnected('gha-runner-1', 'socket closed: 1006');
  assert.equal(core.hostIds.get('gha-runner-1')?.revokedAt, null, 'a blip is not a finished job');
  assert.ok(!core.registry.get('gha-runner-1'), 'but it is not offered work while away');
  now += 5_000;
  core.hostConnected('gha-runner-1', () => {});
  assert.equal(core.registry.get('gha-runner-1')?.connected, true);
  assert.deepEqual(core.retireStranded(), []);

  core.hostDisconnected('gha-runner-1', 'socket closed: 1006');
  assert.deepEqual(core.retireStranded(), [], 'first seen missing');
  now += 11 * 60_000;
  assert.deepEqual(core.retireStranded(), ['gha-runner-1'], 'one that never comes back is retired as before');
  assert.ok(core.hostIds.get('gha-runner-1')?.revokedAt);
});

test('6. on the Worker, a retired temporary machine is revoked in storage at once, not at the next host\'s connect', async () => {
  const fleet = workerFleet();
  const { publicJwk } = await generateKeyPair();
  await fleet.core.hostIds.enrol({ hostId: 'vm-done', publicJwk, ephemeral: true, owner: 'eli@example.com' });
  fleet.core.hostConnected('vm-done', () => {});
  fleet.core.hostDisconnected('vm-done', 'socket closed: 1000');
  await new Promise((r) => setImmediate(r));
  const stored = /** @type {any[]} */ (fleet.storage.get('hostIds') || []).find((h) => h.hostId === 'vm-done');
  assert.ok(stored?.revokedAt, 'an eviction now would bring the key back, and the row with it');
});
