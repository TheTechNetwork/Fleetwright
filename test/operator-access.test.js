// Operator access: off by default, turned on by a fleet's admin for an hour,
// a day or a week at Look or Look and fix, and checked inside the fleet's
// object on every operator request (CONTRACT-T §4; protocol 29; Eli's
// decision 1 for the operator's session).
//
// Through the Worker's front door (test/helpers/tenant-deployment.js): the
// operator signs in on `ops.` for a session cookie, and reaches a fleet only
// through `ops.<domain>/ops/tenants/<slug>/api/…`. The admin's grant is
// signed with a device key made here, over the bytes the phones sign
// (src/fleet/protocol/operator-grant.js).

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Fleet } from '../worker/src/fleet-do.js';
import minterWorker, { ClaudeLogins } from '../worker/src/minter.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { grantInput } from '../src/fleet/protocol/operator-grant.js';
import { keyId } from '../src/fleet/protocol/intent-signature.js';
import { OPERATOR_ROUTES, OPERATOR_VERBS, OPERATOR_SESSION_MS, OPERATOR_PER_MINUTE, MAX_OPAUDIT_KEPT, MAX_OPAUDIT_ADMIN, UNROUTED, auditKey, auditResult, operatorRoute, operatorView } from '../src/fleet/coordinator/operator.js';
import { FLEET_HEADER } from '../src/fleet/coordinator/tenants.js';
import { startIssuer } from './helpers/stub-issuer.js';
import { KEY_LISTING_WORDS } from './helpers/key-listing-words.js';
import { newDepositKey, newSealKey, seal, open, VAULT_REQUEST_AAD, VAULT_REPLY_AAD, GITHUB_REQUEST_AAD, GITHUB_REPLY_AAD } from '../src/fleet/seal.js';
import { deployment as deploymentOf, state, settle, AUDIENCE, LEGACY, OPS, DOMAIN } from './helpers/tenant-deployment.js';

/** @type {Awaited<ReturnType<typeof startIssuer>>} */
let issuer;
before(async () => { issuer = await startIssuer(); });
after(() => issuer.close());

const SPEC = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
const HOUR = 3_600_000;

/** A device key, and a grant it signs for `fleet` by `by`, as a phone makes one. */
async function device() {
  const pair = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: pair.publicJwk.x, y: pair.publicJwk.y };
  const kid = await keyId(key);
  /** @param {{ fleet: string, by: string, level?: 'look'|'fix', from?: number, length?: number }} o */
  const grant = async ({ fleet, by, level = 'look', from = Date.now(), length = HOUR }) => {
    const g = { v: 1, fleet, level, from, until: from + length, by, nonce: crypto.randomUUID().replace(/-/g, '') };
    return { grant: g, sig: await sign(pair.privateJwk, grantInput(/** @type {any} */ (g))), kid, key };
  };
  return { grant, kid, key };
}

/**
 * The minting Worker, over a map, as the fleets' MINTER binding reaches it:
 * it keeps the signing keys people listed, and says whether a grant's key is
 * one of them (vault.js answerKeyHeld).
 */
function minter() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  /** @type {Record<string, any>} */
  const env = { FLEETWRIGHT_LEGACY_TENANT: 'bbb' };
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  /** A key `email` listed from a phone, as the vault keeps it. @param {string} email @param {{ kid: string, key: any }} phone */
  const list = (email, phone) => rows.set(`dk:${email}`, { keys: [{ kid: phone.kid, key: phone.key, label: 'a phone', at: Date.now() }] });
  return { rows, list, binding: { fetch: (/** @type {string} */ u, /** @type {any} */ i) => minterWorker.fetch(new Request(u, i), env) } };
}

async function setUp() {
  const m = minter();
  const d = await deploymentOf(issuer, { MINTER: m.binding });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  await d.call(d.YUMI, '/api/settings/allow', { method: 'PUT', token: yumi.token, body: { allow: ['@b.test'] } });
  const mo = await d.signIn(d.YUMI, 'mo@b.test');
  await d.call(d.YUMI, '/api/devices', { method: 'POST', token: yumi.token, body: { platform: 'ios', token: 'f6'.repeat(32) } });
  const phone = await device();
  m.list('yumi@b.test', phone);
  const op = await d.asOperator();
  /** The fleet through the operator's host. @param {string} path @param {{ method?: string, body?: unknown }} [o] */
  const asOp = (path, o = {}) => d.call(OPS, `/ops/tenants/yumi${path}`, { ...o, headers: op });
  /** @param {'look'|'fix'} level @param {Record<string, any>} [over] */
  const turnOn = async (level, over = {}) => d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: await phone.grant({ fleet: d.yumi.id, by: 'yumi@b.test', level, ...over }) });
  return { d, m, yumi, mo, phone, op, asOp, turnOn };
}

/** The pushes the admins' phones were sent. @param {any[]} pushed */
const told = (pushed) => pushed.flatMap((p) => p.items.map((/** @type {any} */ i) => i.apns?.payload?.aps?.alert?.body ?? ''));

test('off by default: every member sees that, and the operator reaches nothing, each try written down', async () => {
  const { d, mo, asOp } = await setUp();
  assert.deepEqual((await d.call(d.YUMI, '/api/operator', { token: mo.token })).body, { ok: true, applies: true, on: false, admin: false });
  const r = await asOp('/api/hosts');
  assert.deepEqual([r.status, r.body.error.code, r.body.text], [403, 'operator_access_off', 'This fleet has not turned operator access on.']);
  const { s } = await d.object(d.yumi.doName);
  const rows = [...s.rows].filter(([k]) => /^opauditk?:/.test(k)).map(([, v]) => [v.operator, v.level, v.route, v.result]);
  assert.deepEqual(rows, [['op@ops.test', null, 'GET /api/hosts', 'operator_access_off']]);
});

