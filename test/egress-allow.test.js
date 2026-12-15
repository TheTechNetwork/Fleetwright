// A site allowed from a phone (protocol 31, docs/egress.md "Allowing a site
// from the phone"), on the box: what the hub keeps and decides
// (src/core/egress-allowed.js), the command the sidecar builds, the one rule
// the sidecar holds every box to whatever its mode (signed by the person
// asking, never delegated), what health carries and to which coordinator,
// and the notice of a site refused becoming an event once.
//
//   node --test test/egress-allow.test.js
//
// What reaches the proxy lists is test/egress.test.js; the record of sites
// reached and its notices test/egress-seen.test.js; the coordinator's half
// test/egress-coordinator.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { allowedReport, changeAllowed, changeLan, forgetAllowed, lanReport, readAllowed, readLan } from '../src/core/egress-allowed.js';
import { ownerTag } from '../src/core/accounts.js';
import { dispatch } from '../src/adapters/commands.js';
import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { SessionWatcher } from '../src/fleet/host/watcher.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { EGRESS_ALLOW_PROTOCOL, EGRESS_LAN_PROTOCOL, MACHINE_ALLOWED_MAX, PERSON_ALLOWED_MAX } from '../src/fleet/protocol/egress.js';
import { startStubHub } from './helpers/stub-hub.js';

const ELI = 'eli@example.com';
const SAM = 'sam@example.com';

/** A state directory on a box whose sessions go through a proxy. @param {import('node:test').TestContext} t @param {Record<string, unknown>} [patch] */
function box(t, patch = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'egress-allow-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  return /** @type {any} */ ({ stateDir, sandboxEgress: 'allowlist', sandboxEgressAllow: ['own.example.com'], sandboxEgressAllowHttp: ['deb.debian.org'], ...patch });
}

/** @param {any} cfg @param {Record<string, unknown>} asked */
const change = (cfg, asked) => changeAllowed(cfg, { site: 'pypi.org', kind: 'https', scope: 'me', op: 'add', email: ELI, ...asked });

test('a site is allowed for you or for everybody, by kind, once, and taken off again, each said as it is', async (t) => {
  const cfg = box(t);
  const mine = await change(cfg, {});
  assert.deepEqual(mine, { ok: true, changed: true, tag: ownerTag(ELI), text: 'Allowed pypi.org for your sessions on this machine. Sessions already running reach it within a few seconds.' });
  assert.equal((await change(cfg, {})).text, 'pypi.org was already allowed for your sessions here.');
  const everybody = await change(cfg, { site: 'example.org', kind: 'http', scope: 'machine' });
  assert.equal(everybody.ok && everybody.tag, null);
  assert.equal(everybody.text, 'Allowed example.org over plain HTTP for everybody’s sessions on this machine. Sessions already running reach it within a few seconds.');
  assert.deepEqual(readAllowed(cfg, ownerTag(ELI)), { https: ['pypi.org'], http: [] });
  assert.deepEqual(readAllowed(cfg, null), { https: [], http: ['example.org'] });
  // Sam's own is Sam's: Eli's is not on it, and the report names each by tag.
  await change(cfg, { site: 'sam.example.com', email: SAM });
  assert.deepEqual(allowedReport(cfg), {
    machine: { https: [], http: ['example.org'] },
    people: [ownerTag(ELI), ownerTag(SAM)].sort().map((tag) => ({ owner: `person.${tag}`, https: tag === ownerTag(ELI) ? ['pypi.org'] : ['sam.example.com'], http: [], more: 0 })),
  });

  // Taken off, with what still lets it through said.
  await change(cfg, { site: 'both.example.com', scope: 'machine' });
  await change(cfg, { site: 'both.example.com' });
  assert.equal((await change(cfg, { site: 'both.example.com', op: 'remove' })).text,
    'both.example.com is no longer allowed for your sessions here. It is still allowed for everybody’s sessions here, so a connection to it stays open.');
  assert.equal((await change(cfg, { op: 'remove' })).text, 'pypi.org is no longer allowed for your sessions here, and a connection to it that was open is closed.');
  assert.equal((await change(cfg, { op: 'remove' })).text, 'pypi.org was not allowed for your sessions here, so nothing was changed.');

  // Each record the service account's alone, written whole: nothing half-made beside it.
  assert.equal(statSync(path.join(cfg.stateDir, 'egress', 'machine-allowed.json')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI), 'allowed.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.join(cfg.stateDir, 'egress')).filter((f) => f.startsWith('.')), []);
  // And a person forgotten takes their own with them, and nobody else's.
  assert.equal(forgetAllowed(cfg, ELI), true);
  assert.equal(existsSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI), 'allowed.json')), false);
  assert.deepEqual(readAllowed(cfg, ownerTag(SAM)), { https: ['sam.example.com'], http: [] });
});

