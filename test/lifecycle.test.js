// A fleet's life on a coordinator that holds several: made by the operator,
// suspended and lifted, deleted seven days after the operator schedules it
// unless an admin cancels, and the GitHub organizations its own admins let
// it mint into (CONTRACT-T §6; Eli's decisions 3 and 4; lifecycle.js,
// mint-owners.js).
//
// Driven through the Worker's own front door (test/helpers/tenant-deployment.js),
// with the real minting Worker behind the fleets' MINTER binding where what it
// keeps is the point, and GitHub stood in for where an admin proves they own
// an organization. Fleet `bbb` is the legacy one; `yumi` was made by the
// directory; `koji` is made here by the operator.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';
import { OPERATOR_HEADER } from '../src/fleet/coordinator/operator.js';
import { Lifecycle, DELETION_GRACE_MS, deletionNotice, momentOf, PURGING_TEXT } from '../src/fleet/coordinator/lifecycle.js';
import { farewellShape } from '../src/fleet/protocol/forget-fleet.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { deployment as deploymentOf, state, settle, AUDIENCE, LEGACY, OPS, DOMAIN } from './helpers/tenant-deployment.js';

/** A value as a regular expression matches it literally, every special character escaped. */
const re = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

const DAY = 24 * 3600_000;

/**
 * The minting Worker and its object over a map, as a coordinator's binding
 * reaches it, with every call it was asked written down.
 */
function minter() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  /** @type {Record<string, any>} */
  const env = { FLEETWRIGHT_LEGACY_TENANT: 'bbb' };
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  /** @type {Array<{ path: string, fleet: any, body: any }>} */
  const asked = [];
  const binding = {
    fetch: (/** @type {string} */ url, /** @type {any} */ init) => {
      asked.push({ path: new URL(url).pathname, fleet: JSON.parse(init.headers?.[FLEET_HEADER] ?? 'null'), body: JSON.parse(init.body) });
      return minterWorker.fetch(new Request(url, init), env);
    },
  };
  return { rows, logins, asked, binding };
}

/** @param {Record<string, unknown>} [more] */
const deployment = (more = {}) => deploymentOf(issuer, more);

/** The push bodies sent so far, as the admins' phones read them. @param {any[]} pushed */
const bodies = (pushed) => pushed.flatMap((p) => p.items.map((/** @type {any} */ i) => i.apns?.payload?.aps?.alert?.body ?? i.fcm?.message?.notification?.body ?? ''));

