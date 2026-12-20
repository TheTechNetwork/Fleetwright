// What a machine says its sessions can reach on the internet, in the
// coordinator (protocol/egress.js): carried to the phones as the box said it
// when it is one of its words, null when it is not, and null when the box
// said nothing, for the machine and for each of its sessions.
//
//   node --test test/egress-coordinator.test.js
//
// Null is Unknown on both phones, and never open (C-5). iOS decodes these
// strictly, so a word outside the list, or a number, reaching a phone would
// blank the machine's whole page; and absent read as anything but null would
// let a phone say a machine is open that has said nothing at all. The box's
// half, working the mode out and reporting it, is test/egress-config.test.js
// and test/sidecar.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { admit } from './helpers/enrolled-hosts.js';
import { personOwner } from '../src/fleet/coordinator/owner-tag.js';
import { operatorView } from '../src/fleet/coordinator/operator.js';
import { EGRESS_SEEN_PROTOCOL, EGRESS_ALLOW_PROTOCOL, EGRESS_LAN_PROTOCOL, PERSON_ALLOWED_MAX } from '../src/fleet/protocol/egress.js';
import { delegationShape, grantShape, takenOnlySigned } from '../src/fleet/protocol/intent-signature.js';
import { APP_ONLY } from '../src/mcp/tools.js';
import { envelopeFor } from '../src/fleet/push.js';

const eli = { email: 'eli@example.com', admin: true };

/**
 * One box per entry, each reporting what it is given beside an ordinary
 * report, and answering a start with the session it made.
 *
 * @param {Record<string, Record<string, unknown>>} boxes
 */
function fleet(boxes) {
  const core = new CoordinatorCore({});
  for (const [hostId, said] of Object.entries(boxes)) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, {
      hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true,
      loggedIn: true, claudeAccounts: 1, sessions: [], ...said,
    });
  }
  core.send = /** @type {any} */ (async () => ({ ok: true, text: 'Started s-new', sessions: [{ name: 's-new', status: 'running', egress: 'allowlist' }] }));
  const health = (/** @type {string} */ hostId) => core.snapshot(eli).hosts.find((/** @type {any} */ h) => h.hostId === hostId)?.health;
  /** @param {any} h */
  const facts = (h) => [h.egress, h.egressSource, h.egressWhy];
  /** @param {any} h */
  const sessions = (h) => Object.fromEntries(h.sessions.map((/** @type {any} */ s) => [s.name, s.egress]));
  return { core, health, facts, sessions };
}

test('a machine’s internet facts reach the phones in their words, as null when not one, and as null when it said nothing', () => {
  const { health, facts } = fleet({
    limited: { egress: 'allowlist', egressSource: 'env', egressWhy: null },
    docker: { egress: 'open', egressSource: 'default', egressWhy: 'docker' },
    direct: { egress: 'none', egressSource: 'default', egressWhy: null },
    // A word from the plan that is not one, a number, and an object.
    odd: { egress: 'list', egressSource: 3, egressWhy: { why: 'args' } },
    // A box from before the report: Unknown, not open.
    old: {},
  });
  assert.deepEqual(facts(health('limited')), ['allowlist', 'env', null]);
  assert.deepEqual(facts(health('docker')), ['open', 'default', 'docker']);
  assert.deepEqual(facts(health('direct')), ['none', 'default', null]);
  assert.deepEqual(facts(health('odd')), [null, null, null]);
  assert.deepEqual(facts(health('old')), [null, null, null]);
});

test('each session’s internet reaches the phones the same way, and a session just started says it before the next report', async () => {
  const { core, health, sessions } = fleet({
    box: {
      egress: 'allowlist',
      sessions: [
        { name: 's-limited', status: 'running', egress: 'allowlist' },
        // Started before the machine was limited, and kept what it started with.
        { name: 's-open', status: 'running', egress: 'open' },
        { name: 's-odd', status: 'running', egress: 7 },
        { name: 's-old', status: 'running' },
      ],
    },
  });
  assert.deepEqual(sessions(health('box')), { 's-limited': 'allowlist', 's-open': 'open', 's-odd': null, 's-old': null });

  // The start's reply carries the record, and is believed until the next frame.
  const started = await core.dispatch({ verb: 'start', params: { task: 'x' }, actor: eli.email, requester: eli, preferHost: 'box' });
  assert.equal(started.ok, true, started.text);
  assert.equal(sessions(health('box'))['s-new'], 'allowlist');
});