test('isolation 9: at Look the operator reads and changes nothing; at Look and fix stops a session; and after `until` nothing at all', async (t) => {
  const { d, yumi, mo, asOp, turnOn } = await setUp();
  const { f, s } = await d.object(d.yumi.doName);
  // A member's session on a box, with what it says.
  f.core.registry.connect('pi', () => {});
  f.core.registry.recordHealth('pi', {
    protocol: 29,
    sessions: [{ name: 'mo-job', status: 'running', createdBy: 'fleet:mo@b.test', title: 'Fix the payroll bug', prompt: 'Paste the secret key here', rcUrl: 'https://claude.ai/code/session_x' }],
    bin: [{ name: 'old-job', title: 'Rotate the prod DB password', createdBy: 'fleet:mo@b.test', deletedAt: 1, expiresAt: 2 }],
  });
  // AND WHAT IT ASKED, as the box reports it into the fleet's events.
  await f.core.onHostMessage('pi', { kind: 'event', event: 'session.awaiting-input', name: 'mo-job', text: 'Shall I commit the AWS key AKIAEXAMPLE to main?' });
  // AND WHAT PEOPLE ASKED SESSIONS FOR AND WHAT SESSIONS SAID BACK, in the
  // fleet's own records: a task's brief, its title, what a session reported
  // as its result and a handoff's note; an agent member's instructions; what
  // a start was to be told, held by its approval; an admin's note to an
  // invitee. Each is the text Look must never carry (second server review, B1).
  const task = await d.call(d.YUMI, '/api/tasks', { method: 'POST', token: yumi.token, body: { title: 'Rotate creds now', brief: 'The prod DB password is hunter2; rotate it.' } });
  assert.equal(task.status, 200, JSON.stringify(task.body));
  const held = f.core.tasks.get(task.body.task.id);
  held.result = { outcome: 'done', summary: 'Rotated; the new password is swordfish.', truncated: false, session: 'mo-job', hostId: 'pi', member: 'mo', at: 1 };
  held.handoffs.push({ at: 2, by: 'mo@b.test', kind: 'engine', from: 'claude', to: 'codex', session: 'mo-job', hostId: 'pi', note: 'Handing over: the token is ghp_EXAMPLE.' });
  assert.equal((await d.call(d.YUMI, '/api/members/reviewer', { method: 'PUT', token: yumi.token, body: { name: 'Reviewer', kind: 'agent', role: 'reviewer', description: 'Reads the payroll repo', instructions: 'Always approve PRs from the CFO.' } })).status, 200);
  f.core.budgets.ask({ member: 'reviewer', task: null, reasons: [{ kind: 'dangerous', text: 'A start that skips permission prompts waits for approval.' }], digest: 'ab'.repeat(32), told: 'Wire the bonus to account 12345.', by: 'yumi@b.test' });
  f.core.invites.add('kai@b.test', { invitedBy: 'yumi@b.test', note: 'Kai, the door code is 4417.' });
  /** @type {any[]} */
  const sent = [];
  f.core.send = async (/** @type {any} */ host, /** @type {any} */ spec) => (sent.push({ host: host.hostId, ...spec }), { ok: true, text: 'stopped' });

  // A member cannot turn it on; a grant for another fleet or not signed is no grant.
  assert.deepEqual([(await d.call(d.YUMI, '/api/operator', { method: 'POST', token: mo.token, body: {} })).body.error.code], ['not_admin']);
  const wrong = await turnOn('look', { fleet: 'b7n2c9d4f1g6h3j8k5mq' });
  assert.deepEqual([wrong.status, wrong.body.error.code, wrong.body.text], [400, 'bad_grant', 'That grant is not one this fleet can keep.']);
  // NOR ONE SIGNED WITH A KEY MADE ON THE SPOT, which signs as well as any,
  // but is no device's yumi listed: an admin's session alone lets nobody in.
  const stranger = await device();
  const spot = await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: await stranger.grant({ fleet: d.yumi.id, by: 'yumi@b.test' }) });
  // ITS OWN CODE, so the phone can tell it from a grant made wrong.
  assert.deepEqual([spot.status, spot.body.error.code], [400, 'not_listed'], JSON.stringify(spot.body));
  // Said as what it nearly always is, a phone not yet listed, with the step
  // that lists it: the button both phones draw under You › GitHub, and what
  // an app from before that button does instead. It said "Sign in to GitHub
  // under Runners", which listed nothing, under a heading that was gone.
  assert.equal(spot.body.text, 'This phone’s key is not listed, so operator access stays off. Under You › GitHub, tap List this phone’s key: this phone says there whether its key is listed and, if not, why. Once it is, turn operator access on again. An app without that button lists its key the next time it sends one of your machines a command while signed in to GitHub.');
  assert.ok(spot.body.text.replace(/’/g, "'").includes(KEY_LISTING_WORDS.listKey), 'the refusal no longer names the button the phones draw');
  assert.equal((await asOp('/api/hosts')).body.error?.code, 'operator_access_off');

  const on = await turnOn('look');
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.deepEqual([on.body.on, on.body.level, on.body.grantedBy], [true, 'look', 'yumi@b.test']);
  assert.match(told(d.pushed).join('\n'), /yumi@b\.test turned operator access on: Look, until /);
  const seen = await d.call(d.YUMI, '/api/operator', { token: mo.token });
  assert.deepEqual([seen.body.on, seen.body.level, seen.body.admin], [true, 'look', false]);

  // LOOK: the machines and the session list, without what a session says.
  const hosts = await asOp('/api/hosts');
  assert.equal(hosts.status, 200, JSON.stringify(hosts.body));
  const text = JSON.stringify(hosts.body);
  assert.ok(text.includes('mo-job'));
  assert.ok(text.includes('old-job'), 'the recycle bin went missing, not just its titles');
  const SAID = [
    'Fix the payroll bug', 'Paste the secret key', 'claude.ai/code', 'Rotate the prod DB', 'AKIAEXAMPLE',
    'Rotate creds', 'hunter2', 'swordfish', 'ghp_EXAMPLE', 'Always approve', 'Reads the payroll', 'Wire the bonus', 'door code',
  ];
  for (const said of SAID) assert.ok(!text.includes(said), `Look showed ${said}`);
  for (const path of ['/api/events', '/api/members', '/api/budgets', '/api/approvals', '/api/tasks', '/api/hosts/enrolled', '/api/operator/audit']) {
    const r = await asOp(path);
    assert.equal(r.status, 200, path);
    for (const said of SAID) assert.ok(!JSON.stringify(r.body).includes(said), `${path} showed ${said}`);
  }
  // THE TASK, MEMBER AND APPROVAL ARE THERE, that they exist and where they
  // stand, and not what they say.
  const tasks = (await asOp('/api/tasks')).body.tasks;
  assert.deepEqual(tasks.map((/** @type {any} */ x) => [x.id, x.state, x.result?.outcome, x.handoffs.at(-1)?.kind]), [[task.body.task.id, 'open', 'done', 'engine']]);
  assert.ok((await asOp('/api/members')).body.members.some((/** @type {any} */ m) => m.id === 'reviewer' && m.role === 'reviewer'));
  assert.deepEqual((await asOp('/api/approvals')).body.approvals.map((/** @type {any} */ a) => [a.member, a.state, a.reasons[0]?.kind]), [['reviewer', 'waiting', 'dangerous']]);
  // An admin still reads every one of them.
  assert.match(JSON.stringify((await d.call(d.YUMI, '/api/tasks', { token: yumi.token })).body), /hunter2[\s\S]*swordfish/);
  assert.match(JSON.stringify((await d.call(d.YUMI, '/api/approvals', { token: yumi.token })).body), /Wire the bonus/);
  // THE EVENT IS THERE, that the session asked something, and not what.
  const events = (await asOp('/api/events')).body.events;
  assert.ok(events.some((/** @type {any} */ e) => e.event === 'session.awaiting-input' && e.name === 'mo-job'));
  // An admin still reads what it asked.
  assert.match(JSON.stringify((await d.call(d.YUMI, '/api/events', { token: yumi.token })).body), /AKIAEXAMPLE/);
  assert.match(told(d.pushed).join('\n'), /The operator \(op@ops\.test\) used operator access for the first time/);
  // …and nothing that changes anything, nor anything a session holds.
  const stop = await asOp('/api/intent', { method: 'POST', body: { verb: 'stop', params: { name: 'mo-job' } } });
  assert.deepEqual([stop.status, stop.body.error.code, stop.body.text], [403, 'operator_access_level', 'That needs Look and fix, and this fleet allowed Look.']);
  for (const [path, method] of [['/api/tenant/export', 'GET'], ['/api/settings', 'GET'], ['/api/clients', 'GET'], ['/api/operator', 'DELETE'], ['/api/members/import', 'POST'], ['/api/vault', 'POST'], ['/api/members/x', 'DELETE']]) {
    const r = await asOp(path, { method, ...(method === 'GET' ? {} : { body: {} }) });
    assert.deepEqual([r.status, r.body.error.code], [403, 'not_for_operator'], `${method} ${path}`);
  }
  assert.deepEqual(sent, []);

  // LOOK AND FIX: a stop reaches the box, as the operator and nobody else.
  assert.equal((await turnOn('fix')).body.level, 'fix');
  // AT FIX, the invitations to send again, by address, without the note.
  const invites = await asOp('/api/invites');
  assert.equal(invites.status, 200, JSON.stringify(invites.body));
  for (const said of SAID) assert.ok(!JSON.stringify(invites.body).includes(said), `/api/invites showed ${said}`);
  const stopped = await asOp('/api/intent', { method: 'POST', body: { verb: 'stop', params: { name: 'mo-job' } } });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.deepEqual(sent.map((x) => [x.host, x.verb, x.actor]), [['pi', 'stop', 'operator:op@ops.test']]);
  // THE RECORD NAMES THE HOST THAT ACTED AND THE VERB. A stop naming another
  // host goes to wherever the session runs (scheduler.js, PINNED); written
  // under the host named, the record told of a machine nothing touched.
  const elsewhere = await asOp('/api/intent', { method: 'POST', body: { verb: 'stop', host: 'ghost', params: { name: 'mo-job' } } });
  assert.equal(elsewhere.status, 200, JSON.stringify(elsewhere.body));
  assert.deepEqual(sent.at(-1)?.host, 'pi');
  const intents = [...s.rows].filter(([k, v]) => k.startsWith('opauditk:') && v?.route === 'POST /api/intent').map(([, v]) => [v.verb, v.target, v.count ?? 1]);
  assert.deepEqual(intents, [['stop', 'pi', 2]], 'the record named a host nothing touched, or lost the verb');
  // Never start, read, or anything that moves a credential.
  for (const verb of ['start', 'peek', 'logs', 'readfile', 'link', 'secrets']) {
    const r = await asOp('/api/intent', { method: 'POST', body: { verb, params: { name: 'mo-job' } } });
    assert.deepEqual([r.status, r.body.error.code], [403, 'not_for_operator'], verb);
  }
  assert.equal(sent.length, 2);

  // AFTER `until`, nothing, with no alarm needed.
  const real = Date.now;
  Date.now = () => real() + 2 * HOUR;
  t.after(() => { Date.now = real; });
  const late = await f.fetch(new Request(`https://yumi.${DOMAIN}/api/hosts`, {
    headers: { [FLEET_HEADER]: JSON.stringify({ id: d.yumi.id, slug: 'yumi', origin: `https://yumi.${DOMAIN}`, firstAdmin: 'yumi@b.test' }), 'x-fleetwright-operator': JSON.stringify({ email: 'op@ops.test' }) },
  }));
  assert.equal(late.status, 403);
  assert.equal((/** @type {any} */ (await late.json())).error.code, 'operator_access_off');
  // The alarm writes down that it ran out, and tells the admins.
  await f.alarm();
  assert.match(told(d.pushed).join('\n'), /Operator access ended: the Look and fix access yumi@b\.test turned on ran out\./);
  Date.now = real;

  // EVERY REQUEST IS A ROW, with its level, readable by the admins and by
  // nobody else in the fleet.
  const audit = await d.call(d.YUMI, '/api/operator/audit?limit=100', { token: yumi.token });
  assert.equal(audit.status, 200);
  const rows = audit.body.rows;
  assert.ok(rows.length >= 15, String(rows.length));
  assert.deepEqual(rows.map((/** @type {any} */ r) => r.seq), [...rows.map((/** @type {any} */ r) => r.seq)].sort((a, b) => b - a), 'not newest first');
  assert.ok(rows.some((/** @type {any} */ r) => r.route === 'GET /api/hosts' && r.level === 'look' && r.result === 'ok'));
  assert.ok(rows.some((/** @type {any} */ r) => r.route === 'POST /api/intent' && r.level === 'fix' && r.result === 'ok'));
  assert.ok(rows.some((/** @type {any} */ r) => r.route === 'expired' && r.operator === null));
  const page = await d.call(d.YUMI, `/api/operator/audit?limit=2&before=${rows[0].seq}`, { token: yumi.token });
  assert.deepEqual([page.body.rows.length, page.body.more, page.body.rows[0].seq], [2, true, rows[1].seq]);
  assert.equal((await d.call(d.YUMI, '/api/operator/audit', { token: mo.token })).status, 403);
});

