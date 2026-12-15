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
import { EGRESS_SEEN_PROTOCOL } from '../src/fleet/protocol/egress.js';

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