/** A phone registered for push for this credential. @param {any} d @param {string} host @param {string} token */
const phone = (d, host, token) => d.call(host, '/api/devices', { method: 'POST', token, body: { platform: 'ios', token: [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('') } });

test('the operator makes a fleet: its first admin is invited at its own address, the minter keeps it, and nobody else may make one', async () => {
  const m = minter();
  const d = await deployment({ MINTER: m.binding });
  const made = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'Koji@C.test' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual({ ...made.body.tenant, createdAt: 0 }, { slug: 'koji', origin: `https://koji.${DOMAIN}`, status: 'active', createdAt: 0 });
  assert.deepEqual(made.body.invite, { sent: true });
  // ISOLATION 13, extended: the invitation names the new fleet's own address
  // and its first admin, and no other fleet's.
  assert.equal(d.mail.length, 1);
  assert.equal(d.mail[0].to, 'koji@c.test');
  assert.match(d.mail[0].text, new RegExp(`https://koji\\.${re(DOMAIN)}/me`));
  assert.match(d.mail[0].text, /Sign in with this address: koji@c\.test/);
  for (const other of [LEGACY, `yumi.${DOMAIN}`, `bbb.${DOMAIN}`]) assert.ok(!d.mail[0].text.includes(other), `the invitation names ${other}`);

  // THE MINTER KEEPS IT, as an empty list, so its people are told when a
  // Claude sign-in they keep ends (D1: only fleets it keeps are asked after).
  const row = (await d.directory.get('koji'));
  const set = m.asked.find((a) => a.path === '/owners/set');
  assert.deepEqual([set?.fleet?.id, set?.body], [row?.id, { owners: [] }]);
  assert.deepEqual(m.rows.get(`owners:${row?.id}`)?.owners, []);
  assert.equal(await m.logins.keepsFleet(/** @type {string} */ (row?.id)), true);

  // The first sign-in of that address, and only that one, makes an admin.
  assert.equal((await d.signIn(`koji.${DOMAIN}`, 'stranger@c.test')).status, 403);
  const koji = await d.signIn(`koji.${DOMAIN}`, 'koji@c.test');
  assert.equal(koji.body.client.admin, true);
  // The fleet's own record says the operator made it.
  const kojiObject = (await d.object(/** @type {string} */ (row?.doName))).s;
  const audit = [...kojiObject.rows].filter(([k]) => /^opauditk?:/.test(k)).map(([, v]) => [v.operator, v.route, v.target, v.result]);
  assert.deepEqual(audit, [['op@ops.test', 'init', 'koji@c.test', 'invited']]);
  // Asked again (a retried request), nobody is invited twice and the list
  // the minter keeps is not set again.
  const again = await (await d.object(/** @type {string} */ (row?.doName))).f.fetch(new Request(`https://koji.${DOMAIN}/ops/init`, {
    method: 'POST',
    headers: { [FLEET_HEADER]: JSON.stringify({ id: row?.id, slug: 'koji', origin: `https://koji.${DOMAIN}`, firstAdmin: 'koji@c.test' }), [OPERATOR_HEADER]: JSON.stringify({ email: 'op@ops.test' }) },
  }));
  assert.equal((/** @type {any} */ (await again.json())).invite.sent, false);
  assert.equal(d.mail.length, 1);
  assert.equal(m.asked.filter((a) => a.path === '/owners/set').length, 1);

  // Refusals, each in its own words, and nothing made.
  for (const [body, status, code] of /** @type {Array<[any, number, string]>} */ ([
    [{ slug: 'ops', firstAdmin: 'a@c.test' }, 400, 'bad_slug'],
    [{ slug: 'Ko', firstAdmin: 'a@c.test' }, 400, 'bad_slug'],
    [{ slug: 'nori', firstAdmin: 'not an address' }, 400, 'bad_admin'],
    [{ slug: 'koji', firstAdmin: 'a@c.test' }, 409, 'taken'],
    [{ slug: 'yumi', firstAdmin: 'a@c.test' }, 409, 'taken'],
  ])) {
    const r = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body });
    assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(body));
  }
  // Nobody but an operator, and nowhere but `ops.`.
  const notOp = await d.call(OPS, '/ops/session', { method: 'POST', body: { idToken: await issuer.token('koji@c.test', AUDIENCE) } });
  assert.equal(notOp.status, 403);
  assert.equal((await d.call(OPS, '/ops/tenants', { method: 'POST', headers: { origin: `https://${OPS}` }, body: { slug: 'nori', firstAdmin: 'n@c.test' } })).status, 401);
  assert.equal((await d.call(`yumi.${DOMAIN}`, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'nori', firstAdmin: 'n@c.test' } })).status, 404);
  assert.equal(await d.directory.get('nori'), null);
});