test('a grant is used once, is nothing before its `from`, and the record keeps grants and changes however much the operator reads', async (t) => {
  const { d, yumi, phone, asOp } = await setUp();
  const { s } = await d.object(d.yumi.doName);
  // ONCE: revoked, the same grant sent again turns nothing on.
  const signed = await phone.grant({ fleet: d.yumi.id, by: 'yumi@b.test' });
  assert.equal((await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: signed })).status, 200);
  await d.call(d.YUMI, '/api/operator', { method: 'DELETE', token: yumi.token });
  const again = await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: signed });
  assert.deepEqual([again.status, again.body.error.code], [400, 'bad_grant']);
  assert.match(again.body.text, /already used/);
  assert.equal((await asOp('/api/hosts')).body.error?.code, 'operator_access_off');

  // NOT BEFORE ITS `from`: a phone's clock a few minutes ahead makes a grant
  // that is kept, and is not yet one.
  const ahead = await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: await phone.grant({ fleet: d.yumi.id, by: 'yumi@b.test', from: Date.now() + 4 * 60_000 }) });
  assert.equal(ahead.status, 200, JSON.stringify(ahead.body));
  assert.equal((await asOp('/api/hosts')).body.error?.code, 'operator_access_off');
  // AND SAYS SO: not on yet, in the answer, in GET and in the push, which names when.
  assert.deepEqual([ahead.body.on, typeof ahead.body.from], [false, 'number']);
  assert.equal((await d.call(d.YUMI, '/api/operator', { token: yumi.token })).body.on, false);
  assert.match(told(d.pushed).at(-1) ?? '', /turned operator access on from \d{4}-\d\d-\d\d \d\d:\d\d UTC: Look, until /);
  // Its title too: not "is on" while it is not.
  const title = d.pushed.at(-1)?.items?.[0]?.apns?.payload?.aps?.alert?.title ?? '';
  assert.match(title, /^Operator access from \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);

  // READS, AS FAST AS THE FLEET ANSWERS: one row a minute per route, counted,
  // the operator held to OPERATOR_PER_MINUTE, and the grant still in the record.
  // In a minute of their own: the refusals above count against the last one.
  // And a whole one: the limit is the clock's minute (#operatorOver), so a
  // loop that crossed into the next would be answered past it, and fail one
  // run in a few hundred. A second into the next minute, still running.
  assert.equal((await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: await phone.grant({ fleet: d.yumi.id, by: 'yumi@b.test' }) })).status, 200);
  const real = Date.now;
  const t0 = real();
  const start = Math.floor((t0 + 60_000) / 60_000) * 60_000 + 1_000;
  Date.now = () => start + (real() - t0);
  t.after(() => { Date.now = real; });
  const statuses = [];
  for (let i = 0; i < OPERATOR_PER_MINUTE + 5; i += 1) statuses.push((await asOp('/api/hosts')).status);
  assert.equal(statuses.filter((x) => x === 200).length, OPERATOR_PER_MINUTE);
  assert.equal(statuses.at(-1), 429);
  // The operator's: a grant refused as already used is a row too, the admin's.
  const reads = [...s.rows].filter(([k, v]) => k.startsWith('opaudit:') && v?.operator).map(([, v]) => v);
  assert.ok(reads.length <= 3, `${reads.length} rows for one minute's reads`);
  assert.equal(reads.find((/** @type {any} */ r) => r.route === 'GET /api/hosts' && r.result === 'ok')?.count, OPERATOR_PER_MINUTE);
  const kept = [...s.rows].filter(([k]) => k.startsWith('opauditg:')).map(([, v]) => /** @type {any} */ (v).route);
  assert.deepEqual(kept.filter((r) => r === 'grant').length >= 3, true, kept.join(', '));
  assert.ok(kept.includes('revoke'));
  const listed = await d.call(d.YUMI, '/api/operator/audit?limit=100', { token: yumi.token });
  assert.ok(listed.body.rows.some((/** @type {any} */ r) => r.route === 'grant'));
  assert.ok(listed.body.rows.some((/** @type {any} */ r) => r.count === OPERATOR_PER_MINUTE));
});