// ── The sites a machine's sessions reached (protocol 30, egressSeen) ─────────
//
// A hostname is what a person's session asked for, and a session can leak a
// secret through one in a subdomain. So a person is shown their own entry and
// only from a box that may act for them, whoever administers the box is shown
// every entry with the address beside it, nobody else is shown any, and the
// operator's view and the events ring carry none of it (core.js egressSeenBy,
// operator.js operatorView). And the coordinator keeps it only from a box
// that says it speaks 30, held to its shape (protocol/egress.js seenShape).


const alice = { email: 'alice@example.com' };
const bob = { email: 'bob@example.com' };
const T = 1_765_800_000_000;

/** A site as a box reports one. @param {string} host @param {Record<string, unknown>} [more] */
const site = (host, more = {}) => ({ host, port: 443, kind: 'connect', first: T, last: T + 5, n: 3, refused: 0, lastRefused: null, why: null, would: null, allowedBy: 'default', sessions: ['s1'], ...more });

/** A report naming alice, bob and the box's own sessions, each with one site of their own. */
const report = () => ({
  recording: true,
  readAt: T + 60_000,
  people: [
    { owner: personOwner(alice.email), since: T, overflow: 0, more: 0, sites: [site('alice-secret.example.com', { allowedBy: null, refused: 2, lastRefused: T + 5, why: 'unlisted' })] },
    { owner: personOwner(bob.email), since: T, overflow: 0, more: 0, sites: [site('bob-only.example.com')] },
    { owner: 'box', since: T, overflow: 0, more: 0, sites: [site('deb.debian.org', { port: 80, kind: 'http', allowedBy: 'env' })] },
  ],
});

/** Two boxes: the fleet's own, which acts for anybody, and one bob enrolled for himself. */
async function seenFleet(/** @type {Record<string, unknown>} */ over = {}) {
  const core = new CoordinatorCore({});
  core.invites.add(alice.email, { invitedBy: eli.email });
  core.invites.add(bob.email, { invitedBy: eli.email });
  const base = { hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true, loggedIn: true, claudeAccounts: 1, sessions: [], egress: 'observe' };
  core.registry.connect('ops', () => {});
  core.registry.recordHealth('ops', { ...base, egressSeen: report(), ...over });
  await admit(core, 'bobs', { enrolledBy: bob.email });
  core.registry.recordHealth('bobs', { ...base, egressSeen: report(), ...over });
  /** What `who` sees of `hostId`'s egressSeen. @param {any} who @param {string} hostId */
  const seen = (who, hostId) => core.snapshot(who).hosts.find((/** @type {any} */ h) => h.hostId === hostId)?.health?.egressSeen;
  /** The hosts each entry is for, as `who` sees them. @param {any} who @param {string} hostId */
  const hosts = (who, hostId) => seen(who, hostId)?.people.map((/** @type {any} */ p) => p.sites.map((/** @type {any} */ s) => s.host)).flat();
  return { core, seen, hosts };
}

test('a person sees their own sites, only from a box that may act for them; nobody else’s', async () => {
  const { seen, hosts } = await seenFleet();
  assert.deepEqual(hosts(alice, 'ops'), ['alice-secret.example.com']);
  assert.equal(seen(alice, 'ops').people[0].you, true);
  assert.deepEqual(hosts(bob, 'ops'), ['bob-only.example.com']);
  // Bob's own box says something of alice; it is not shown to her, since
  // that box does not act for her, and not to anybody but whoever runs it.
  assert.deepEqual(hosts(alice, 'bobs'), []);
  // What says nothing of anybody stays: whether it records, and since when it read.
  assert.equal(seen(alice, 'bobs').recording, true);
  assert.equal(seen(alice, 'bobs').readAt, T + 60_000);
});

