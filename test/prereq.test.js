// install/prereq.sh, run as /prereq runs it: piped into sh, with the address
// the fleet's shim exports.
//
// THE FLEET IT CAME FROM IS THE ONLY ONE IT NAMES. It printed the legacy
// fleet's address, written into its source, in every command it told a person
// to type. A fresh box that fetched /prereq from a second fleet
// (bbb-test.fltwrt.com) was sent to `https://fleet.thetech.network/install`,
// which enrols it in a different fleet. The Worker's half, that /prereq exports
// the serving fleet's origin, is worker/test/tenants.test.js; this is the
// script's half, that it prints what it was handed and nothing else.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PREREQ = readFileSync(new URL('../install/prereq.sh', import.meta.url), 'utf8');
const LEGACY = 'fleet.thetech.network';
const TENANT = 'https://bbb-test.fltwrt.com';

/** Piped into sh, the way `curl …/prereq | sudo sh` runs it. */
function prereq(env = {}) {
  const { FLEETWRIGHT_USER: _u, SUDO_USER: _s, FLEETWRIGHT_COORDINATOR_URL: _c, AGENT_FLEET_COORDINATOR_URL: _a, ...base } = process.env;
  const r = spawnSync('sh', ['-s'], { input: PREREQ, encoding: 'utf8', env: { ...base, ...env } });
  return { ...r, out: `${r.stdout}${r.stderr}` };
}

test('fetched from a second fleet, every command it prints is that fleet\'s and never the legacy one\'s', () => {
  // The box from the report: a fresh LXC, root's shell, nobody named.
  const r = prereq({ FLEETWRIGHT_COORDINATOR_URL: TENANT });
  assert.ok(r.out.includes(`${TENANT}/`), r.out);
  assert.ok(!r.out.includes(LEGACY), `prereq.sh named the legacy fleet:\n${r.out}`);
});

test('with no address, or one that is not an origin, it prints a placeholder rather than any fleet', () => {
  for (const given of ['', 'bbb-test.fltwrt.com', "https://x.example';id;'", 'https://x.example/path?q']) {
    const r = prereq(given ? { FLEETWRIGHT_COORDINATOR_URL: given } : {});
    assert.ok(r.out.includes('https://<your-fleet>/'), `${JSON.stringify(given)}:\n${r.out}`);
    assert.ok(!r.out.includes(LEGACY), `${JSON.stringify(given)} fell back to the legacy fleet:\n${r.out}`);
    assert.ok(!r.out.includes(';id;'), `${JSON.stringify(given)} was printed into a command:\n${r.out}`);
  }
});