test('what is allowed anyway is not a phone’s to add or take off, a full list says so, and nothing is written on a refusal', async (t) => {
  const cfg = box(t);
  // Claude's own, every limited machine's, and this machine's settings.
  assert.equal((await change(cfg, { site: 'api.anthropic.com' })).text, 'api.anthropic.com is already allowed always, because Claude needs it, so nothing was changed.');
  assert.equal((await change(cfg, { site: 'github.com', scope: 'machine' })).text, 'github.com is already allowed on every machine that limits sessions, so nothing was changed.');
  const off = await change(cfg, { site: 'own.example.com', op: 'remove' });
  assert.deepEqual(off, { ok: false, code: 'egress_always', text: 'own.example.com is allowed in this machine’s own settings, and that is not taken off from a phone. Nothing was changed.' });
  assert.equal((await change(cfg, { site: 'deb.debian.org', kind: 'http', op: 'remove', scope: 'machine' })).ok, false);
  assert.equal(existsSync(path.join(cfg.stateDir, 'egress')), false, 'none of those wrote anything');

  for (let i = 0; i < PERSON_ALLOWED_MAX; i++) assert.equal((await change(cfg, { site: `s${i}.example.com` })).ok, true);
  const full = await change(cfg, { site: 'one-more.example.com' });
  assert.equal(full.ok === false && full.code, 'egress_full');
  assert.match(full.text, new RegExp(`^This machine already allows ${PERSON_ALLOWED_MAX} sites for your sessions from a phone\\. Stop allowing one of them first\\. Nothing was changed\\.$`));
  assert.ok(MACHINE_ALLOWED_MAX > PERSON_ALLOWED_MAX);
});

test('an address, nobody, a machine that limits nothing, or a record that cannot be read: refused in words, and nothing written over', async (t) => {
  const cfg = box(t);
  for (const site of ['93.184.215.14', '::1', 'localhost', 'EXAMPLE.COM/path']) {
    const r = await change(cfg, { site });
    assert.equal(r.ok === false && r.code, 'bad_params', site);
  }
  assert.equal(/** @type {any} */ (await change(cfg, { email: null })).code, 'not_signed_in');
  assert.equal(/** @type {any} */ (await change(box(t, { sandboxEgress: 'open' }), {})).code, 'egress_open');
  mkdirSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI)), { recursive: true });
  writeFileSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI), 'allowed.json'), '{ not json');
  const unreadable = await change(cfg, {});
  assert.equal(unreadable.ok === false && unreadable.code, 'egress_unreadable');
  assert.equal(readFileSync(path.join(cfg.stateDir, 'egress', ownerTag(ELI), 'allowed.json'), 'utf8'), '{ not json', 'not written over');
  // Cannot tell is said as null, never as nothing allowed: the machine's own record.
  writeFileSync(path.join(cfg.stateDir, 'egress', 'machine-allowed.json'), '[]');
  assert.equal(allowedReport(cfg), null);
  assert.equal(allowedReport(box(t, { sandboxEgress: 'open' })), null, 'and a machine with no proxy has nothing to say');
});