test('a suspended fleet answers everything 503 in one sentence and closes its machines, while the next fleet answers as before', async () => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const eli = await d.signIn(LEGACY, 'eli@a.test');
  await phone(d, d.YUMI, yumi.token);
  const { s } = await d.object(d.yumi.doName);
  /** @type {Array<[number, string]>} */
  const closed = [];
  s.sockets.push({ close: (/** @type {number} */ code, /** @type {string} */ why) => void closed.push([code, why]) });

  const suspended = await d.call(OPS, '/ops/tenants/yumi/suspend', { method: 'POST', headers: await d.asOperator(), body: { reason: 'unpaid' } });
  assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
  assert.deepEqual([suspended.body.status, suspended.body.listed], ['suspended', true]);
  assert.deepEqual(closed, [[1013, 'this fleet is suspended']]);
  assert.match(bodies(d.pushed).join('\n'), /The operator \(op@ops\.test\) suspended this fleet: unpaid\. Nothing in it is deleted\./);

  // The API, a machine's connect and MCP: one answer, and when to ask again.
  for (const [path, method] of [['/api/hosts', 'GET'], ['/api/me', 'GET'], ['/host/connect?hostId=pi', 'GET'], ['/mcp', 'POST']]) {
    const r = await d.call(d.YUMI, path, { method, token: yumi.token, ...(method === 'POST' ? { body: {} } : {}) });
    assert.deepEqual([r.status, r.body], [503, { ok: false, error: { code: 'suspended' }, text: 'This fleet is suspended.' }], path);
    assert.equal(r.headers.get('retry-after'), '3600', path);
  }
  // The fleet next to it answers as it did.
  assert.equal((await d.call(LEGACY, '/api/hosts', { token: eli.token })).status, 200);
  // The operator's list says so, and nothing in the fleet was deleted.
  const listed = await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() });
  assert.equal(listed.body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi').status, 'suspended');
  assert.ok(s.rows.get('clients').length > 0);

  // Lifted: answered again, with the same credential.
  const lifted = await d.call(OPS, '/ops/tenants/yumi/unsuspend', { method: 'POST', headers: await d.asOperator() });
  assert.equal(lifted.body.status, 'active');
  assert.equal((await d.call(d.YUMI, '/api/hosts', { token: yumi.token })).status, 200);
  assert.match(bodies(d.pushed).join('\n'), /lifted this fleet's suspension/);
  const audit = [...s.rows].filter(([k]) => /^opauditk?:/.test(k)).map(([, v]) => [v.route, v.result]);
  assert.deepEqual(audit, [['suspend', 'done'], ['unsuspend', 'done']]);
});

test('the operator schedules a deletion unasked; every admin is told each day, any admin cancels it, and nothing changes meanwhile', async (t) => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  // A second admin, and a member.
  const { f } = await d.object(d.yumi.doName);
  await d.call(d.YUMI, '/api/settings/allow', { method: 'PUT', token: yumi.token, body: { allow: ['@b.test'] } });
  // A second admin's credential, as a recovery would issue it.
  const ada = /** @type {any} */ (await f.core.clients.issue('ada’s phone (ada@b.test)', { admin: true, email: 'ada@b.test' }));
  const mo = await d.signIn(d.YUMI, 'mo@b.test');
  await phone(d, d.YUMI, yumi.token);

  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });

  // Nothing asked for, nothing scheduled.
  assert.deepEqual((await d.call(d.YUMI, '/api/tenant/deletion', { token: mo.token })).body, { ok: true, applies: true, requested: null, deleting: null });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const purgeAt = now + DELETION_GRACE_MS;
  assert.equal(scheduled.body.purgeAt, purgeAt);
  const notice = `This fleet will be deleted on ${momentOf(purgeAt)}. Cancel it, or agree to it, under You.`;
  // The zone named, because one push reaches admins in every zone.
  assert.match(momentOf(Date.UTC(2027, 0, 14, 19, 5)), /^Thu 14 Jan 2027 at 19:05 UTC$/);
  assert.equal(deletionNotice(purgeAt), notice);
  assert.equal(bodies(d.pushed).filter((b) => b === notice).length, 1, 'the admins were not told when it was scheduled');
  // Scheduled again, the date does not move.
  now += 3600_000;
  assert.equal((await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() })).body.purgeAt, purgeAt);

  // Every member sees it; the fleet keeps working.
  const seen = await d.call(d.YUMI, '/api/tenant/deletion', { token: mo.token });
  assert.deepEqual(seen.body.deleting, { at: purgeAt - DELETION_GRACE_MS, purgeAt, by: 'op@ops.test', confirmedBy: [], purging: false });
  assert.equal((await d.call(d.YUMI, '/api/hosts', { token: mo.token })).status, 200);

  // TOLD EACH DAY, and not more often.
  now += 12 * 3600_000;
  await f.alarm();
  assert.equal(bodies(d.pushed).filter((b) => b === notice).length, 1);
  now += 13 * 3600_000;
  await f.alarm();
  assert.equal(bodies(d.pushed).filter((b) => b === notice).length, 2);

  // CONFIRMING is consent, recorded; the date stays. A member may do neither.
  assert.equal((await d.call(d.YUMI, '/api/tenant/deletion', { method: 'POST', token: mo.token, body: { confirm: true } })).status, 403);
  const confirmed = await d.call(d.YUMI, '/api/tenant/deletion', { method: 'POST', token: yumi.token, body: { confirm: true } });
  assert.deepEqual([confirmed.body.deleting.confirmedBy, confirmed.body.deleting.purgeAt], [['yumi@b.test'], purgeAt]);
  const listed = await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() });
  assert.deepEqual(listed.body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi').deleting, { purgeAt, confirmedBy: ['yumi@b.test'] });

  // ANY ADMIN CANCELS, the one who confirmed or another, at any time.
  assert.equal((await d.call(d.YUMI, '/api/tenant/deletion', { method: 'DELETE', token: mo.token })).status, 403);
  const cancelled = await d.call(d.YUMI, '/api/tenant/deletion', { method: 'DELETE', token: ada.token });
  assert.deepEqual([cancelled.status, cancelled.body.cancelled, cancelled.body.deleting], [200, true, null]);
  assert.match(bodies(d.pushed).join('\n'), /ada@b\.test cancelled this fleet's deletion\./);
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() })).body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi').deleting, null);
  // And the day it would have happened passes with the fleet still here.
  now = purgeAt + DAY;
  await f.alarm();
  assert.equal((await d.call(d.YUMI, '/api/hosts', { token: mo.token })).status, 200);
});

