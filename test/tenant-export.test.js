// A copy of a fleet, for its admin to keep off Cloudflare, that is not a key
// to the fleet (CONTRACT-T §6; src/fleet/coordinator/tenant-export.js).
//
// The copy is taken before Eli's fleet is switched to being one tenant of
// several, and kept somewhere else. A copy that held a credential, or the
// hash a credential is checked against, or a pin that is still good, would
// have to be kept like the credential store it would be. So: the row kinds it
// may hold are listed here, by name, and a real fleet with every kind of
// secret in it is exported and searched for each one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Fleet } from '../worker/src/fleet-do.js';
import { NAMED } from '../src/fleet/coordinator/tenant-export.js';
import { generateKeyPair } from '../src/fleet/crypto.js';

/** Every row kind the export may contain. Adding one is deciding it holds no secret. */
const MAY_CONTAIN = [
  'tenant:self', 'hostIds', 'clients', 'firstAdminUsed', 'runnerRepos', 'linkedRepos', 'runnerStarts', 'routing',
  'spawning', 'budgetSettings', 'approvalSeq', 'taskSeq', 'custodyAt', 'vmStandby', 'pushLimits', 'xoWatchdogs',
  'removals', 'delegations', 'decide', 'invites', 'mcpClients', 'events', 'settings', 'recoveryAdmin', 'opauditSeq', 'opauditKeptN', 'opauditAdminN',
  'lifecycle', 'mintOwners', 'operatorGrant',
];
/** And the prefixes of the kinds kept one row a key: members, tasks, spend, approvals, custodians, what the operator did. */
const MAY_CONTAIN_PREFIXED = /^(members:|tasks:|spend:|approvals:|custody:|opaudit:|opauditk:|opauditg:)/;