test('whoever administers a box sees every entry on it, each named by the address this fleet has for it', async () => {
  const { seen } = await seenFleet();
  // Bob administers his own box, and the fleet's admin every box.
  for (const [who, hostId] of /** @type {Array<[any, string]>} */ ([[bob, 'bobs'], [eli, 'bobs'], [eli, 'ops']])) {
    const people = seen(who, hostId).people;
    assert.deepEqual(people.map((/** @type {any} */ p) => p.who), [alice.email, bob.email, null], `${who.email} on ${hostId}`);
    assert.deepEqual(people.map((/** @type {any} */ p) => p.you), [false, who === bob, false]);
  }
  // The break-glass token names nobody, and sees every entry.
  assert.equal(seen(null, 'ops').people.length, 3);
});

test('egressSeen is kept only from a box that speaks 30, null stays null, and an entry is held to its shape', async () => {
  const old = await seenFleet({ protocol: EGRESS_SEEN_PROTOCOL - 1 });
  assert.equal(old.seen(eli, 'ops'), null, 'a box under 30 has said nothing a phone may read: Unknown');
  const unsaid = await seenFleet({ egressSeen: null });
  assert.equal(unsaid.seen(eli, 'ops'), null);
  const odd = await seenFleet({
    egressSeen: {
      recording: 'yes',
      readAt: 'now',
      people: [
        { owner: personOwner(alice.email), sites: [
          site('ok.example.com', { why: 'some-new-word', allowedBy: 'everyone', n: -1, sessions: ['s1', 'not a name', 's2'] }),
          site('not a host'),
          site('bad-port.example.com', { port: 70000 }),
          site('bad-kind.example.com', { kind: 'socks' }),
        ] },
        { owner: 'alice@example.com', sites: [site('by-address.example.com')] },
      ],
    },
  });
  const said = odd.seen(eli, 'ops');
  assert.equal(said.recording, null);
  assert.equal(said.readAt, null);
  assert.equal(said.people.length, 1, 'an owner that is an address, not a tag, is dropped with its sites');
  assert.deepEqual(said.people[0].sites.map((/** @type {any} */ s) => [s.host, s.why, s.allowedBy, s.n, s.sessions]), [['ok.example.com', null, null, null, ['s1', 's2']]]);
});

test('the operator’s view and the events ring carry no site a session reached', async () => {
  const { core } = await seenFleet();
  const look = operatorView(core.snapshot(null));
  assert.ok(look.hosts.length >= 2);
  for (const h of look.hosts) assert.equal('egressSeen' in (h.health ?? {}), false, h.hostId);
  assert.doesNotMatch(JSON.stringify(look), /alice-secret/);
  assert.doesNotMatch(JSON.stringify(core.events), /alice-secret|bob-only/);
});

test('a box’s health asked of it directly is shaped for the asker as the stored frame is', async () => {
  const { core } = await seenFleet();
  core.send = /** @type {any} */ (async () => ({ ok: true, health: { protocol: PROTOCOL_VERSION, egress: 'observe', egressSeen: report(), sessions: [] } }));
  const answer = await core.dispatch({ verb: 'health', params: {}, actor: alice.email, requester: alice, preferHost: 'ops' });
  assert.equal(answer.ok, true, answer.text);
  assert.deepEqual(answer.health.egressSeen.people.map((/** @type {any} */ p) => p.owner), [personOwner(alice.email)]);
});

// ── Sites allowed from a phone (protocol 31, egressallow, egressAllowed) ────
//
// It widens what a sandboxed session reaches, so the coordinator sends it to
// one named box, from somebody that box would take it from, signed, and
// never under a delegation; and shows what is allowed as it shows the sites
// reached. The box's half (it applies it, and refuses it unsigned whatever
// its mode) is test/egress-allow.test.js.

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const SIG = 'A'.repeat(86);
const KID = 'a'.repeat(64);

/** What a box reports as allowed: a site for everybody, and alice's and bob's own. */
const allowedReport = () => ({
  machine: { https: ['pypi.org'], http: ['deb.debian.org'] },
  people: [
    { owner: personOwner(alice.email), https: ['alice-private.example.com'], http: [], more: 0 },
    { owner: personOwner(bob.email), https: ['bob-only.example.com'], http: [], more: 0 },
  ],
});