test('an admin asks the operator to delete the fleet, the operator sees it, and the legacy fleet is never deleted from here', async () => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const eli = await d.signIn(LEGACY, 'eli@a.test');
  const asked = await d.call(d.YUMI, '/api/tenant/delete-request', { method: 'POST', token: yumi.token });
  assert.deepEqual([asked.status, asked.body.requested?.by], [200, 'yumi@b.test']);
  const row = (await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() })).body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi');
  assert.equal(typeof row.deletionRequested?.at, 'number');
  assert.equal((await d.call(d.YUMI, '/api/tenant/delete-request', { method: 'DELETE', token: yumi.token })).body.requested, null);

  // The legacy fleet: nothing applies, and the operator is refused.
  assert.deepEqual((await d.call(LEGACY, '/api/tenant/deletion', { token: eli.token })).body, { ok: true, applies: false });
  assert.equal((await d.call(LEGACY, '/api/tenant/delete-request', { method: 'POST', token: eli.token })).body.error.code, 'legacy_fleet');
  const refused = await d.call(OPS, '/ops/tenants/bbb/delete', { method: 'POST', headers: await d.asOperator() });
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'legacy_fleet']);
});

test('on its day the fleet is deleted: its machines told, the minter told, every row gone but a tombstone that is never adopted again', async (t) => {
  const m = minter();
  const d = await deployment({ MINTER: m.binding });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  assert.equal(yumi.status, 200);
  const { f, s } = await d.object(d.yumi.doName);
  // Two machines: one that speaks 29 and is told, and one that does not.
  /** @type {string[]} */
  const told = [];
  for (const [hostId, protocol] of /** @type {Array<[string, number]>} */ ([['new-box', 29], ['old-box', 28]])) {
    f.core.registry.connect(hostId, () => {});
    f.core.registry.recordHealth(hostId, { protocol, sessions: [] });
  }
  /** @type {any[]} */
  const farewells = [];
  f.core.send = async (/** @type {any} */ host, /** @type {any} */ spec) => (told.push(`${host.hostId} ${spec.verb} ${spec.params.fleet}`), farewells.push(spec.params.farewell), { ok: true });
  /** @type {Array<[number, string]>} */
  const closed = [];
  s.sockets.push({ close: (/** @type {number} */ code, /** @type {string} */ why) => void closed.push([code, why]) });

  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  assert.equal(scheduled.status, 200);
  assert.ok(s.alarm.at !== null && s.alarm.at <= now + 15 * 60_000, 'no alarm is armed to delete a fleet with no machine connected');

  now = scheduled.body.purgeAt;
  await f.alarm();
  assert.deepEqual(told, [`new-box forgetfleet ${d.yumi.id}`]);
  assert.deepEqual(m.asked.filter((a) => a.path === '/fleet/forget').map((a) => a.fleet?.id), [d.yumi.id]);
  // WITH THE MINTER'S WORD, which a box that pins its admins asks for
  // (forget-fleet.js): signed with the key every box pinned.
  assert.equal(farewells.length, 1);
  assert.equal(farewellShape(farewells[0])?.forget.fleet, d.yumi.id);
  assert.deepEqual(closed, [[1000, 'this fleet was deleted']]);
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
  assert.equal(s.rows.get('tenant:self').status, 'deleted');
  assert.equal(s.alarm.at, null);
  assert.equal((await d.directory.get('yumi'))?.status, 'deleted');
  assert.equal(s.rows.get('tenant:self').directoryTold, true);
  // AND THE OPERATOR'S LIST IS TOLD THE MINTER FORGOT IT, plainly: false.
  assert.equal((await d.directory.list()).find((r) => r.slug === 'yumi')?.minterOwed, false, 'a purge the minter confirmed at once never said so');

  // THE CLOSE OF A SOCKET THE PURGE CLOSED, reported after it, as the
  // runtime does: nothing is written back beside the tombstone.
  f.core.hostDisconnected('new-box', 'socket closed: 1000 this fleet was deleted');
  await settle();
  assert.deepEqual([...s.rows.keys()], ['tenant:self'], 'a late close put rows back');

  // A REQUEST NAMING IT STILL, from an isolate's minute-old copy of the row:
  // refused, and the object does not become it, or anything, again.
  const header = { [FLEET_HEADER]: JSON.stringify({ id: d.yumi.id, slug: 'yumi', origin: `https://yumi.${DOMAIN}`, firstAdmin: 'yumi@b.test' }) };
  const late = await f.fetch(new Request(`https://yumi.${DOMAIN}/api/session`, { method: 'POST', headers: header, body: JSON.stringify({ idToken: 'x' }) }));
  assert.deepEqual([late.status, (/** @type {any} */ (await late.json())).error.code], [410, 'deleted']);
  // Rebuilt over its storage, as after an eviction: still only the tombstone.
  const again = new Fleet(/** @type {any} */ (s), d.env);
  await settle();
  const rebuilt = await again.fetch(new Request(`https://yumi.${DOMAIN}/api/me`, { headers: header }));
  assert.equal(rebuilt.status, 410);
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
});