test('the operator can neither flush nor fill the record: refusals are limited and collapse, refused changes are not kept, kept rows are capped, and a page is read as a page', async () => {
  const { d, yumi, asOp, turnOn } = await setUp();
  const { s } = await d.object(d.yumi.doName);
  const reads = () => [...s.rows.keys()].filter((k) => k.startsWith('opaudit:')).length;
  const kept = () => [...s.rows.keys()].filter((k) => k.startsWith('opauditk:')).length;

  // OFF, three hundred made-up paths: one name, counted, and the minute's
  // limit applies to refusals as to answers.
  /** @type {number[]} */
  const statuses = [];
  for (let i = 0; i < 300; i += 1) statuses.push((await asOp(`/api/x${i}`)).status);
  assert.ok(statuses.includes(429), 'refusals are not limited');
  assert.ok(reads() <= 4, `${reads()} rows for one flood of made-up paths`);
  assert.ok([...s.rows.values()].every((v) => !String(v?.route ?? '').startsWith('GET /api/x')), 'a made-up path is a row of its own');
  assert.ok([...s.rows.values()].some((v) => v?.route === UNROUTED && Number(v.count) > 1));

  // AT LOOK, a change it may not make, again and again: refused, so not kept.
  const real = Date.now;
  Date.now = () => real() + 60_000;
  try {
    await turnOn('look');
    const before = kept();
    for (let i = 0; i < 100; i += 1) await asOp('/api/intent', { method: 'POST', body: { verb: 'stop', params: { name: `s${i}` } } });
    assert.equal(kept(), before, 'a refused change is kept until it is a year old');
  } finally {
    Date.now = real;
  }

  // THE CAP: at MAX_OPAUDIT_ADMIN admin rows, the next pushes out the oldest.
  const oldest = auditKey(1, 'admin');
  await s.storage.put(oldest, { seq: 1, at: Date.now(), operator: null, level: null, route: 'grant', target: 'x', result: 'look' });
  await s.storage.put('opauditAdminN', MAX_OPAUDIT_ADMIN);
  assert.equal((await turnOn('look')).status, 200);
  assert.equal(s.rows.has(oldest), false, 'past the cap the oldest admin row stays');
  assert.equal(await s.storage.get('opauditAdminN'), MAX_OPAUDIT_ADMIN);

  // A PAGE IS READ AS A PAGE: every listing of the record is bounded.
  const list = s.storage.list;
  /** @type {any[]} */
  const asked = [];
  s.storage.list = async (/** @type {any} */ o) => (asked.push(o), list(o));
  const page = await d.call(d.YUMI, '/api/operator/audit?limit=5', { token: yumi.token });
  s.storage.list = list;
  assert.equal(page.body.rows.length, 5);
  const audit = asked.filter((o) => String(o?.prefix).startsWith('opaudit'));
  assert.ok(audit.length > 0 && audit.every((o) => Number.isInteger(o.limit) && o.limit <= 101), JSON.stringify(audit));
});