/**
 * The fleet's own box `ops`, which acts for anybody; `bobs`, which bob
 * enrolled for himself; and `old`, a box from before 31. Every intent a box
 * is sent is kept, and answered ok.
 * @param {Record<string, unknown>} [over]
 */
async function allowFleet(over = {}) {
  const core = new CoordinatorCore({ logger: quiet });
  core.invites.add(alice.email, { invitedBy: eli.email });
  core.invites.add(bob.email, { invitedBy: eli.email });
  /** @type {Array<{ hostId: string, intent: any }>} */
  const sent = [];
  const base = { hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true, loggedIn: true, claudeAccounts: 1, sessions: [], egress: 'allowlist', egressAllowed: allowedReport(), ...over };
  for (const [hostId, enrolledBy, protocol] of /** @type {Array<[string, string|null, number]>} */ ([['ops', null, PROTOCOL_VERSION], ['bobs', bob.email, PROTOCOL_VERSION], ['old', null, EGRESS_ALLOW_PROTOCOL - 1]])) {
    await admit(core, hostId, {
      enrolledBy,
      send: (/** @type {any} */ intent) => {
        sent.push({ hostId, intent });
        queueMicrotask(() => core.onHostMessage(hostId, { kind: 'reply', id: intent.id, ok: true, text: 'Allowed.' }));
      },
    });
    core.registry.recordHealth(hostId, /** @type {any} */ ({ ...base, protocol }));
  }
  /** What `who` sees of `hostId`'s egressAllowed. @param {any} who @param {string} hostId */
  const allowed = (who, hostId) => core.snapshot(who).hosts.find((/** @type {any} */ h) => h.hostId === hostId)?.health?.egressAllowed;
  /**
   * `who` asks `hostId` to allow a site, signed unless told otherwise.
   * @param {any} who @param {string|undefined} hostId @param {Record<string, unknown>} [params] @param {Record<string, unknown>} [more]
   */
  const ask = (who, hostId, params = {}, more = {}) =>
    core.dispatch({
      verb: 'egressallow', params: { site: 'pypi.org', kind: 'https', scope: 'me', op: 'add', ...params },
      actor: who?.email, requester: who, ...(hostId ? { preferHost: hostId } : {}),
      id: `allow-${Math.random().toString(36).slice(2, 12)}`, sig: SIG, kid: KID, issuedAt: Date.now(), ...more,
    });
  return { core, sent, allowed, ask };
}

test('what a box allowed from a phone is shown as the sites reached are: the machine’s and your own, and all of it to whoever runs the box', async () => {
  const { allowed } = await allowFleet();
  // The fleet's admin sees every entry, each named.
  const all = allowed(eli, 'ops');
  assert.deepEqual(all.machine, { https: ['pypi.org'], http: ['deb.debian.org'] });
  assert.deepEqual(all.people.map((/** @type {any} */ p) => [p.who, p.you]), [[alice.email, false], [bob.email, false]]);
  // Alice, on a box that acts for her: the machine's list and her own.
  const hers = allowed(alice, 'ops');
  assert.deepEqual(hers.machine, { https: ['pypi.org'], http: ['deb.debian.org'] });
  assert.deepEqual(hers.people, [{ owner: personOwner(alice.email), https: ['alice-private.example.com'], http: [], more: 0, who: null, you: true }]);
  // On bob's own box she is shown nothing of it, and told so as not shown, never as nothing allowed.
  assert.deepEqual(allowed(alice, 'bobs'), { machine: null, people: [] });
  // Bob runs his own box, and is shown all of it.
  assert.equal(allowed(bob, 'bobs').people.length, 2);
  // A box under 31 has made no such report, whatever it sent: Unknown.
  assert.equal(allowed(eli, 'old'), null);
});