test('a cancel that arrives while the fleet is being deleted is refused in words, and nothing is put back after', async (t) => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const { f, s } = await d.object(d.yumi.doName);
  f.core.registry.connect('new-box', () => {});
  f.core.registry.recordHealth('new-box', { protocol: 29, sessions: [] });
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((r) => { release = () => r(undefined); });
  /** @type {string[]} */
  const told = [];
  f.core.send = async (/** @type {any} */ _host, /** @type {any} */ spec) => { told.push(spec.verb); await gate; return { ok: true }; };
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  now = scheduled.body.purgeAt;
  const purging = f.alarm();
  for (let i = 0; i < 50 && !told.length; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(told, ['forgetfleet'], 'the purge did not reach the machines');
  // The admin's cancel, and the operator's, while the machines are being told.
  const cancel = await d.call(d.YUMI, '/api/tenant/deletion', { method: 'DELETE', token: yumi.token });
  assert.deepEqual([cancel.status, cancel.body.error?.code, cancel.body.text], [409, 'purging', PURGING_TEXT]);
  const opCancel = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'DELETE', headers: await d.asOperator() });
  assert.equal(opCancel.status, 409);
  release();
  await purging;
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
  assert.equal((await d.directory.get('yumi'))?.status, 'deleted');
});

test('a suspended fleet can still be read and cancelled by its admins, and nothing else answers', async () => {
  const d = await deployment();
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  assert.equal((await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() })).status, 200);
  assert.equal((await d.call(OPS, '/ops/tenants/yumi/suspend', { method: 'POST', headers: await d.asOperator() })).status, 200);
  const seen = await d.call(d.YUMI, '/api/tenant/deletion', { token: yumi.token });
  assert.equal(seen.status, 200);
  assert.ok(seen.body.deleting, 'the scheduled deletion is not shown while suspended');
  const cancel = await d.call(d.YUMI, '/api/tenant/deletion', { method: 'DELETE', token: yumi.token });
  assert.deepEqual([cancel.status, cancel.body.cancelled], [200, true]);
  // Agreeing, and everything else, still waits for the suspension to lift.
  assert.equal((await d.call(d.YUMI, '/api/tenant/deletion', { method: 'POST', token: yumi.token })).status, 503);
  assert.equal((await d.call(d.YUMI, '/api/hosts', { token: yumi.token })).status, 503);
});