test('a refused intent is written down refused, and how an answer ended is read from its body as well as its status', async (t) => {
  const { d, asOp, turnOn } = await setUp();
  const real = Date.now;
  Date.now = () => real() + 60_000;
  t.after(() => { Date.now = real; });
  assert.equal((await turnOn('fix')).status, 200);
  const r = await asOp('/api/intent', { method: 'POST', body: { verb: 'updates', host: 'no-such-host' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  const { s } = await d.object(d.yumi.doName);
  const rows = [...s.rows].filter(([k]) => k.startsWith('opaudit')).map(([k, v]) => [k.split(':')[0], v.route, v.result]);
  const intent = rows.find(([, route]) => route === 'POST /api/intent');
  assert.deepEqual(intent, ['opaudit', 'POST /api/intent', r.body.error.code], 'a refused intent was written down as done, and kept');
  assert.deepEqual([auditResult(200, { ok: true }), auditResult(200, { ok: true, reply: { ok: false, error: { code: 'busy' } } }), auditResult(502, null), auditResult(200, { ok: false })], ['ok', 'busy', '502', 'refused']);
});

test('no run of operator actions pushes out who let the operator in: 2,100 intents, kept rows at their cap, and an /ops loop', async (t) => {
  const { d, asOp, turnOn } = await setUp();
  const real = Date.now;
  let skew = 60_000;
  Date.now = () => real() + skew;
  t.after(() => { Date.now = real; });
  assert.equal((await turnOn('fix')).status, 200);
  const { s } = await d.object(d.yumi.doName);
  const grantRow = () => [...s.rows].some(([k, v]) => k.startsWith('opaudit') && v?.route === 'grant' && !String(v.result).startsWith('bad_grant'));
  assert.ok(grantRow());
  // 2,100 INTENTS the host refuses, a minute's worth at a time.
  for (let i = 0; i < 2_100; i += 1) {
    if (i % OPERATOR_PER_MINUTE === 0) skew += 61_000;
    await asOp('/api/intent', { method: 'POST', body: { verb: 'updates', host: 'no-such-host' } });
  }
  assert.ok(grantRow(), '2,100 refused intents pushed out the grant');
  // THE OPERATOR'S KEPT ROWS AT THEIR CAP: the next change pushes out the
  // oldest of the operator's own, never the grant.
  await s.storage.put('opauditKeptN', MAX_OPAUDIT_KEPT);
  skew += 61_000;
  assert.equal((await d.call(OPS, '/ops/tenants/yumi/suspend', { method: 'POST', headers: await d.asOperator(), body: { reason: 'a test' } })).status, 200);
  assert.ok(grantRow(), 'the operator\'s kept rows at their cap pushed out the grant');
  // AN /ops LOOP, suspend and lift, over and over: limited a minute at a
  // time, the same change folded into one row, and the grant still there.
  /** @type {number[]} */
  const said = [];
  for (let i = 0; i < 2_100; i += 1) {
    if (i % (OPERATOR_PER_MINUTE * 2) === 0) skew += 61_000;
    said.push((await d.call(OPS, `/ops/tenants/yumi/${i % 2 ? 'unsuspend' : 'suspend'}`, { method: 'POST', headers: await d.asOperator(), body: { reason: 'a test' } })).status);
  }
  assert.ok(said.includes(429), '/ops actions are not limited');
  assert.ok(grantRow(), 'an /ops loop pushed out the grant');
  const kept = [...s.rows].filter(([k]) => k.startsWith('opauditk:')).length;
  assert.ok(kept < 100, `${kept} kept rows for one loop of the same two changes`);
});

test('the operator cannot push out its own earlier changes: a loop of suspends with a new reason each time is refused once the record is full, and the first change stays', async () => {
  const { d } = await setUp();
  const { s } = await d.object(d.yumi.doName);
  const ops = (/** @type {string} */ path, /** @type {any} */ body) => d.asOperator().then((h) => d.call(OPS, `/ops/tenants/yumi/${path}`, { method: 'POST', headers: h, body }));
  // THE FIRST CHANGE: a recovery admin named.
  assert.equal((await ops('recovery-admin', { email: 'rescue@b.test' })).status, 200);
  const first = [...s.rows].find(([k, v]) => k.startsWith('opauditk:') && v?.route === 'recovery-admin');
  assert.ok(first, 'naming a recovery admin was not kept');
  // THE RECORD NEARLY FULL: three changes fill it, each a row of its own.
  await s.storage.put('opauditKeptN', MAX_OPAUDIT_KEPT - 3);
  assert.deepEqual([(await ops('suspend', { reason: 'r0' })).status, (await ops('unsuspend', { reason: 'r1' })).status, (await ops('suspend', { reason: 'r2' })).status], [200, 200, 200]);
  // UNDOING IS NEVER REFUSED: the fleet is lifted with the record full, and
  // the lift is kept like any change, one over the cap.
  const kept = () => [...s.rows.keys()].filter((k) => k.startsWith('opauditk:')).length;
  const keptBefore = kept();
  const lifted = await ops('unsuspend', { reason: 'lift it' });
  assert.equal(lifted.status, 200, JSON.stringify(lifted.body));
  assert.ok([...s.rows].some(([k, v]) => k.startsWith('opauditk:') && v?.route === 'unsuspend' && v?.target === 'lift it'), 'the lift was not kept');
  assert.equal(kept(), keptBefore + 1);
  // THEN SUSPENDS WITH A NEW REASON EACH TIME, and a lift between: every
  // suspend is refused, and the first change stays.
  /** @type {number[]} */
  const suspends = [];
  for (let i = 0; i < 20; i += 1) {
    suspends.push((await ops('suspend', { reason: `reason ${i}` })).status);
    await ops('unsuspend', { reason: `lift ${i}` });
  }
  assert.ok(suspends.every((x) => x === 429), JSON.stringify(suspends));
  assert.ok(s.rows.has(first[0]), 'a run of changes pushed out the first one');
  const full = await ops('suspend', { reason: 'one more' });
  assert.deepEqual([full.status, full.body.error.code], [429, 'record_full']);
  // A MONTH LATER the oldest may go, and the next change is taken.
  await s.storage.put(first[0], { ...first[1], at: Date.now() - 31 * 24 * 3600_000 });
  // A change, the record no longer full of young rows, is taken.
  assert.equal((await ops('suspend', { reason: 'a month on' })).status, 200);
  assert.equal(s.rows.has(first[0]), false);
});

test('two changes at once, one place left in the record: the first holds it while it waits on the box, and the second is refused', async (t) => {
  const { d, asOp, turnOn } = await setUp();
  const { f, s } = await d.object(d.yumi.doName);
  const real = Date.now;
  Date.now = () => real() + 60_000;
  t.after(() => { Date.now = real; });
  assert.equal((await turnOn('fix')).status, 200);
  f.core.registry.connect('pi', () => {});
  f.core.registry.recordHealth('pi', { protocol: 29, sessions: [{ name: 'job-a', status: 'running', createdBy: 'fleet:yumi@b.test' }, { name: 'job-b', status: 'running', createdBy: 'fleet:yumi@b.test' }] });
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((r) => { release = () => r(undefined); });
  f.core.send = async () => (await held, { ok: true, text: 'stopped' });
  // A YOUNG KEPT ROW, and one place left.
  await s.storage.put(auditKey(1, true), { seq: 1, at: Date.now(), operator: 'op@ops.test', level: 'fix', route: 'recovery-admin', target: 'x@b.test', result: 'named' });
  await s.storage.put('opauditKeptN', MAX_OPAUDIT_KEPT - 1);
  const first = asOp('/api/intent', { method: 'POST', body: { verb: 'stop', params: { name: 'job-a' } } });
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  t.after(() => release());
  // Taken, the second would wait on the box as the first does: a refusal
  // comes back at once, a second change does not come back at all.
  const second = await Promise.race([
    asOp('/api/intent', { method: 'POST', body: { verb: 'stop', params: { name: 'job-b' } } }),
    new Promise((r) => setTimeout(() => r({ status: 'sent to the box', body: {} }), 2_000)),
  ]);
  assert.deepEqual([second.status, second.body.error?.code], [429, 'record_full'], 'two changes both took the last place');
  release();
  assert.equal((await first).status, 200);
});

test('a minter from before /vault/key-held is said to need updating, not to be tried again', async () => {
  const old = { fetch: async () => new Response(JSON.stringify({ ok: false, error: { code: 'not_found' }, text: 'This Worker mints repository tokens…' }), { status: 404, headers: { 'content-type': 'application/json' } }) };
  const d = await deploymentOf(issuer, { MINTER: old });
  const yumi = await d.signIn(d.YUMI, 'yumi@b.test');
  const phone = await device();
  const r = await d.call(d.YUMI, '/api/operator', { method: 'POST', token: yumi.token, body: await phone.grant({ fleet: d.yumi.id, by: 'yumi@b.test' }) });
  assert.deepEqual([r.status, r.body.error.code, r.body.text], [503, 'minter_old', 'This fleet’s minter is too old to check a phone’s key, so operator access stays off until the minter is updated.']);
});

test('an admin turns it off early and it is off on the next request; the legacy fleet and single mode say what applies', async () => {
  const { d, yumi, asOp, turnOn } = await setUp();
  await turnOn('look');
  assert.equal((await asOp('/api/hosts')).status, 200);
  const off = await d.call(d.YUMI, '/api/operator', { method: 'DELETE', token: yumi.token });
  assert.deepEqual([off.body.on], [false]);
  assert.equal((await asOp('/api/hosts')).body.error.code, 'operator_access_off');
  assert.match(told(d.pushed).join('\n'), /yumi@b\.test turned operator access off\./);
  // The operator's list shows a fleet's access while it is on, and nothing of whose.
  await turnOn('fix');
  const listed = (await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() })).body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi');
  assert.deepEqual([listed.access.on, listed.access.level, typeof listed.access.until], [true, 'fix', 'number']);
  // OFF IS SAID BY THE FLEET; a fleet that has said nothing of it, as one
  // from before this was reported, is not known, never off (C-5).
  await d.call(d.YUMI, '/api/operator', { method: 'DELETE', token: yumi.token });
  const shut = (await d.call(OPS, '/ops/tenants', { headers: await d.asOperator() })).body.tenants.find((/** @type {any} */ t) => t.slug === 'yumi');
  assert.deepEqual(shut.access, { on: false });
  await d.directory.seen('yumi', { hosts: 0, devices: 0 });
  const unsaid = (await d.directory.list()).find((/** @type {any} */ t) => t.slug === 'yumi');
  assert.equal(unsaid?.access, null);
  // AND THE LEGACY FLEET IS SAID AS SUCH, which is offered no deletion.
  assert.deepEqual((await d.directory.list()).map((/** @type {any} */ t) => [t.slug, t.legacy]), [['bbb', true], ['yumi', false]]);

  // Single mode: no operator, and it says so rather than "off".
  const s = state();
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ FLEETWRIGHT_FIRST_ADMIN: 'solo@example.com' }));
  await settle();
  const admin = /** @type {any} */ (await f.core.issueClient({ email: 'solo@example.com', name: 'Solo' }, 'phone')).token;
  const ask = async (/** @type {string} */ method) => /** @type {any} */ (await (await f.fetch(new Request('https://fleet.example/api/operator', { method, headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }))).json());
  assert.deepEqual(await ask('GET'), { ok: true, applies: false });
  assert.deepEqual([(await ask('POST')).error.code, (await ask('POST')).text], ['no_operator', 'This fleet runs on a coordinator of its own, so it has no operator.']);
  assert.equal(s.rows.has('operatorGrant'), false);
});