test('egressAllowed is held to its shape: names only, each once, within the limits, and null stays null', async () => {
  const odd = await allowFleet({
    egressAllowed: {
      machine: { https: ['ok.example.com', '10.0.0.1', 'UPPER.example.com', 'ok.example.com', 7], http: 'deb.debian.org' },
      people: [
        { owner: personOwner(alice.email), https: Array.from({ length: PERSON_ALLOWED_MAX + 5 }, (_, i) => `s${i}.example.com`), http: ['localhost'], who: 'mallory@example.com', you: true },
        { owner: 'alice@example.com', https: ['by-address.example.com'], http: [] },
      ],
    },
  });
  const said = odd.allowed(eli, 'ops');
  assert.deepEqual(said.machine, { https: ['ok.example.com'], http: [] });
  assert.equal(said.people.length, 1, 'an owner that is an address, not a tag, is dropped');
  assert.equal(said.people[0].https.length, PERSON_ALLOWED_MAX);
  assert.deepEqual(said.people[0].http, [], 'a bare name is not a site anybody allows');
  assert.equal(said.people[0].who, alice.email, 'who is the coordinator’s word, never the box’s');
  const unsaid = await allowFleet({ egressAllowed: null });
  assert.equal(unsaid.allowed(eli, 'ops'), null);
});

test('the operator’s view and the events ring carry no site allowed from a phone, nor the one asked for', async () => {
  const { core, ask } = await allowFleet();
  assert.equal((await ask(eli, 'ops', { site: 'asked-for.example.com', scope: 'machine' })).ok, true);
  const look = operatorView(core.snapshot(null));
  for (const h of look.hosts) assert.equal('egressAllowed' in (h.health ?? {}), false, h.hostId);
  assert.doesNotMatch(JSON.stringify(look), /pypi|alice-private/);
  assert.match(JSON.stringify(core.events), /asked for egressallow/, 'the ask is in the audit, as an ask');
  assert.doesNotMatch(JSON.stringify(core.events), /asked-for|pypi|alice-private/);
});

test('allowing a site goes to one named box from somebody it would take it from, signed, and is refused in words otherwise', async () => {
  const { sent, ask } = await allowFleet();
  // No box: a site is allowed on one machine at a time, and nothing is chosen for the person.
  const nowhere = await ask(alice, undefined);
  assert.equal(nowhere.error?.code, 'bad_params');
  // A box from before 31 is told to update, and sent nothing.
  const old = await ask(eli, 'old', { scope: 'machine' });
  assert.equal(old.error?.code, 'host_outdated');
  assert.match(old.text, /^old runs a release from before a site could be allowed from a phone\. Update fleetwright on it/);
  // For everybody: only whoever runs the box. Alice does not run the fleet's box.
  const notHers = await ask(alice, 'ops', { scope: 'machine' });
  assert.equal(notHers.error?.code, 'not_admin');
  assert.match(notHers.text, /You can allow it for your own sessions there\.$/);
  // For herself, on a box that does not act for her: nothing of hers to allow it for.
  const elsewhere = await ask(alice, 'bobs');
  assert.deepEqual(elsewhere.error, { code: 'host_unavailable', why: 'not_yours' });
  // Unsigned, from anybody: refused here, before a box refuses it.
  const unsigned = await ask(eli, 'ops', { scope: 'machine' }, { sig: undefined, kid: undefined, issuedAt: undefined });
  assert.equal(unsigned.error?.code, 'signature_required');
  // An address is never a site.
  assert.equal((await ask(alice, 'ops', { site: '93.184.216.34' })).error?.code, 'bad_params');
  assert.deepEqual(sent, [], 'none of those reached a box');

  // What goes: alice for herself on the fleet's box, bob for everybody on his own.
  assert.equal((await ask(alice, 'ops')).ok, true);
  assert.equal((await ask(bob, 'bobs', { scope: 'machine' })).ok, true);
  assert.deepEqual(sent.map((s) => [s.hostId, s.intent.verb, s.intent.params.scope, typeof s.intent.sig]), [['ops', 'egressallow', 'me', 'string'], ['bobs', 'egressallow', 'machine', 'string']]);
});