test('a deleted fleet tells the directory until the directory takes it', async (t) => {
  const d = await deployment();
  await d.signIn(d.YUMI, 'yumi@b.test');
  const { f, s } = await d.object(d.yumi.doName);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  now = scheduled.body.purgeAt;
  const directory = d.env.TENANTS;
  d.env.TENANTS = { idFromName: directory.idFromName, get: () => ({ fetch: async () => { throw new Error('directory away'); } }) };
  await f.alarm();
  assert.equal(s.rows.get('tenant:self').directoryTold, false);
  assert.ok(s.alarm.at !== null, 'nothing will ask the directory again');
  assert.equal((await d.directory.get('yumi'))?.status, 'active');
  d.env.TENANTS = directory;
  now += 60_000;
  await f.alarm();
  assert.equal(s.rows.get('tenant:self').directoryTold, true);
  assert.equal((await d.directory.get('yumi'))?.status, 'deleted');
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
});

test('a purge cut short finishes from its tombstone: the rows beside it emptied, and the minter asked until it confirms', async (t) => {
  const m = minter();
  const d = await deployment({ MINTER: m.binding });
  await d.signIn(d.YUMI, 'yumi@b.test');
  const { f, s } = await d.object(d.yumi.doName);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  now = scheduled.body.purgeAt;
  // THE MINTER AWAY, and the object dying in the middle of the emptying:
  // the first page's delete throws, as an eviction would cut it.
  const binding = d.env.MINTER;
  d.env.MINTER = { fetch: async () => { throw new Error('minter away'); } };
  const del = s.storage.delete;
  let cut = true;
  s.storage.delete = async (/** @type {any} */ k) => { if (cut) { cut = false; throw new Error('evicted'); } return del(k); };
  await assert.rejects(f.alarm(), /evicted/);
  const tomb = s.rows.get('tenant:self');
  assert.deepEqual([tomb.status, tomb.emptied, tomb.minterTold], ['deleted', false, false]);
  assert.ok([...s.rows.keys()].length > 1, 'nothing was left to finish');
  assert.ok(s.alarm.at !== null, 'nothing will finish it');
  // WOKEN AGAIN, rebuilt over its storage as after an eviction: it empties,
  // still cannot reach the minter, and keeps the alarm for it.
  const woken = new Fleet(/** @type {any} */ (s), d.env);
  await settle();
  now += 60_000;
  await woken.alarm();
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
  assert.deepEqual([s.rows.get('tenant:self').emptied, s.rows.get('tenant:self').minterTold], [true, false]);
  assert.ok(s.alarm.at !== null, 'the minter will never be asked again');
  // A MINTER THAT KEEPS REFUSING is asked less often, a minute, then two,
  // and so on, and the operator's list says so.
  assert.equal(s.rows.get('tenant:self').minterTries, 2);
  assert.equal(s.alarm.at, now + 120_000, 'the minter is asked every minute however long it refuses');
  const owed = (await d.directory.list()).find((r) => r.slug === 'yumi')?.minterOwed;
  assert.deepEqual([owed?.tries, owed?.next], [2, now + 120_000], 'the operator cannot see the minter still holds this fleet');
  d.env.MINTER = binding;
  now += 60_000;
  await woken.alarm();
  assert.equal(m.asked.filter((a) => a.path === '/fleet/forget').length, 0, 'asked before its time');
  // The minter back, at its time: asked, confirms, and nothing is left.
  now = s.alarm.at;
  await woken.alarm();
  assert.equal(s.rows.get('tenant:self').minterTold, true);
  assert.deepEqual(m.asked.filter((a) => a.path === '/fleet/forget').map((a) => a.fleet?.id), [d.yumi.id]);
  assert.equal(s.alarm.at, null);
  assert.equal((await d.directory.get('yumi'))?.status, 'deleted');
  // SAID PLAINLY once the minter confirmed: false, not the null of nothing said.
  assert.equal((await d.directory.list()).find((r) => r.slug === 'yumi')?.minterOwed, false);
});

