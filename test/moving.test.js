// The legacy fleet moving to its own address (CONTRACT-T §5, docs/tenancy.md
// "Moving to fltwrt.com"), at the boundaries that decide it, in Node: the
// Worker choosing what the legacy host answers, the fleet's object writing
// down who still uses it and saying where it went, and the coordinator moving
// one machine. The same in workerd is worker/test/moving.test.js (M3, M4).
//
// THE TABLE (docs/tenancy.md):
//   M5  a device seen on the old address after T0 is listed; one seen only on
//       the new one is not; a machine never seen since is, `seenSinceMove: false`
//   M6  `relocate` is refused for a member, a machine below 28 and a fleet
//       that has not moved, and carries the minter's move and no other
//   M7  before T0 nothing changes: no header, no `moved`, no 308
//
// TIMES ARE FROM THE CLOCK, as the code reads it: T0 a few days ago, R some
// weeks ahead, or both behind for a retired address.

import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/worker.js';
import { Fleet } from '../worker/src/fleet-do.js';
import { Tenants } from '../worker/src/tenants-do.js';
import { tenantMode, FLEET_HEADER, LEGACY_WINDOW_MS, LEGACY_WINDOW_MAX_MS } from '../src/fleet/coordinator/tenants.js';
import { MovingSeen, MAX_SEEN_HOSTS, MAX_SEEN_CLIENTS, MOVED_HEADER, RELOCATE_WORDS, handEdit } from '../src/fleet/coordinator/moving.js';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { checkMove, moveInput } from '../src/fleet/protocol/relocate.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const DAY = 24 * 60 * 60_000;
const LEGACY = 'fleet.thetech.network';
const NEW = 'https://bbb.fltwrt.com';
/** A literal as a pattern that matches only itself. @param {string} s */
const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TENANT_MODE = {
  FLEETWRIGHT_TENANT_DOMAIN: 'fltwrt.com',
  FLEETWRIGHT_LEGACY_HOST: LEGACY,
  FLEETWRIGHT_LEGACY_TENANT: 'bbb',
  FLEETWRIGHT_LEGACY_OBJECT: 'fleet',
};
const SIGNIN = { FLEETWRIGHT_AUTH_ISSUERS: 'https://accounts.google.com', FLEETWRIGHT_AUTH_AUDIENCES: 'network.thetech.fleetwright' };
const DEVICE = 'fwk_0123456789abcdef_0123456789abcdef';
const day = (/** @type {number} */ ms) => new Date(ms).toISOString().slice(0, 10);
/** T0 a few days ago, R the default ninety days after it. */
const MOVED = { FLEETWRIGHT_LEGACY_MOVED: day(Date.now() - 3 * DAY) };
/** T0 next week: set, and not yet. */
const NOT_YET = { FLEETWRIGHT_LEGACY_MOVED: day(Date.now() + 7 * DAY) };
/** T0 and R both behind. */
const RETIRED = { FLEETWRIGHT_LEGACY_MOVED: day(Date.now() - 100 * DAY) };

/** The parts of DurableObjectState these objects use, over one map. */
function state() {
  /** @type {Map<string, any>} */
  const rows = new Map();
  return {
    rows,
    storage: {
      get: async (/** @type {string} */ k) => rows.get(k),
      put: async (/** @type {string} */ k, /** @type {any} */ v) => void rows.set(k, structuredClone(v)),
      list: async () => new Map(rows),
      delete: async (/** @type {string} */ k) => rows.delete(k),
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: (/** @type {() => Promise<any>} */ fn) => fn(),
    getWebSockets: () => [],
    setAlarm: () => {},
    waitUntil: () => {},
  };
}
const settle = () => new Promise((r) => setImmediate(r));

/** The Worker over a real directory and a fleet namespace that answers 200 and keeps what reached it. @param {Record<string, string>} more */
async function front(more = {}) {
  const env0 = { ...TENANT_MODE, ...more };
  const tenants = new Tenants(/** @type {any} */ (state()), env0);
  await settle();
  /** @type {{ path: string, header: any }[]} */
  const reached = [];
  const env = {
    ...SIGNIN,
    ...env0,
    FLEETWRIGHT_INSTALL_URL: 'https://example.com/install/bootstrap.sh',
    TENANTS: { idFromName: (/** @type {string} */ n) => n, get: () => ({ fetch: (/** @type {string} */ u, /** @type {RequestInit} */ i) => tenants.fetch(new Request(u, i)) }) },
    FLEET: {
      idFromName: (/** @type {string} */ n) => n,
      get: () => ({
        fetch: async (/** @type {Request} */ req) => {
          reached.push({ path: new URL(req.url).pathname, header: JSON.parse(String(req.headers.get(FLEET_HEADER))) });
          return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } });
        },
      }),
    },
  };
  /** @param {string} host @param {string} path @param {Record<string, string>} [headers] */
  const send = (host, path, headers = {}) =>
    worker.fetch(new Request(`https://${host}${path}`, { headers: { authorization: `Bearer ${DEVICE}`, ...headers } }), env);
  return { send, reached };
}