test('a site allowed from a phone is never carried under a delegation, and no grant may name it', async () => {
  const { sent, ask, core } = await allowFleet();
  // A signature that does not hold for this box (made for another) is taken
  // off on the way, and the request is then refused rather than sent bare or
  // under whatever grant the person holds.
  const elsewhere = await ask(eli, 'ops', { scope: 'machine' }, { signedOver: { id: 'other', actor: eli.email, host: 'bobs', params: {} } });
  assert.equal(elsewhere.error?.code, 'signature_required');
  assert.match(elsewhere.text, /is not what was signed for it/);
  assert.deepEqual(sent, []);
  // No grant names it, so none is kept, carried or taken by a box; pinadmin likewise.
  const grant = { v: 1, id: 'g'.repeat(20), actor: eli.email, verbs: ['stop', 'egressallow'], hosts: ['*'], match: {}, issuedAt: Date.now(), expires: Date.now() + 60_000 };
  assert.equal(grantShape(grant), null);
  assert.equal(grantShape({ ...grant, verbs: ['pinadmin'] }), null);
  assert.ok(grantShape({ ...grant, verbs: ['stop'] }), 'the same grant without it is one');
  assert.equal(delegationShape({ grant, sig: SIG, kid: KID }), null);
  assert.equal(core.keepDelegation(eli.email, { grant, sig: SIG, kid: KID }).ok, false);
});

test('a session refused a site buzzes its person with the site under the seal, and the feed never names it', async () => {
  const pushed = /** @type {any[]} */ ([]);
  const core = new CoordinatorCore({ logger: quiet, push: { send: async (/** @type {any} */ d, /** @type {any} */ m) => { pushed.push({ devices: d, message: m }); } } });
  core.devices.set('phone', { token: 't', platform: 'ios', actor: 'fleet:eli@example.com' });
  for (const [hostId, protocol] of /** @type {Array<[string, number]>} */ ([['box', PROTOCOL_VERSION], ['old', EGRESS_ALLOW_PROTOCOL - 1]])) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, /** @type {any} */ ({ hub: { reachable: true }, protocol, sandboxed: true, sessions: [{ name: 's1', status: 'running' }] }));
  }
  const says = (/** @type {string} */ hostId, /** @type {any} */ e) => core.onHostMessage(hostId, { kind: 'event', event: 'session.egress-blocked', name: 's1', ...e });
  await says('box', { site: 'leaky-secret.example.com', siteKind: 'https', more: 2, text: 'leaky-secret.example.com was refused' });
  assert.equal(pushed.length, 1);
  const { message } = pushed[0];
  assert.equal(message.title, 's1 on box');
  assert.equal(message.body, 'was refused leaky-secret.example.com and 2 more sites not on the list of sites it may reach');
  assert.equal(message.clearBody, 'was refused a site that is not on the list of sites it may reach');
  assert.deepEqual([message.data.event, message.data.site, message.data.siteKind, message.data.more], ['session.egress-blocked', 'leaky-secret.example.com', 'https', '2']);
  // The feed has the fact in the coordinator's words, and nothing the box wrote.
  const event = core.recentEvents(null).find((/** @type {any} */ e) => e.event === 'session.egress-blocked');
  assert.equal(event?.text, 'was refused a site that is not on the list of sites it may reach');
  assert.doesNotMatch(JSON.stringify(core.events), /leaky-secret/);
  // A phone with no push key is told that, and is sent nothing that names the site.
  const wire = await envelopeFor({}, message);
  assert.equal(wire.body, message.clearBody);
  assert.doesNotMatch(JSON.stringify(wire), /leaky-secret/);
  // A box under 31, or one naming an address or nothing, says nothing at all.
  await says('old', { site: 'other.example.com', siteKind: 'https' });
  await says('box', { site: '10.0.0.1', siteKind: 'https' });
  await says('box', { siteKind: 'https' });
  assert.equal(pushed.length, 1);
});

// ── The machine's own network (protocol 33, egresslan, egressLan) ─────────
//
// One switch a machine, off unless whoever runs it turns it on: sent to one
// named box, only by its admin, only signed, never under a delegation and
// never through MCP; reported back as true, false or null, and only from a
// box whose proxy has the rule. The box's half is test/egress-allow.test.js
// and test/egress-proxy.test.js.

/**
 * `ops`, the fleet's own box on 33; `bobs`, which bob enrolled for himself,
 * on 33; and `old`, a box on 32 that reports a switch it does not have.
 * @param {Record<string, Record<string, unknown>>} [said]  each box's own fields
 */