test('every row the fleet\'s object writes is named by the export as copied or left out', () => {
  // The other half of a list of what may be copied: a new kind of row nobody
  // classified is left out of the copy and named as unknown, which is safe and
  // makes the copy quietly less of a copy. This fails first.
  const DO = readFileSync(new URL('../worker/src/fleet-do.js', import.meta.url), 'utf8');
  const written = new Set([...DO.matchAll(/storage\.put\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  const unnamed = [...written].filter((k) => !NAMED.has(k)).sort();
  assert.deepEqual(unnamed, [], `written by fleet-do.js and not classified in tenant-export.js:\n  ${unnamed.join('\n  ')}`);
});

/** A fleet's object over storage that can list itself, which a real Durable Object's can. */
async function fleet() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const state = {
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
      list: async () => new Map(rows),
      delete: async (/** @type {string} */ k) => rows.delete(k),
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
    waitUntil: () => {},
  };
  // In tenant mode, as the legacy fleet: so it keeps an allowlist of its own,
  // and the operator can have done something to it.
  const f = new Fleet(/** @type {any} */ (state), /** @type {any} */ ({
    FLEETWRIGHT_FIRST_ADMIN: 'admin@example.com',
    FLEETWRIGHT_AUTH_ALLOW: '@example.com',
    FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
    FLEETWRIGHT_LEGACY_HOST: 'fleet.thetech.network',
    FLEETWRIGHT_LEGACY_TENANT: 'bbb',
    FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
  }));
  await new Promise((r) => setImmediate(r));
  return { f, rows };
}

/** @param {Fleet} f @param {string} token */
const exportAs = (f, token) => f.fetch(new Request('https://fleet.example/api/tenant/export', { headers: { authorization: `Bearer ${token}` } }));

test('the copy holds people, machines and settings, and no credential, no hash of one and no live pin', async () => {
  const { f, rows } = await fleet();
  // A fleet with something of every secret kind in it, made the way the
  // fleet makes each.
  const admin = await f.core.issueClient({ email: 'admin@example.com', name: 'Admin' }, 'phone');
  const adminToken = /** @type {any} */ (admin).token;
  const { code: pin } = f.core.enrollment.mint({ purpose: 'host', actor: 'admin@example.com' });
  const enrolled = f.core.enrollment.mint({ purpose: 'host', actor: 'admin@example.com' });
  await f.fetch(new Request('https://fleet.example/api/enroll/host', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: enrolled.code, hostId: 'kept-box', publicJwk: (await generateKeyPair()).publicJwk }),
  }));
  await f.fetch(new Request('https://fleet.example/api/invites', {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'friend@example.com' }),
  }));
  // Rows the object writes that hold only secrets, put as it puts them.
  const told = JSON.stringify({ id: 'aaaaaaaaaaaaaaaaaaaa', slug: 'bbb', origin: 'https://fleet.thetech.network' });
  await f.fetch(new Request('https://fleet.example/api/me', { headers: { authorization: `Bearer ${adminToken}`, 'x-fleetwright-fleet': told } }));
  // The operator naming a recovery admin, as the Worker asks it on ops.
  await f.fetch(new Request('https://fleet.thetech.network/ops/recovery-admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fleetwright-fleet': told, 'x-fleetwright-operator': JSON.stringify({ email: 'op@example.net' }) },
    body: JSON.stringify({ email: 'rescue@example.com' }),
  }));
  rows.set('clients', f.core.clients.serialise());
  rows.set('spentTokens', [{ hash: 'f'.repeat(64), until: Date.now() + 60_000 }]);
  rows.set('enrollment', f.core.enrollment.serialise());
  rows.set('devices', [{ token: 'apns-device-token-0123456789', platform: 'ios' }]);
  // The push relay's key, in the row and shape registrar.js keeps it.
  rows.set('pushRelay', { sender: 'fleet-sender', privateJwk: { d: 'relay-private-key-material' } });
  // And a row of a kind nobody has classified yet.
  rows.set('somethingNew', { secret: 'unclassified-secret-value' });
  const clientHashes = rows.get('clients').map((/** @type {any} */ c) => c.secretHash);
  assert.ok(clientHashes.every(Boolean), 'the credential store holds no hashes, so this proves nothing');

  const res = await exportAs(f, adminToken);
  assert.equal(res.status, 200);
  const body = await res.json();
  const text = JSON.stringify(body);

  assert.deepEqual(body.fleet, { id: 'aaaaaaaaaaaaaaaaaaaa', slug: 'bbb', origin: 'https://fleet.thetech.network' });
  const kinds = Object.keys(body.rows);
  const unlisted = kinds.filter((k) => !MAY_CONTAIN.includes(k) && !MAY_CONTAIN_PREFIXED.test(k));
  assert.deepEqual(unlisted, [], 'the copy holds a kind of row nobody decided may be copied');
  // What it is for: the people, who is admin, the machines and the invitations.
  assert.deepEqual(body.rows.clients.map((/** @type {any} */ c) => [c.email, c.admin]), [['admin@example.com', true]]);
  assert.ok(body.rows.hostIds.some((/** @type {any} */ h) => h.hostId === 'kept-box'));
  assert.ok(JSON.stringify(body.rows.invites).includes('friend@example.com'));
  // And what the fleet keeps for itself: who may sign in, and what the operator did to it.
  assert.deepEqual(body.rows.settings.allow, ['@example.com']);
  assert.equal(body.rows.recoveryAdmin, 'rescue@example.com');
  assert.deepEqual(kinds.filter((k) => /^opauditk?:/.test(k)).map((k) => body.rows[k].target), ['rescue@example.com']);

  for (const secret of [adminToken, ...clientHashes, pin, 'f'.repeat(64), 'apns-device-token-0123456789', 'relay-private-key-material', 'unclassified-secret-value']) {
    assert.ok(!text.includes(secret), `the copy holds ${secret.slice(0, 12)}…`);
  }
  // Every row left out is named, with why.
  const withheld = Object.fromEntries(body.withheld.map((/** @type {any} */ w) => [w.key, w.why]));
  for (const key of ['spentTokens', 'enrollment', 'devices', 'pushRelay', 'somethingNew']) assert.ok(withheld[key], `${key} was left out without saying so`);
  assert.match(withheld.somethingNew, /does not know/);
});

test('the copy is for the fleet\'s admins: a member is refused, and nobody without a credential reaches it', async () => {
  const { f } = await fleet();
  await f.core.issueClient({ email: 'admin@example.com', name: 'Admin' }, 'phone');
  const member = /** @type {any} */ (await f.core.issueClient({ email: 'member@example.com', name: 'Member' }, 'phone')).token;
  const refused = await exportAs(f, member);
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error.code, 'not_admin');
  assert.equal((await f.fetch(new Request('https://fleet.example/api/tenant/export'))).status, 401);
});
