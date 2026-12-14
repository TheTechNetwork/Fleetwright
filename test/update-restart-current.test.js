// `/update --restart` on a box installed from releases, when there is nothing
// newer to fetch.
//
//   node --test test/update-restart-current.test.js
//
// SEEN ON A BOX: it reported "already on main-209" and did nothing, while its
// sidecar was still running the release before. A hypervisor setup run there
// handed no token back, because the sidecar running it predated the hand-off.
// The git path has treated an explicit restart as a restart for a long time
// (update.test.js); the release path now does the same.
//
// AND THEN THE REPLY OVERSTATED IT. That restart was the bare one, and it said
// "the sidecar follows". On a packaged Linux box the sidecar runs root's copy
// of a release, which only the release's installer refreshes: on a real box
// root's copy was v0.4.16 while `current` was main-1507, and a bare restart
// brought the sidecar straight back onto v0.4.16. The restart goes through the
// heal now, which runs that installer where the helper is and says where it
// is not.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { existsSync } from 'node:fs';

import { dispatch } from '../src/adapters/commands.js';
import { MIGRATE_BIN } from '../src/core/migrate.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

/** A release install: <base>/current links into <base>/releases/<version>. */
function packagedBox(/** @type {string} */ version) {
  const base = mkdtempSync(path.join(tmpdir(), 'restart-current-'));
  const dir = path.join(base, 'releases', version);
  mkdirSync(path.join(dir, 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(path.join(dir, 'lib', 'fleetwright.mjs'), '');
  symlinkSync(dir, path.join(base, 'current'));
  const stateDir = path.join(base, 'state');
  mkdirSync(stateDir);
  return { base, cfg: { installDir: path.join(base, 'current'), stateDir, hostname: 'h', releaseManifest: 'https://github.com/o/r/releases/latest/download/manifest.json' } };
}

/** A manifest naming `version`, and nothing else to download. */
const serving = (/** @type {string} */ version) => /** @type {any} */ (async () => ({
  ok: true,
  status: 200,
  json: async () => ({ version, file: `fleetwright-host-${version}.tar.gz`, sha256: 'a'.repeat(64), protocol: PROTOCOL_VERSION }),
}));

// A machine with the real helper would have the heal below run it with sudo.
const noHelper = { skip: existsSync(MIGRATE_BIN) && `${MIGRATE_BIN} is installed here, and the heal would run it` };

test('a restart asked of a box already on the newest release goes through the heal, and claims only what it does', noHelper, async (t) => {
  const box = packagedBox('main-209');
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  // Not under systemd here, so the restart says it cannot exit on its own
  // rather than exiting the test: what is pinned is that it was attempted.
  const saved = process.env.INVOCATION_ID;
  delete process.env.INVOCATION_ID;
  t.after(() => { if (saved !== undefined) process.env.INVOCATION_ID = saved; });

  const r = await dispatch(/** @type {any} */ ({ cfg: box.cfg, fetch: serving('main-209') }), '/update --restart');
  assert.match(r.text, /already on main-209/);
  assert.match(r.text, /Nothing new to fetch, so this restarts onto the release already here\./);
  // THE HEAL WAS ASKED, and with no helper on this machine it says the one
  // thing that is true of a sidecar on root's copy: it stays there.
  assert.match(r.text, /fleetwright-migrate is not installed/);
  assert.match(r.text, /a sidecar running root’s copy of a release stays on that release/);
  assert.doesNotMatch(r.text, /sidecar follows/);
  // And it is still a restart.
  assert.match(r.text, /Not running under systemd/);
});

test('a plain check on the same box still only reports', async (t) => {
  const box = packagedBox('main-209');
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  const r = await dispatch(/** @type {any} */ ({ cfg: box.cfg, fetch: serving('main-209') }), '/update --check');
  assert.match(r.text, /already on main-209/);
  assert.doesNotMatch(r.text, /restarts onto/);
});