async function lanFleet(said = {}) {
  const pushed = /** @type {any[]} */ ([]);
  const core = new CoordinatorCore({ logger: quiet, push: { send: async (/** @type {any} */ d, /** @type {any} */ m) => { pushed.push({ devices: d, message: m }); } } });
  core.invites.add(alice.email, { invitedBy: eli.email });
  core.invites.add(bob.email, { invitedBy: eli.email });
  /** @type {Array<{ hostId: string, intent: any }>} */
  const sent = [];
  const base = { hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: true, loggedIn: true, claudeAccounts: 1, sessions: [{ name: 's1', status: 'running' }], egress: 'allowlist' };
  for (const [hostId, enrolledBy, protocol] of /** @type {Array<[string, string|null, number]>} */ ([['ops', null, EGRESS_LAN_PROTOCOL], ['bobs', bob.email, EGRESS_LAN_PROTOCOL], ['old', null, EGRESS_LAN_PROTOCOL - 1]])) {
    await admit(core, hostId, {
      enrolledBy,
      send: (/** @type {any} */ intent) => {
        sent.push({ hostId, intent });
        queueMicrotask(() => core.onHostMessage(hostId, { kind: 'reply', id: intent.id, ok: true, text: 'Done.' }));
      },
    });
    core.registry.recordHealth(hostId, /** @type {any} */ ({ ...base, protocol, egressLan: false, ...(said[hostId] ?? {}) }));
  }
  /** What `who` is shown of `hostId`'s switch: true, false, null, or 'absent'. @param {any} who @param {string} hostId */
  const lan = (who, hostId) => {
    const health = core.snapshot(who).hosts.find((/** @type {any} */ h) => h.hostId === hostId)?.health ?? {};
    return 'egressLan' in health ? health.egressLan : 'absent';
  };
  /** `who` turns `hostId`'s switch, signed unless told otherwise. @param {any} who @param {string|undefined} hostId @param {string} [to] @param {Record<string, unknown>} [more] */
  const turn = (who, hostId, to = 'on', more = {}) =>
    core.dispatch({
      verb: 'egresslan', params: { to }, actor: who?.email, requester: who, ...(hostId ? { preferHost: hostId } : {}),
      id: `lan-${Math.random().toString(36).slice(2, 12)}`, sig: SIG, kid: KID, issuedAt: Date.now(), ...more,
    });
  return { core, sent, pushed, lan, turn };
}

test('whether a machine’s sessions may reach its own network is kept from a box on 33 as true, false or null, and absent from one before', async () => {
  const { lan } = await lanFleet({ ops: { egressLan: true }, bobs: { egressLan: 'yes' }, old: { egressLan: true } });
  // Everybody shown the machine is shown its switch: it is a fact about the
  // machine, like its mode, and names nobody.
  assert.equal(lan(eli, 'ops'), true);
  assert.equal(lan(alice, 'ops'), true);
  // A word that is not a boolean is cannot tell, never off (C-5).
  assert.equal(lan(bob, 'bobs'), null);
  // A box on 32 has no such rule: what it said is not believed, and a phone
  // reads it as nothing to show and nothing to switch.
  assert.equal(lan(eli, 'old'), 'absent');
  const { lan: off } = await lanFleet({ ops: { egressLan: null } });
  assert.equal(off(eli, 'ops'), null);
  assert.equal(off(eli, 'bobs'), false);
});