test('what the minter owes reaches the operator\'s list even when the first report is lost, and a tombstone that never reported says so on the next listing', async (t) => {
  const m = minter();
  const d = await deployment({ MINTER: m.binding });
  await d.signIn(d.YUMI, 'yumi@b.test');
  const { f, s } = await d.object(d.yumi.doName);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const owed = async () => (await d.directory.list()).find((r) => r.slug === 'yumi')?.minterOwed;
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  now = scheduled.body.purgeAt;
  // THE DIRECTORY REFUSES THE REPORT ONCE: the alarm stays armed for it.
  const seen = d.directory.seen.bind(d.directory);
  /** @type {any} */ (d.directory).seen = async () => ({ ok: false, code: 'unknown', text: 'not now' });
  await f.alarm();
  assert.equal(await owed(), null);
  assert.ok(s.alarm.at !== null, 'a report the directory did not take is never sent again');
  /** @type {any} */ (d.directory).seen = seen;
  now = s.alarm.at;
  await f.alarm();
  assert.equal(await owed(), false);
  assert.equal(s.alarm.at, null, 'the alarm stayed armed once everything was said');
  // A TOMBSTONE FROM BEFORE REPORTS WERE SENT: finished, no alarm, nothing
  // said. The operator's list asks it, and the next listing says it.
  delete f.tenant.owedSaid;
  const kept = s.rows.get('tenant:self');
  delete kept.owedSaid;
  await d.directory.state.storage.delete('seen:yumi');
  assert.equal(await owed(), null);
  const listed = await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.tenants.find((/** @type {any} */ r) => r.slug === 'yumi')?.minterOwed, false, 'a tombstone that never reported stays "not confirmed" for good');
});

test('rows that will not go leave the emptying owed, and the alarm tries again', async (t) => {
  const d = await deployment();
  await d.signIn(d.YUMI, 'yumi@b.test');
  const { f, s } = await d.object(d.yumi.doName);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  t.after(() => { Date.now = real; });
  const scheduled = await d.call(OPS, '/ops/tenants/yumi/delete', { method: 'POST', headers: await d.asOperator() });
  now = scheduled.body.purgeAt;
  // A DELETE THAT SAYS NOTHING AND REMOVES NOTHING: the rows stay.
  const del = s.storage.delete;
  s.storage.delete = async () => true;
  await f.alarm();
  assert.ok([...s.rows.keys()].length > 1);
  assert.equal(s.rows.get('tenant:self').emptied, false, 'rows still there were written down as emptied');
  assert.ok(s.alarm.at !== null, 'nothing will finish the emptying');
  s.storage.delete = del;
  now = s.alarm.at;
  await f.alarm();
  assert.deepEqual([...s.rows.keys()], ['tenant:self']);
  assert.equal(s.rows.get('tenant:self').emptied, true);
});