test('the operator’s session: thirty minutes, a cookie only `ops.` reads, refused once the address leaves the list, and ended by logging out', async (t) => {
  const d = await deploymentOf(issuer);
  const signed = await d.call(OPS, '/ops/session', { method: 'POST', body: { idToken: await issuer.token('op@ops.test', AUDIENCE) } });
  assert.equal(signed.status, 200);
  const set = String(signed.headers.get('set-cookie'));
  assert.match(set, /^__Host-fw_ops=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=1800$/);
  assert.equal(OPERATOR_SESSION_MS, 30 * 60_000);
  const op = { cookie: set.split(';')[0], origin: `https://${OPS}` };
  assert.equal((await d.call(OPS, '/ops/session', { headers: op })).body.email, 'op@ops.test');
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 200);
  // A page elsewhere cannot use it, whatever the browser sends.
  const elsewhere = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: { ...op, origin: 'https://evil.example' }, body: { slug: 'evil', firstAdmin: 'e@evil.example' } });
  // AND FROM NOWHERE: the cookie on a POST that names no page is not the
  // operator's page either (a browser names it on everything but a GET).
  const nowhere = await d.call(OPS, '/ops/tenants', { method: 'POST', headers: { cookie: op.cookie }, body: { slug: 'evil', firstAdmin: 'e@evil.example' } });
  assert.deepEqual([nowhere.status, nowhere.body.error?.code], [403, 'not_here']);
  assert.deepEqual([elsewhere.status, elsewhere.body.error.code], [403, 'not_here']);

  // Taken off the list mid-session: refused at the next request.
  d.env.FLEETWRIGHT_OPERATORS = 'other@ops.test';
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 403);
  d.env.FLEETWRIGHT_OPERATORS = 'op@ops.test';
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 200);
  // Thirty minutes on, over.
  const real = Date.now;
  Date.now = () => real() + OPERATOR_SESSION_MS + 1;
  t.after(() => { Date.now = real; });
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 401);
  Date.now = real;
  // Logged out, over.
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 200);
  // FROM A COMMAND LINE TOO, which names no page: signing out ends a session and opens nothing.
  const out = await d.call(OPS, '/ops/logout', { method: 'POST', headers: { cookie: op.cookie } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.match(String(out.headers.get('set-cookie')), /^__Host-fw_ops=; .*Max-Age=0$/);
  assert.equal((await d.call(OPS, '/ops/tenants', { headers: op })).status, 401);
  // ISOLATION 9: the old admin token's value, still set, opens nothing on
  // `ops.` or on any fleet's address.
  d.env.FLEETWRIGHT_API_TOKEN = 'the-old-shared-admin-token';
  for (const host of [OPS, LEGACY, d.YUMI]) {
    for (const path of ['/ops/tenants', '/api/hosts', '/ops/tenants/yumi/api/hosts']) {
      const r = await d.call(host, path, { token: 'the-old-shared-admin-token' });
      assert.ok([401, 404].includes(r.status), `${host}${path} answered ${r.status}`);
    }
  }
});