test('the machine’s own network is switched on one named box by whoever runs it, signed, and refused in words otherwise', async () => {
  const { sent, turn } = await lanFleet();
  // No box: a switch is one machine's, and nothing is chosen for the person.
  assert.equal((await turn(eli, undefined)).error?.code, 'bad_params');
  // A box from before 33 is told to update, and sent nothing.
  const old = await turn(eli, 'old');
  assert.equal(old.error?.code, 'host_outdated');
  assert.match(old.text, /^old runs a release from before its sessions were kept off its own network\. Update fleetwright on it first\.$/);
  // Alice does not run the fleet's box; bob does not run it either.
  for (const who of [alice, bob]) {
    const notTheirs = await turn(who, 'ops');
    assert.equal(notTheirs.error?.code, 'not_admin', who.email);
    assert.match(notTheirs.text, /is for whoever runs it/);
  }
  // Unsigned, even from the fleet's admin: refused here, before a box refuses it.
  const unsigned = await turn(eli, 'ops', 'on', { sig: undefined, kid: undefined, issuedAt: undefined });
  assert.equal(unsigned.error?.code, 'signature_required');
  assert.match(unsigned.text, /Nothing was changed\.$/);
  // Neither on nor off: refused as a parameter, as any enum is.
  assert.equal((await turn(eli, 'ops', 'maybe')).ok, false);
  assert.deepEqual(sent, [], 'none of those reached a box');
  // What goes: the fleet's admin on the fleet's box, and bob on the box he runs.
  assert.equal((await turn(eli, 'ops', 'on')).ok, true);
  assert.equal((await turn(bob, 'bobs', 'off')).ok, true);
  assert.deepEqual(sent.map((s) => [s.hostId, s.intent.verb, s.intent.params.to, typeof s.intent.sig]), [['ops', 'egresslan', 'on', 'string'], ['bobs', 'egresslan', 'off', 'string']]);
});

test('the machine’s own network is never switched under a delegation, by a grant, or through MCP', async () => {
  const { sent, core, turn } = await lanFleet();
  // A signature made for another box is taken off on the way, and the
  // request is refused rather than sent bare or under a grant.
  const elsewhere = await turn(eli, 'ops', 'on', { signedOver: { id: 'other', actor: eli.email, host: 'bobs', params: {} } });
  assert.equal(elsewhere.error?.code, 'signature_required');
  assert.match(elsewhere.text, /is not what was signed for it/);
  assert.deepEqual(sent, []);
  const grant = { v: 1, id: 'g'.repeat(20), actor: eli.email, verbs: ['stop', 'egresslan'], hosts: ['*'], match: {}, issuedAt: Date.now(), expires: Date.now() + 60_000 };
  assert.equal(grantShape(grant), null);
  assert.equal(core.keepDelegation(eli.email, { grant, sig: SIG, kid: KID }).ok, false);
  // A box that takes other work unsigned still takes this only signed.
  assert.equal(takenOnlySigned({ verb: 'egresslan', params: { to: 'on' } }), true);
  // And no MCP tool asks for it.
  assert.ok(new Set(APP_ONLY).has('egresslan'));
});

test('a session refused a site on the machine’s own network is said as that, never in the list’s words, and only from a box on 33', async () => {
  const { core, pushed } = await lanFleet();
  core.devices.set('phone', { token: 't', platform: 'ios', actor: 'fleet:eli@example.com' });
  const says = (/** @type {string} */ hostId, /** @type {any} */ e) => core.onHostMessage(hostId, { kind: 'event', event: 'session.egress-blocked', name: 's1', site: 'nas-secret.example.com', siteKind: 'https', ...e });
  await says('ops', { siteWhy: 'lan', more: 1 });
  assert.equal(pushed.length, 1);
  const { message } = pushed[0];
  assert.equal(message.body, 'was refused nas-secret.example.com, which is on this machine’s own network, and its sessions may not reach it; and 1 more site');
  assert.equal(message.clearBody, 'was refused a site on this machine’s own network, which its sessions may not reach');
  assert.equal(message.data.siteWhy, 'lan');
  const event = core.recentEvents(null).find((/** @type {any} */ e) => e.event === 'session.egress-blocked');
  assert.equal(event?.text, 'was refused a site on this machine’s own network, which its sessions may not reach');
  assert.doesNotMatch(JSON.stringify(core.events), /nas-secret/);
  // A phone with no push key is told the fact, and not the site nor where it led.
  const wire = await envelopeFor({}, message);
  assert.equal(wire.body, message.clearBody);
  assert.doesNotMatch(JSON.stringify(wire), /nas-secret|siteWhy/);
  // From a box on 32, which has no such rule, the word is not believed: the list's words.
  await says('old', { siteWhy: 'lan' });
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].message.body, 'was refused nas-secret.example.com, which is not on the list of sites it may reach');
  assert.equal('siteWhy' in pushed[1].message.data, false);
});