test('the moving dates: ninety days unless set, never more than 180, and a date that is not one is no move', () => {
  const t0 = Date.parse('2027-01-04');
  const legacy = (/** @type {Record<string, string>} */ more) => tenantMode({ ...TENANT_MODE, ...more })?.legacy;
  assert.deepEqual({ ...legacy({ FLEETWRIGHT_LEGACY_MOVED: '2027-01-04' }) }, { host: LEGACY, slug: 'bbb', object: 'fleet', movedAt: t0, retiresAt: t0 + LEGACY_WINDOW_MS });
  assert.equal(legacy({ FLEETWRIGHT_LEGACY_MOVED: '2027-01-04', FLEETWRIGHT_LEGACY_RETIRES: '2027-05-01' })?.retiresAt, Date.parse('2027-05-01'));
  assert.equal(legacy({ FLEETWRIGHT_LEGACY_MOVED: '2027-01-04', FLEETWRIGHT_LEGACY_RETIRES: '2028-01-01' })?.retiresAt, t0 + LEGACY_WINDOW_MAX_MS);
  assert.equal(legacy({ FLEETWRIGHT_LEGACY_MOVED: 'next tuesday' })?.movedAt, null);
  // A day no calendar has is not rolled into the next month.
  assert.equal(legacy({ FLEETWRIGHT_LEGACY_MOVED: '2027-02-30' })?.movedAt, null);
  assert.equal(legacy({ FLEETWRIGHT_LEGACY_MOVED: '2027-13-45' })?.movedAt, null);
  assert.equal(legacy({})?.movedAt, null);
});

test('M7: before T0 the legacy host answers as it always did, no header, no redirect, and the object is told nothing new', async () => {
  for (const setting of [{}, NOT_YET]) {
    const { send, reached } = await front(setting);
    const page = await send(LEGACY, '/me', { accept: 'text/html' });
    assert.notEqual(page.status, 308);
    const api = await send(LEGACY, '/api/hosts');
    assert.equal(api.status, 200);
    assert.equal(api.headers.get(MOVED_HEADER), null);
    for (const { header } of reached) {
      assert.equal(header.origin, `https://${LEGACY}`);
      assert.equal('via' in header, false);
    }
    assert.match(await (await send(LEGACY, '/install')).text(), /FLEETWRIGHT_COORDINATOR_URL='https:\/\/fleet\.thetech\.network'/);
  }
  // SINGLE MODE, every fork, with the date set anyway: no directory, no
  // header, nothing moved, the object told nothing, byte for byte as before.
  /** @type {(string|null)[]} */
  const told = [];
  const single = {
    ...SIGNIN, ...MOVED,
    FLEET: { idFromName: () => 'fleet', get: () => ({ fetch: async (/** @type {Request} */ req) => (told.push(req.headers.get(FLEET_HEADER)), new Response('{"ok":true}')) }) },
  };
  for (const [path, accept] of [['/me', 'text/html'], ['/api/hosts', '*/*']]) {
    const res = await worker.fetch(new Request(`https://${LEGACY}${path}`, { headers: { authorization: `Bearer ${DEVICE}`, accept } }), /** @type {any} */ (single));
    assert.notEqual(res.status, 308);
    assert.equal(res.headers.get(MOVED_HEADER), null);
  }
  // The page is the Worker's own; the API call reached the object, told nothing.
  assert.deepEqual(told, [null]);
});