test('/egressallow asks the person’s running proxies to read the change, and says when one could not', async (t) => {
  const cfg = box(t);
  /** @type {Array<string|null>} */
  const applied = [];
  let failed = /** @type {string[]} */ ([]);
  const ctx = /** @type {any} */ ({
    cfg, actor: `fleet:${ELI}`, via: 'fleet',
    sessions: { egressAllowedChanged: async (/** @type {string|null} */ tag) => { applied.push(tag); return { applied: 1, failed }; } },
  });
  const r = await dispatch(ctx, '/egressallow --site=pypi.org --kind=https --scope=me --op=add');
  assert.deepEqual([r.ok, applied], [true, [ownerTag(ELI)]]);
  assert.equal((await dispatch(ctx, '/egressallow --site=pypi.org --kind=https --scope=me --op=add')).ok, true);
  assert.deepEqual(applied, [ownerTag(ELI)], 'nothing changed, nothing asked of a proxy');
  failed = ['the egress proxy for agent-egress-x did not stay up: exited'];
  const half = await dispatch(ctx, '/egressallow --site=example.org --kind=https --scope=machine --op=add');
  assert.equal(half.ok, false);
  assert.equal(/** @type {any} */ (half).code, 'egress_not_applied');
  assert.equal(half.text, 'Allowed example.org for everybody’s sessions on this machine. It is written down, and reaches running sessions when their proxy can read it: the egress proxy for agent-egress-x did not stay up: exited');
  assert.deepEqual(applied.at(-1), null, 'everybody’s');
});

// ── The sidecar ─────────────────────────────────────────────────────────────

let seq = 0;
/** @param {Record<string, unknown>} params @param {string} [actor] */
const allow = (params = {}, actor = ELI) => ({
  v: PROTOCOL_VERSION, kind: 'intent', id: `idem-allow-${String(++seq).padStart(4, '0')}`, verb: 'egressallow',
  params: { site: 'pypi.org', kind: 'https', scope: 'me', op: 'add', ...params }, actor, issuedAt: Date.now(),
});

/**
 * A sidecar on a stub hub, whose signature check says `verdict`, that takes
 * unsigned work (FLEETWRIGHT_REQUIRE_SIGNED off, the default), and whose
 * coordinator speaks `speaks`.
 * @param {import('node:test').TestContext} t
 * @param {{ verdict?: string|null, facts?: Record<string, unknown>, pins?: string[], speaks?: number }} [opts]
 */
async function sidecarOn(t, { verdict = 'signed', facts = {}, pins, speaks = PROTOCOL_VERSION } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'egress-allow-sidecar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (pins) writeFileSync(path.join(dir, 'pinned-admins.json'), `${JSON.stringify({ admins: pins, left: [] })}\n`);
  const stub = await startStubHub({ facts });
  t.after(() => stub.close());
  /** @type {any[]} */
  const sent = [];
  const say = { verdict };
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev', onMessage() {}, send: (/** @type {any} */ m) => sent.push(m), start: async () => true, stop: async () => true }),
    hostId: 'ops-box',
    healthIntervalMs: 0,
    watch: false,
    xoStateDir: dir,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  sidecar.intentKeys = /** @type {any} */ ({
    check: async () => ({ verdict: say.verdict }),
    isSigner: () => true, problem: null, directory: new Set([ELI, SAM]), current: new Set([ELI, SAM]),
    report: () => ({ keys: 1, keysAt: null, checked: {} }),
  });
  sidecar.coordinatorSpeaks = speaks;
  return { sidecar, stub, say, sent };
}

test('a box takes a site allowed only as its person signed it, whatever its mode, and builds one line from it', async (t) => {
  const { sidecar, stub, say } = await sidecarOn(t, { verdict: 'unsigned' });
  // This box takes other work unsigned: a stop goes through on the fleet's word.
  assert.equal((await sidecar.handle({ ...allow(), verb: 'stop', params: { name: 'x1' } })).ok, true);
  for (const [verdict, words] of /** @type {Array<[string|null, RegExp]>} */ ([
    ['unsigned', /and this one was not \(unsigned\)\. Nothing was changed\.$/],
    ['delegated', /a delegation does not carry it\. Nothing was changed\.$/],
    ['bad-signature', /this one was not \(bad-signature\)/],
    [null, /cannot check anybody’s signature right now/],
  ])) {
    say.verdict = verdict;
    const r = await sidecar.handle(allow());
    assert.equal(r.ok, false, String(verdict));
    assert.equal(r.error?.code, 'signature_required');
    assert.match(r.text, words);
  }
  assert.deepEqual(stub.commands, ['/stop x1'], 'none of those reached the hub');
  say.verdict = 'signed';
  assert.equal((await sidecar.handle(allow({ kind: 'http', scope: 'machine', op: 'remove' }))).ok, true);
  assert.deepEqual(stub.commands.at(-1), '/egressallow --site=pypi.org --kind=http --scope=machine --op=remove');
});