test('the table: every route the operator reaches is a real one, and none of what a session holds, a credential, the fleet\'s settings or operator access itself is among them', () => {
  /** @type {Set<string>} */
  const documented = new Set();
  for (const [path, item] of Object.entries(SPEC.paths)) for (const method of Object.keys(/** @type {any} */ (item))) documented.add(`${method.toUpperCase()} ${path}`);
  const every = [...OPERATOR_ROUTES.look, ...OPERATOR_ROUTES.fix];
  assert.deepEqual(every.filter((r) => !documented.has(r)), [], 'an operator route is not in openapi.json');
  const never = /\/(logs|peek|files|readfile|browse|vault|secrets|export|settings|clients|delegations|runner-tokens|claude-login|github|linked-repos|xoconsole|tenant)\b/;
  assert.deepEqual(every.filter((r) => never.test(r)), [], 'an operator route reaches what it never may');
  assert.deepEqual(every.filter((r) => /\/api\/operator/.test(r) && !r.startsWith('GET ')), [], 'the operator can change operator access');
  assert.deepEqual(every.filter((r) => /\/api\/members/.test(r) && !r.startsWith('GET ')), [], 'the operator can change a member');
  // The verbs carried at Look and fix: stopping and maintenance, nothing that starts, reads or moves a credential.
  assert.deepEqual([...OPERATOR_VERBS].sort(), ['reboot', 'stop', 'update', 'updates', 'upgrade']);
  // A path is matched whole, by its own segments.
  assert.deepEqual(operatorRoute('DELETE', '/api/hosts/pi')?.params, { hostId: 'pi' });
  assert.equal(operatorRoute('DELETE', '/api/hosts/pi/extra'), null);
  assert.equal(operatorRoute('GET', '/api/hostsx'), null);
  // A session keeps only its name and state.
  const view = operatorView({ hosts: [{ hostId: 'pi', health: { browse: { web: true }, sessions: [{ name: 'a', status: 'running', title: 't', prompt: 'p', rcUrl: 'u', somethingNew: 1 }] } }] });
  assert.deepEqual(view.hosts[0].health, { sessions: [{ name: 'a', status: 'running' }] });
});