test('after T0 a browser asking the old address for a page goes to the new one, and everything else is served there and says where', async () => {
  const { send, reached } = await front(MOVED);
  const page = await send(LEGACY, '/me?x=1', { accept: 'text/html,application/xhtml+xml' });
  assert.equal(page.status, 308);
  assert.equal(page.headers.get('location'), `${NEW}/me?x=1`);
  assert.equal(reached.length, 0, 'a page the old address redirects reached the object');

  // Not a page, or not a browser: served, with the new address beside it.
  for (const [path, accept] of [['/api/hosts', 'text/html'], ['/api/hosts', '*/*'], ['/me', 'application/json'], ['/oauth/authorize', 'text/html']]) {
    const res = await send(LEGACY, path, { accept });
    assert.notEqual(res.status, 308, `${path} (${accept}) was redirected`);
    assert.equal(res.headers.get(MOVED_HEADER), NEW, `${path} does not say where the fleet is`);
  }
  const told = reached.find((r) => r.path === '/api/hosts')?.header;
  assert.equal(told.via, 'legacy');
  assert.equal(told.origin, NEW, 'the object was told the old address is still its own');

  // The new address: nothing to say, and nobody came by the old one.
  reached.length = 0;
  const own = await send('bbb.fltwrt.com', '/api/hosts');
  assert.equal(own.headers.get(MOVED_HEADER), null);
  assert.deepEqual(Object.keys(reached[0].header).sort(), ['id', 'origin', 'slug']);
  assert.equal(reached[0].header.origin, NEW);
  // An install line from either address joins the new one.
  for (const host of [LEGACY, 'bbb.fltwrt.com']) assert.match(await (await send(host, '/install')).text(), /FLEETWRIGHT_COORDINATOR_URL='https:\/\/bbb\.fltwrt\.com'/);
});

test('after R the old address answers 410 to everything with where the fleet went, and the new one is untouched', async () => {
  const { send, reached } = await front(RETIRED);
  const api = await send(LEGACY, '/api/hosts');
  assert.equal(api.status, 410);
  assert.deepEqual(await api.json(), { ok: false, error: { code: 'moved' }, text: `This fleet moved to ${NEW}, and this address no longer answers.` });
  const page = await send(LEGACY, '/', { accept: 'text/html' });
  assert.equal(page.status, 410);
  assert.match(await page.text(), /This fleet moved to <a href="https:\/\/bbb\.fltwrt\.com">https:\/\/bbb\.fltwrt\.com<\/a>, and this address no longer answers\./);
  assert.equal((await send(LEGACY, '/host/connect?hostId=pi', { upgrade: 'websocket' })).status, 410);
  assert.equal((await send(LEGACY, '/healthz')).status, 410);
  assert.equal(reached.length, 0, 'a retired address reached the object');
  assert.equal((await send('bbb.fltwrt.com', '/api/hosts')).status, 200);
});

/**
 * The legacy fleet's object, with a minter that signs moves with a key of the
 * test's own the way the minting Worker does (worker/src/minter.js `/relocate`).
 *
 * @param {Record<string, string>} more
 * @param {{ refuse?: boolean }} [o]  a minter that refuses every move
 */
async function legacyObject(more = MOVED, { refuse = false } = {}) {
  const s = state();
  const minter = await generateKeyPair();
  /** `refuse` set later makes the minter refuse from then on. */
  const asked = { minter: 0, refuse: false };
  const MINTER = {
    fetch: async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
      asked.minter += 1;
      if (refuse || asked.refuse) return new Response(JSON.stringify({ ok: false, error: { code: 'not_signed' } }), { status: 503 });
      const ask = JSON.parse(String(init.body));
      const named = JSON.parse(String(/** @type {any} */ (init.headers)[FLEET_HEADER]));
      assert.equal(new URL(url).pathname, '/relocate');
      const move = { v: 1, fleet: named.id, from: ask.from, to: ask.to, notBefore: ask.notBefore, notAfter: ask.notAfter };
      return new Response(JSON.stringify({ ok: true, move, signature: await sign(minter.privateJwk, moveInput(/** @type {any} */ (move))) }));
    },
  };
  const f = new Fleet(/** @type {any} */ (s), /** @type {any} */ ({ ...TENANT_MODE, ...more, MINTER }));
  await settle();
  const admin = (await f.core.clients.issue('admin phone (admin@example.com)', { admin: true, email: 'admin@example.com' })).token;
  const ipad = (await f.core.clients.issue('ipad (admin@example.com)', { admin: true, email: 'admin@example.com' })).token;
  const member = (await f.core.clients.issue('a phone (m@example.com)', { admin: false, email: 'm@example.com' })).token;
  await f.core.clients.issue('an MCP client', { email: 'admin@example.com' });
  await f.core.hostIds.enrol({ hostId: 'pi', publicJwk: (await generateKeyPair()).publicJwk });
  const ID = 'aaaaaaaaaaaaaaaaaaaa';
  /** @param {string} path @param {{ token?: string, via?: 'legacy'|null }} [o] */
  const ask = async (path, { token = /** @type {string} */ (admin), via = null } = {}) => {
    const header = JSON.stringify({ id: ID, slug: 'bbb', origin: NEW, ...(via ? { via } : {}) });
    const res = await f.fetch(new Request(`https://${via ? LEGACY : 'bbb.fltwrt.com'}${path}`, { headers: { authorization: `Bearer ${token}`, [FLEET_HEADER]: header } }));
    return /** @type {any} */ (await res.json());
  };
  return { f, s, ask, asked, tokens: { admin, ipad, member }, minterKey: minter.publicJwk, ID };
}

