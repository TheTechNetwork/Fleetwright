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