test('for everybody, a box that pins its admins takes it from one of them alone; for yourself, from anybody it runs sessions for', async (t) => {
  const { sidecar, stub } = await sidecarOn(t, { pins: [SAM] });
  const notPinned = await sidecar.handle(allow({ scope: 'machine' }, ELI));
  assert.equal(notPinned.ok, false);
  assert.equal(notPinned.error?.code, 'pinned_admins');
  assert.equal((await sidecar.handle(allow({ scope: 'me' }, ELI))).ok, true);
  assert.equal((await sidecar.handle(allow({ scope: 'machine' }, SAM))).ok, true);
  assert.deepEqual(stub.commands, [
    '/egressallow --site=pypi.org --kind=https --scope=me --op=add',
    '/egressallow --site=pypi.org --kind=https --scope=machine --op=add',
  ]);
});

test('what a phone allowed goes in health only to a coordinator on 31, and a site refused only as an event to one', async (t) => {
  const egressAllowed = { machine: { https: ['pypi.org'], http: [] }, people: [] };
  const egressBlocked = [{ name: 's1', site: 'secret-subdomain.example.com', kind: 'https', at: 1, more: 0 }];
  const now = await sidecarOn(t, { facts: { egressAllowed, egressBlocked } });
  const health = await now.sidecar.health();
  assert.deepEqual(health.egressAllowed, egressAllowed);
  assert.doesNotMatch(JSON.stringify(health), /secret-subdomain/, 'the notices are the watcher’s alone, never health');
  const before = await sidecarOn(t, { facts: { egressAllowed }, speaks: EGRESS_ALLOW_PROTOCOL - 1 });
  assert.equal('egressAllowed' in (await before.sidecar.health()), false);
  // A site refused, said as an event: to a coordinator on 31, and to an older one not at all.
  const event = { event: 'session.egress-blocked', name: 's1', site: 'secret-subdomain.example.com', siteKind: 'https', text: 'was refused a site' };
  before.sidecar.emitEvent(event);
  assert.deepEqual(before.sent, []);
  now.sidecar.emitEvent(event);
  assert.equal(now.sent.length, 1);
});

test('a notice of a site refused is said once, as an event with the site beside the words and never in them', async () => {
  /** @type {any[]} */
  const fired = [];
  let state = /** @type {any} */ ({ sessions: [], egressBlocked: [{ name: 's1', site: 'old.example.com', kind: 'https', at: 1, more: 0 }] });
  const watcher = new SessionWatcher({ hub: /** @type {any} */ ({ state: async () => state }), emit: (/** @type {any} */ e) => fired.push(e), logger: /** @type {any} */ ({ info() {}, warn() {}, debug() {}, error() {} }) });
  await watcher.tick();
  assert.deepEqual(fired, [], 'what is there at the first look is not news');
  state = { sessions: [], egressBlocked: [{ name: 's1', site: 'old.example.com', kind: 'https', at: 1, more: 0 }, { name: 's2', site: 'new.example.com', kind: 'http', at: 2, more: 3 }] };
  await watcher.tick();
  await watcher.tick();
  assert.deepEqual(fired, [{ event: 'session.egress-blocked', name: 's2', site: 'new.example.com', siteKind: 'http', more: 3, text: 'was refused a site that is not on the list of sites it may reach' }]);
});

