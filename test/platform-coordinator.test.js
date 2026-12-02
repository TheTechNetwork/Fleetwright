// What a box says about the machine under it (health `platform`), in the
// coordinator: carried to the phones as the box said it and never filled in,
// and a reboot or system upgrade the box says it cannot take from the fleet
// refused before it is sent, in the words a Mac's page uses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const eli = { email: 'eli@example.com', admin: true };
const MAC = { os: 'darwin', service: 'launchd', selfRestart: true, autoRevert: false, sandbox: 'unavailable', systemUpgrades: 'unavailable', reboot: 'unavailable' };

/** One box per entry, each reporting the `platform` given, or none for `undefined`. */
function fleet(/** @type {Record<string, unknown>} */ boxes) {
  const core = new CoordinatorCore({});
  /** @type {string[]} */
  const sent = [];
  for (const [hostId, platform] of Object.entries(boxes)) {
    core.registry.connect(hostId, () => {});
    core.registry.recordHealth(hostId, {
      hub: { reachable: true }, protocol: PROTOCOL_VERSION, maxSessions: 5, running: 0, free: 5, labels: [], sandboxed: false, sessions: [],
      ...(platform === undefined ? {} : { platform }),
    });
  }
  core.send = /** @type {any} */ (async (/** @type {any} */ host, /** @type {any} */ spec) => {
    sent.push(`${spec.verb}@${host.hostId}`);
    return { ok: true, text: 'done' };
  });
  const health = (/** @type {string} */ hostId) => core.snapshot(eli).hosts.find((/** @type {any} */ h) => h.hostId === hostId)?.health;
  const ask = (/** @type {string} */ verb, /** @type {string} */ host, /** @type {any} */ params = {}) =>
    core.dispatch({ verb, params, actor: eli.email, requester: eli, preferHost: host });
  return { sent, health, ask };
}

test('a box’s platform reaches the phones as it said it, and a box that said none has none', async () => {
  const { health } = fleet({
    mac: MAC,
    old: undefined,
    // Each field held to its words: one that is not is left out, never made
    // "available"; a block with nothing readable is left out whole.
    odd: { os: 'darwin', reboot: 7, systemUpgrades: 'maybe', selfRestart: 'yes', autoRevert: false, extra: 'x' },
    junk: 'darwin',
    empty: { reboot: null },
  });
  assert.deepEqual(health('mac').platform, MAC);
  assert.equal('platform' in health('old'), false, 'absent is cannot tell, and stays absent');
  assert.deepEqual(health('odd').platform, { os: 'darwin', autoRevert: false });
  assert.equal('platform' in health('junk'), false);
  assert.equal('platform' in health('empty'), false);
});

test('a reboot or system upgrade a box says it cannot take from the fleet is refused and not sent; one that has not said, wholly or in part, is asked', async () => {
  // `partial` names its system and nothing else: a field it left out is
  // cannot tell, never "unavailable", so it is asked like any box.
  const { sent, ask } = fleet({ mac: MAC, old: undefined, linux: { os: 'linux', reboot: 'available', systemUpgrades: 'available' }, partial: { os: 'darwin' } });
  const reboot = await ask('reboot', 'mac');
  assert.equal(reboot.error?.code, 'platform_unavailable');
  assert.match(String(reboot.text), /^mac is a Mac, and rebooting it from the fleet is not available on macOS/);
  for (const params of [{}, { apply: 'yes' }]) {
    const upgrade = await ask('upgrade', 'mac', params);
    assert.equal(upgrade.error?.code, 'platform_unavailable');
    assert.match(String(upgrade.text), /^mac is a Mac, and system upgrades from the fleet are not available on macOS/);
  }
  assert.deepEqual(sent, []);
  // Everything else a Mac takes as before, and so do the others.
  assert.equal((await ask('update', 'mac')).ok, true);
  for (const host of ['old', 'linux', 'partial']) {
    assert.equal((await ask('reboot', host)).ok, true);
    assert.equal((await ask('upgrade', host)).ok, true);
  }
  assert.deepEqual(sent, ['update@mac', 'reboot@old', 'upgrade@old', 'reboot@linux', 'upgrade@linux', 'reboot@partial', 'upgrade@partial']);
});