test('making a fleet that left a step undone is finished by asking again, and nothing done is done twice', async () => {
  const m = minter();
  const d = await deployment({ MINTER: m.binding });
  const send = d.env.EMAIL.send;
  d.env.EMAIL.send = async () => { throw new Error('mail away'); };
  const first = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'koji@c.test' } });
  assert.equal(first.status, 201);
  assert.deepEqual([first.body.invite.sent, first.body.finished], [false, false]);
  d.env.EMAIL.send = send;
  const again = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'koji@c.test' } });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual([again.body.invite, again.body.finished], [{ sent: true }, true]);
  assert.equal(d.mail.length, 1);
  assert.equal(m.asked.filter((a) => a.path === '/owners/set').length, 1, 'the minter was asked twice');
  // Finished, asking again changes nothing; another first admin is refused.
  const third = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'koji@c.test' } });
  assert.deepEqual([third.status, third.body.finished, d.mail.length], [200, true, 1]);
  const other = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'mo@c.test' } });
  assert.deepEqual([other.status, other.body.error.code], [409, 'taken']);
  // SUSPENDED, the same fleet asked for again is said to be that, not taken.
  assert.equal((await d.call(OPS, '/ops/tenants/koji/suspend', { method: 'POST', headers: await d.asOperator(), body: { reason: 'unpaid' } })).status, 200);
  const paused = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: await d.asOperator(), body: { slug: 'koji', firstAdmin: 'koji@c.test' } });
  assert.deepEqual([paused.status, paused.body.error.code, paused.body.text], [409, 'suspended', '"koji" is this fleet, and it is suspended. Lift the suspension first, then make it again to finish it.']);
});

test('the deletion rules: told once a day, cancelled by anybody who may, and a date that never moves later', () => {
  const l = new Lifecycle();
  const t0 = Date.parse('2027-01-04T09:00:00Z');
  assert.equal(l.due(t0), null);
  const d = l.schedule('op@ops.test', t0);
  assert.equal(d.purgeAt, t0 + DELETION_GRACE_MS);
  assert.equal(l.due(t0), 'tell');
  l.told(t0);
  assert.equal(l.due(t0 + DAY - 1), null);
  assert.equal(l.due(t0 + DAY), 'tell');
  assert.equal(l.schedule('other@ops.test', t0 + DAY).purgeAt, t0 + DELETION_GRACE_MS);
  assert.equal(l.due(t0 + DELETION_GRACE_MS), 'purge');
  // Restored from what a stranger could have written, the shape holds.
  const back = new Lifecycle();
  back.restore({ ...l.serialise(), status: 'deleted', deleting: { ...l.serialise().deleting, confirmedBy: [{ email: 'NOT AN ADDRESS', at: 1 }, { email: 'Ada@B.test', at: 2 }] } });
  assert.equal(back.row.status, 'active');
  assert.deepEqual(back.view().deleting?.confirmedBy, ['ada@b.test']);
  assert.equal(back.cancel(), true);
  assert.equal(back.due(t0 + DELETION_GRACE_MS), null);
});

test('single mode is as it was: no operator, nothing to delete, and the organizations are the setting', async () => {
  const s = state();
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ FLEETWRIGHT_FIRST_ADMIN: 'solo@example.com' }));
  await settle();
  const admin = /** @type {any} */ (await f.core.issueClient({ email: 'solo@example.com', name: 'Solo' }, 'phone')).token;
  /** @param {string} path @param {string} [method] */
  const ask = async (path, method = 'GET') => {
    const res = await f.fetch(new Request(`https://fleet.example${path}`, { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }));
    return { status: res.status, body: /** @type {any} */ (await res.json()) };
  };
  assert.deepEqual((await ask('/api/tenant/deletion')).body, { ok: true, applies: false });
  assert.deepEqual((await ask('/api/github/orgs')).body, { ok: true, applies: false });
  const asked = await ask('/api/tenant/delete-request', 'POST');
  assert.deepEqual([asked.status, asked.body.error.code], [409, 'no_operator']);
  assert.equal((await ask('/api/github/orgs', 'POST')).body.error.code, 'legacy_fleet');
  assert.equal(s.rows.has('lifecycle'), false);
  assert.equal(s.rows.has('mintOwners'), false);
});