test('M5: what still uses the old address is everything not seen at the new one since the move, the never-seen included', async () => {
  const { ask, tokens } = await legacyObject();
  // The admin's phone on the old address; the iPad only on the new.
  await ask('/api/hosts', { via: 'legacy' });
  await ask('/api/hosts', { token: tokens.ipad });
  // Read from the iPad, on the new address: reading it is using it.
  const list = await ask('/api/moving', { token: tokens.ipad });
  assert.equal(list.ok, true);
  assert.equal(list.moved, true);
  assert.equal(list.from, `https://${LEGACY}`);
  assert.equal(list.to, NEW);
  const names = list.devices.map((/** @type {any} */ d) => d.name);
  assert.ok(names.includes('admin phone (admin@example.com)'), 'a phone seen on the old address is not listed');
  assert.ok(!names.includes('ipad (admin@example.com)'), 'a device seen only on the new address is listed');
  const phone = list.devices.find((/** @type {any} */ d) => d.name.startsWith('admin phone'));
  assert.equal(typeof phone.lastLegacyAt, 'number');
  assert.equal(phone.seenSinceMove, false);
  // Never seen since the move: listed, and not called fine.
  const memberPhone = list.devices.find((/** @type {any} */ d) => d.email === 'm@example.com');
  assert.deepEqual({ lastLegacyAt: memberPhone.lastLegacyAt, seenSinceMove: memberPhone.seenSinceMove }, { lastLegacyAt: null, seenSinceMove: false });
  assert.deepEqual(list.mcp.map((/** @type {any} */ m) => m.name), ['an MCP client']);
  assert.deepEqual(list.hosts, [{ hostId: 'pi', protocol: null, lastLegacyAt: null, seenSinceMove: false, canMove: false, handEdit: handEdit(NEW) }]);
  assert.equal(
    list.hosts[0].handEdit,
    "sudo sed -i 's#^FLEETWRIGHT_COORDINATOR_URL=.*#FLEETWRIGHT_COORDINATOR_URL=https://bbb.fltwrt.com#' /etc/fleetwright-sidecar.env && sudo systemctl restart fleetwright-sidecar",
  );

  const refused = await ask('/api/moving', { token: tokens.member });
  assert.equal(refused.error?.code, 'not_admin');
  // Before T0, and on a fleet that is not the legacy one: nothing moved.
  assert.deepEqual(await (await legacyObject(NOT_YET)).ask('/api/moving'), { ok: true, moved: false });
});

test('GET /api/me on the old address carries the move the minter signed, and on the new address does not', async () => {
  const { ask, minterKey, ID } = await legacyObject();
  const there = await ask('/api/me', { via: 'legacy' });
  assert.ok(there.moved, 'the old address did not say the fleet moved');
  const checked = await checkMove({ move: there.moved.move, signature: there.moved.signature, pinnedKey: minterKey, fleetId: ID, current: `https://${LEGACY}` });
  assert.equal(checked.ok, true, /** @type {any} */ (checked).text);
  assert.equal(there.moved.move.to, NEW);
  assert.ok(there.moved.move.notAfter - there.moved.move.notBefore <= 30 * DAY);
  assert.equal(typeof there.moved.retiresAt, 'number');
  assert.equal((await ask('/api/me')).moved, undefined);
  assert.equal((await (await legacyObject(NOT_YET)).ask('/api/me', { via: 'legacy' })).moved, undefined);
});

