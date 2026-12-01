// Upgrading held-back packages by the plan a person was shown (`upgrade` with
// `held`, protocol 24): the coordinator's half.
//
//   node --test test/upgrade-held-coordinator.test.js
//
// rpi-7550's phone said "1 package can be upgraded" over an Apply button that
// could never upgrade it: apt keeps back a package whose new version needs
// another installed or removed, and the button runs the upgrade that keeps it
// back. The box now names those packages and the plan for them, and upgrades
// them when sent the plan's id. What these pin is the wire: the id has one
// shape, and a box too old to read it is refused by name before anything is
// sent, because buildIntent would drop `held` for it and the box would answer
// a bare `upgrade` with a list, upgrading nothing, under a reply that says ok.
// Driven through the real coordinator core, with the boxes stood in.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { validateIntent, PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const ADMIN = { email: 'ops@example.com', admin: true };
const PLAN = '3f9c2a7d10b4e865';

/**
 * One box speaking `protocol`, answering every intent ok, and what it was sent.
 * @param {number} protocol
 */
function oneBox(protocol) {
  const core = new CoordinatorCore({});
  core.registry.connect('rpi-7550', () => {});
  core.registry.recordHealth('rpi-7550', { hub: { reachable: true }, maxSessions: 5, running: 0, free: 5, labels: [], protocol });
  /** @type {any[]} */
  const sent = [];
  core.send = async (_host, spec) => {
    sent.push(spec.params);
    return { ok: true, text: 'answered' };
  };
  return { core, sent };
}

test('the plan id has one shape: sixteen lowercase hex digits, and nothing else fits', () => {
  const at = (/** @type {any} */ params) =>
    validateIntent({ v: PROTOCOL_VERSION, kind: 'intent', id: 'abcd1234', verb: 'upgrade', params, issuedAt: Date.now() });
  assert.equal(at({ held: PLAN }).ok, true);
  // A value the host reads back off a request file root also reads: nothing
  // that is not the id reaches it.
  for (const bad of ['3F9C2A7D10B4E865', '3f9c2a7d10b4e86', '3f9c2a7d10b4e8650', 'rpd-applications', '; apt-get -y remove openssh-server']) {
    assert.equal(at({ held: bad }).ok, false, bad);
  }
});

test('a box below 24 is refused by name before anything is sent, and one at 24 is sent the plan', async () => {
  const old = oneBox(23);
  const r = await old.core.dispatch({ verb: 'upgrade', params: { held: PLAN }, requester: ADMIN, actor: ADMIN.email });
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'host_outdated');
  assert.equal(
    r.text,
    'rpi-7550 is too old to upgrade held-back packages. It speaks protocol 23, and this needs 24. Update fleetwright on rpi-7550 first.',
  );
  assert.deepEqual(old.sent, [], 'the old box was asked anyway, and would have upgraded nothing under an ok');
  // THE REFUSAL IS ABOUT `held` AND NOTHING ELSE: the same box still checks
  // and applies the ordinary upgrade it always has.
  assert.equal((await old.core.dispatch({ verb: 'upgrade', params: { apply: 'yes' }, requester: ADMIN, actor: ADMIN.email })).ok, true);
  assert.deepEqual(old.sent, [{ apply: 'yes' }]);

  const current = oneBox(24);
  const sentOk = await current.core.dispatch({ verb: 'upgrade', params: { held: PLAN }, requester: ADMIN, actor: ADMIN.email });
  assert.equal(sentOk.ok, true, sentOk.text);
  assert.deepEqual(current.sent, [{ held: PLAN }]);
});