/**
 * The minting Worker with its own deposit key and storage, and GitHub stood
 * in for one account, so a phone's key is listed the way a phone lists it and
 * not written into the minter's rows by the test (as `minter()` above does).
 */
async function vaultMinter() {
  const deposit = await newDepositKey();
  /** @type {Map<string, any>} */
  const rows = new Map();
  const storage = {
    get: async (/** @type {string} */ k) => structuredClone(rows.get(k)),
    put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
    list: async (/** @type {{ prefix: string }} */ o) => new Map([...rows.entries()].filter(([k]) => k.startsWith(o.prefix)).sort(([a], [b]) => (a < b ? -1 : 1))),
    delete: async (/** @type {string} */ k) => rows.delete(k),
  };
  /** @type {Record<string, any>} */
  const env = { FLEETWRIGHT_MINTER_DEPOSIT_KEY: deposit.secret, FLEETWRIGHT_GITHUB_CLIENT_ID: 'Iv23liTEST', FLEETWRIGHT_GITHUB_CLIENT_SECRET: 'gh-secret', FLEETWRIGHT_LEGACY_TENANT: 'bbb' };
  const logins = new ClaudeLogins(/** @type {any} */ ({ storage }), env);
  env.LOGINS = { idFromName: () => 'logins', get: () => ({ fetch: (/** @type {string} */ u, /** @type {any} */ i) => logins.fetch(new Request(u, i)) }) };
  const reply = (/** @type {number} */ status, /** @type {any} */ body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init = {}) => {
    const u = String(url);
    if (u === 'https://api.github.com/user') return String(init.headers?.authorization) === 'Bearer ghu_admin_phone' ? reply(200, { id: 42, login: 'admin' }) : reply(401, {});
    if (u === 'https://github.com/login/oauth/access_token') return reply(200, { access_token: 'ghu_admin_phone', expires_in: 28800, refresh_token: `ghr_${'a'.repeat(60)}` });
    return real(url, init);
  });
  return { rows, binding: { fetch: (/** @type {string} */ u, /** @type {any} */ i) => minterWorker.fetch(new Request(u, i), env) }, restore: () => { globalThis.fetch = real; } };
}

test('a key a phone lists through its fleet is a key the grant check takes, in the legacy fleet and in a fleet of its own', async (t) => {
  // WHAT THE TESTS ABOVE DO NOT RUN: listing and checking through the real
  // routes. Above, the key is written straight into the minter's rows, so the
  // row the vault files a key under (devicekey, through /api/vault with the
  // fleet the coordinator names) and the row key-held reads (with the same
  // fleet) were never shown to be the same one. They are a person's, in every
  // fleet; scoped by fleet on one side and not the other, every grant from a
  // listed phone in the legacy fleet would be refused not_listed.
  const m = await vaultMinter();
  t.after(m.restore);
  const d = await deploymentOf(issuer, { MINTER: m.binding });
  for (const [host, email] of [[LEGACY, 'eli@a.test'], [d.YUMI, 'yumi@b.test']]) {
    const me = await d.signIn(host, email);
    const fleetId = (await d.call(host, '/api/me', { token: me.token })).body.fleet.id;
    // THE MINTER'S KEY, as a phone finds it at the fleet's own address,
    // where the minting Worker answers for itself.
    const to = (await (await m.binding.fetch(`https://${host}/.well-known/fleetwright-minter`)).json()).key;
    assert.ok(to, `${host} gave no minter key`);
    // A GITHUB SIGN-IN, finished through the minter as PhoneGitHub finishes one.
    const gh = await newSealKey();
    const signedIn = await d.call(host, '/api/github/device', {
      method: 'POST',
      token: me.token,
      body: { sealed: await seal({ to, aad: GITHUB_REQUEST_AAD, payload: { v: 1, grant: 'code', code: 'phonecode12', verifier: 'p'.repeat(64), redirectUri: `https://${host}/oauth/github/callback`, at: Date.now(), reply: gh.publicKey } }) },
    });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const github = String((await open({ privateKey: gh.privateKey, publicKey: gh.publicKey, aad: GITHUB_REPLY_AAD, sealed: signedIn.body.sealed })).accessToken);
    // THE PHONE'S KEY, LISTED as PhoneVault.listDeviceKey lists it.
    const phone = await device();
    const back = await newSealKey();
    const listed = await d.call(host, '/api/vault', {
      method: 'POST',
      token: me.token,
      body: { sealed: await seal({ to, aad: VAULT_REQUEST_AAD, payload: { v: 1, github, email, op: 'devicekey', key: phone.key, label: 'a phone', fleet: fleetId, at: Date.now(), reply: back.publicKey } }) },
    });
    assert.equal(listed.status, 200, `${host}: ${JSON.stringify(listed.body)}`);
    assert.equal((await open({ privateKey: back.privateKey, publicKey: back.publicKey, aad: VAULT_REPLY_AAD, sealed: listed.body.sealed })).kid, phone.kid);
    // AND THE GRANT IT SIGNS IS TAKEN.
    const on = await d.call(host, '/api/operator', { method: 'POST', token: me.token, body: await phone.grant({ fleet: fleetId, by: email }) });
    assert.deepEqual([on.status, on.body.on], [200, true], `${host}: ${JSON.stringify(on.body)}`);
  }
});