test('a move in its last week is asked for again, and while the minter refuses the one kept is given until it ends', async (t) => {
  const { ask, asked } = await legacyObject();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = (await ask('/api/me', { via: 'legacy' })).moved;
  assert.ok(first, 'the old address did not say the fleet moved');
  assert.equal(asked.minter, 1);
  // Six days before it ends: due again, and the minter now refuses.
  asked.refuse = true;
  t.mock.timers.setTime(first.move.notAfter - 6 * DAY);
  const late = (await ask('/api/me', { via: 'legacy' })).moved;
  assert.equal(asked.minter, 2, 'a move in its last week was not asked for again');
  assert.deepEqual([late?.move, late?.signature], [first.move, first.signature], 'a refused refresh dropped a move that still holds');
  // Past its end it is not given at all: a phone would refuse it anyway.
  t.mock.timers.setTime(first.move.notAfter + 2 * 60_000);
  assert.equal((await ask('/api/me', { via: 'legacy' })).moved, undefined);
});

test('a minter that will not sign a move is asked once a minute, not on every /api/me', async () => {
  const { ask, asked } = await legacyObject(MOVED, { refuse: true });
  for (let i = 0; i < 3; i += 1) assert.equal((await ask('/api/me', { via: 'legacy' })).moved, undefined);
  assert.equal(asked.minter, 1);
});

test('an MCP client on the old address is pointed at it to sign in, and told where to add the fleet again', async () => {
  const { f, ask, tokens } = await legacyObject();
  const { token } = await f.core.issueClient({ email: 'admin@example.com', name: null }, 'an MCP client');
  /** @param {'legacy'|null} via @param {string} path @param {any} [body] */
  const mcp = async (via, path, body) => {
    const header = JSON.stringify({ id: 'aaaaaaaaaaaaaaaaaaaa', slug: 'bbb', origin: NEW, ...(via ? { via } : {}) });
    const res = await f.fetch(new Request(`https://${via ? LEGACY : 'bbb.fltwrt.com'}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', [FLEET_HEADER]: header },
      body: body ? JSON.stringify(body) : undefined,
    }));
    return /** @type {any} */ (await res.json());
  };
  assert.equal((await mcp('legacy', '/.well-known/oauth-protected-resource')).resource, `https://${LEGACY}/mcp`);
  assert.equal((await mcp(null, '/.well-known/oauth-protected-resource')).resource, `${NEW}/mcp`);
  const line = new RegExp(`This fleet has moved to ${re(NEW)}\\. Remove this MCP server and add ${re(`${NEW}/mcp`)}; ${re(`https://${LEGACY}`)} stops answering on \\d{1,2} [A-Z][a-z]+ \\d{4}\\.`);
  const init = await mcp('legacy', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.match(init.result.instructions, line);
  const call = await mcp('legacy', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } });
  assert.match(String(call.result.content.at(-1).text), line);
  const own = await mcp(null, '/mcp', { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} });
  assert.doesNotMatch(own.result.instructions, /has moved to/);
  // And it is written down as an MCP client that used the old address,
  // then the new one: so it is no longer listed.
  const list = await ask('/api/moving', { token: tokens.ipad });
  assert.equal(list.mcp.length, 1, 'the client that came by the new address is still listed');
  assert.equal(list.mcp[0].lastLegacyAt, null);
});

/** A coordinator with box-27 and box-28 connected, answering every intent, and the move hook as the object sets it. */
async function relocating() {
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: { info() {}, warn() {}, error() {}, debug() {} } });
  /** @type {any[]} */
  const sent = [];
  for (const [id, protocol] of /** @type {const} */ ([['box-27', 27], ['box-28', 28], ['box-new', 28]])) {
    core.hostConnected(id, (/** @type {any} */ msg) => {
      if (msg.kind !== 'intent') return;
      sent.push({ host: id, ...msg });
      queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ok: true, text: 'Moving.' }));
    });
    await core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'health', hostId: id, health: { hostId: id, protocol, labels: [], maxSessions: 1, running: 0, free: 1, resumable: [], sessions: [], loggedIn: true, hub: { reachable: true } } });
  }
  const signed = { move: { v: 1, fleet: 'aaaaaaaaaaaaaaaaaaaa', from: `https://${LEGACY}`, to: NEW, notBefore: 1, notAfter: 2 }, signature: 'x'.repeat(86) };
  const moving = {
    state: () => ({ from: `https://${LEGACY}`, to: NEW, since: Date.now() - DAY, retiresAt: Date.now() + 60 * DAY }),
    hostOn: (/** @type {string} */ h) => (h === 'box-new' ? /** @type {const} */ ('canonical') : /** @type {const} */ ('legacy')),
    signed: async () => signed,
  };
  /** @param {string} host @param {any} [requester] @param {any} [params] */
  const ask = (host, requester = { email: 'admin@example.com', admin: true }, params = {}) =>
    core.dispatch({ verb: 'relocate', params, preferHost: host, actor: requester?.email, requester });
  return { core, sent, moving, signed, ask };
}