// ── The machine's own network (protocol 33) ───────────────────────────────
//
// One switch a box, off until whoever runs it turns it on: kept by the hub
// (egress-allowed.js), taken by the sidecar only signed by them whatever the
// box's mode, from a pinned admin where it pins them, and said back in health
// only to a coordinator on 33. What reaches the proxies is
// test/egress.test.js; the proxy's own rule test/egress-proxy.test.js.

test('the machine’s own network is off until turned on, each change said as it is and written whole, and refused where it cannot be', async (t) => {
  const cfg = box(t);
  assert.deepEqual([readLan(cfg), lanReport(cfg)], [false, false], 'no record is off, as every box starts');
  assert.deepEqual(await changeLan(cfg, { to: 'off' }), { ok: true, changed: false, text: 'Sessions here were already kept off this machine’s own network.' });
  const on = await changeLan(cfg, { to: 'on' });
  assert.equal(on.ok && on.changed, true);
  assert.match(on.text, /^Sessions on this machine may now reach its own network: its LAN, carrier-grade NAT and Tailscale addresses, and IPv6 unique local addresses\./);
  assert.deepEqual([readLan(cfg), lanReport(cfg)], [true, true]);
  assert.equal(statSync(path.join(cfg.stateDir, 'egress', 'machine-lan.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.join(cfg.stateDir, 'egress')).filter((f) => f.startsWith('.')), [], 'nothing half-made beside it');
  assert.equal((await changeLan(cfg, { to: 'off' })).text, 'Sessions on this machine are kept off its own network again, and a connection to it that was open is closed.');
  assert.equal((await changeLan(cfg, { to: 'maybe' })).ok, false);
  // A record that cannot be read: off for the proxies, cannot tell for a phone, never written over.
  writeFileSync(path.join(cfg.stateDir, 'egress', 'machine-lan.json'), 'not json');
  const unread = await changeLan(cfg, { to: 'on' });
  assert.deepEqual([unread.ok, /** @type {any} */ (unread).code, readLan(cfg), lanReport(cfg)], [false, 'egress_unreadable', null, null]);
  assert.equal(readFileSync(path.join(cfg.stateDir, 'egress', 'machine-lan.json'), 'utf8'), 'not json');
  // A box with no proxy has nothing that keeps its sessions off anything.
  const open = box(t, { sandboxEgress: 'open' });
  assert.equal(/** @type {any} */ (await changeLan(open, { to: 'on' })).code, 'egress_open');
  assert.equal(lanReport(open), null);
});

test('/egresslan asks every person’s running proxy to read it again, and says when one could not', async (t) => {
  const cfg = box(t);
  /** @type {Array<string|null>} */
  const applied = [];
  let failed = /** @type {string[]} */ ([]);
  const ctx = /** @type {any} */ ({
    cfg, actor: `fleet:${ELI}`, via: 'fleet',
    sessions: { egressAllowedChanged: async (/** @type {string|null} */ tag) => { applied.push(tag); return { applied: 2, failed }; } },
  });
  assert.equal((await dispatch(ctx, '/egresslan --to=on')).ok, true);
  assert.deepEqual(applied, [null], 'everybody’s');
  assert.equal((await dispatch(ctx, '/egresslan --to=on')).ok, true);
  assert.deepEqual(applied, [null], 'nothing changed, nothing asked of a proxy');
  failed = ['the egress proxy for agent-egress-x did not stay up: exited'];
  const half = await dispatch(ctx, '/egresslan --to=off');
  assert.deepEqual([half.ok, /** @type {any} */ (half).code], [false, 'egress_not_applied']);
  assert.equal(half.text, 'Sessions on this machine are kept off its own network again. It is written down, and reaches running sessions when their proxy can read it: the egress proxy for agent-egress-x did not stay up: exited');
});

/** @param {'on'|'off'} to @param {string} [actor] */
const lan = (to = 'on', actor = ELI) => ({
  v: PROTOCOL_VERSION, kind: 'intent', id: `idem-lan-${String(++seq).padStart(4, '0')}`, verb: 'egresslan', params: { to }, actor, issuedAt: Date.now(),
});

test('a box lets its sessions reach its own network only as whoever runs it signed that, whatever its mode, and from a pinned admin alone where it pins them', async (t) => {
  const { sidecar, stub, say } = await sidecarOn(t, { verdict: 'unsigned' });
  assert.equal((await sidecar.handle({ ...lan(), verb: 'stop', params: { name: 'x1' } })).ok, true, 'this box takes other work unsigned');
  for (const [verdict, words] of /** @type {Array<[string|null, RegExp]>} */ ([
    ['unsigned', /takes a change to whether its sessions may reach its own network only signed by whoever runs it, on their phone, for this request, and this one was not \(unsigned\)\. Nothing was changed\.$/],
    ['delegated', /a delegation does not carry it\. Nothing was changed\.$/],
    [null, /cannot check anybody’s signature right now/],
  ])) {
    say.verdict = verdict;
    const r = await sidecar.handle(lan());
    assert.deepEqual([r.ok, r.error?.code], [false, 'signature_required'], String(verdict));
    assert.match(r.text, words);
  }
  assert.deepEqual(stub.commands, ['/stop x1'], 'none of those reached the hub');
  say.verdict = 'signed';
  assert.equal((await sidecar.handle(lan('off'))).ok, true);
  assert.equal(stub.commands.at(-1), '/egresslan --to=off');

  const pinned = await sidecarOn(t, { pins: [SAM] });
  const notPinned = await pinned.sidecar.handle(lan('on', ELI));
  assert.deepEqual([notPinned.ok, notPinned.error?.code], [false, 'pinned_admins']);
  assert.equal((await pinned.sidecar.handle(lan('on', SAM))).ok, true);
  assert.deepEqual(pinned.stub.commands, ['/egresslan --to=on']);
});

test('the switch goes in health only to a coordinator on 33, and a site refused for it is never said to one before', async (t) => {
  const now = await sidecarOn(t, { facts: { egressLan: false } });
  assert.equal((await now.sidecar.health()).egressLan, false);
  const before = await sidecarOn(t, { facts: { egressLan: false }, speaks: EGRESS_LAN_PROTOCOL - 1 });
  assert.equal('egressLan' in (await before.sidecar.health()), false);
  const odd = await sidecarOn(t, { facts: { egressLan: 'off' } });
  assert.equal((await odd.sidecar.health()).egressLan, null, 'a word that is not a boolean is cannot tell');
  // Refused for the machine's own network: only to a coordinator that will
  // say it as that. One on 31 or 32 would say "not on the list" of a site that is.
  const event = { event: 'session.egress-blocked', name: 's1', site: 'nas.example.com', siteKind: 'https', siteWhy: 'lan', text: 'was refused a site on this machine’s own network, which its sessions may not reach' };
  before.sidecar.emitEvent(event);
  before.sidecar.emitEvent({ ...event, siteWhy: undefined, site: 'listed-not.example.com' });
  assert.deepEqual(before.sent.map((m) => m.site), ['listed-not.example.com']);
  now.sidecar.emitEvent(event);
  assert.deepEqual(now.sent.map((m) => [m.site, m.siteWhy]), [['nas.example.com', 'lan']]);
});

test('a notice of a site refused for this machine’s own network is said as that, never in the list’s words', async () => {
  /** @type {any[]} */
  const fired = [];
  let state = /** @type {any} */ ({ sessions: [], egressBlocked: [] });
  const watcher = new SessionWatcher({ hub: /** @type {any} */ ({ state: async () => state }), emit: (/** @type {any} */ e) => fired.push(e), logger: /** @type {any} */ ({ info() {}, warn() {}, debug() {}, error() {} }) });
  await watcher.tick();
  state = { sessions: [], egressBlocked: [{ name: 's1', site: 'nas.example.com', kind: 'https', why: 'lan', at: 5, more: 0 }] };
  await watcher.tick();
  assert.deepEqual(fired, [{ event: 'session.egress-blocked', name: 's1', site: 'nas.example.com', siteKind: 'https', siteWhy: 'lan', text: 'was refused a site on this machine’s own network, which its sessions may not reach' }]);
});