test('M6: relocate moves one machine at 28 with the minter\'s move, and is refused by name everywhere else', async () => {
  const { core, sent, moving, signed, ask } = await relocating();
  // The Node coordinator and every other fleet: nothing has moved.
  assert.deepEqual(await ask('box-28'), { ok: false, error: { code: 'not_moved' }, text: 'This fleet has not moved, so there is nowhere to move its machines to.' });
  core.moving = moving;
  assert.deepEqual(await ask('box-28', { email: 'm@example.com', admin: false }), { ok: false, error: { code: 'not_admin' }, text: "Moving machines is for this fleet's admins." });
  assert.deepEqual(await ask('box-new'), { ok: false, error: { code: 'already_moved' }, text: `box-new already uses ${NEW}.` });
  const old = await ask('box-27');
  assert.equal(old.error?.code, 'needs_protocol');
  assert.equal(old.text, `box-27 speaks protocol 27; moving it by itself needs 28. Change its address on the machine: ${handEdit(NEW)}`);
  // One that has not said is not called older (C-5).
  assert.equal(RELOCATE_WORDS.needsProtocol('box-quiet', null, NEW), `box-quiet has not said which protocol it speaks, and moving it by itself needs 28. Change its address on the machine: ${handEdit(NEW)}`);
  assert.equal(sent.length, 0, 'a refused relocate reached a box');

  // A caller's own move is replaced by the minter's.
  const moved = await ask('box-28', undefined, { move: JSON.stringify({ move: { ...signed.move, to: 'https://evil.fltwrt.com' }, signature: signed.signature }) });
  assert.equal(moved.ok, true, moved.text);
  assert.deepEqual(sent.map((m) => m.host), ['box-28']);
  assert.deepEqual(JSON.parse(sent[0].params.move), signed);
});

test('a full seen row still fits in one Durable Object value', () => {
  const seen = new MovingSeen();
  const since = Date.now();
  for (let i = 0; i < MAX_SEEN_HOSTS + 50; i++) seen.note('host', `host-${'x'.repeat(50)}-${i}`, 'legacy', since, since + i, false);
  for (let i = 0; i < MAX_SEEN_CLIENTS + 50; i++) {
    seen.note('client', i.toString(16).padStart(12, '0'), 'legacy', since, since + i, true);
    seen.note('client', i.toString(16).padStart(12, '0'), 'canonical', since, since + i, true);
  }
  assert.equal(seen.hosts.size, MAX_SEEN_HOSTS);
  assert.equal(seen.clients.size, MAX_SEEN_CLIENTS);
  const bytes = new TextEncoder().encode(JSON.stringify(seen.serialise())).length;
  assert.ok(bytes < 128 * 1024, `a full seen row is ${bytes} bytes`);
  // And a move set again for another day starts the list again.
  seen.note('host', 'pi', 'legacy', since + 1, since + 2);
  assert.deepEqual([...seen.hosts.keys()], ['pi']);
});

test('two weeks before the old address retires, the admins are told what still uses it, once a week', async () => {
  // T0 eighty days ago: R in ten days.
  const { f, ask } = await legacyObject({ FLEETWRIGHT_LEGACY_MOVED: day(Date.now() - 80 * DAY) });
  // The object learns which fleet it is from the Worker's first request.
  await ask('/api/me', { via: 'legacy' });
  await f.alarm();
  const told = f.core.events.filter((/** @type {any} */ e) => e.event === 'fleet.moving');
  assert.equal(told.length, 1);
  assert.match(told[0].text, /^fleet\.thetech\.network stops answering on \d{1,2} [A-Z][a-z]+ \d{4}\. 1 machine and 3 sign-ins still use it\.$/);
  await f.alarm();
  assert.equal(f.core.events.filter((/** @type {any} */ e) => e.event === 'fleet.moving').length, 1, 'told twice in one week');
  // Not before the two weeks.
  const early = await legacyObject();
  await early.ask('/api/me', { via: 'legacy' });
  await early.f.alarm();
  assert.equal(early.f.core.events.filter((/** @type {any} */ e) => e.event === 'fleet.moving').length, 0);
});
