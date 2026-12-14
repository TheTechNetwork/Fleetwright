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
//
// THE DISTRIBUTION'S NODE ONLY WHEN IT IS NEW ENOUGH, asked before anything
// is installed. On Debian 13 the installer put nodejs 20 on the box, then
// refused it as too old, under "Nothing has been changed on this box".
//
// Nothing here changes the machine running it. As root it would install Node,
// so the runs that reach that far are on a machine whose root, package manager
// and network are stubs on PATH; the rest skip as root.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PREREQ = readFileSync(new URL('../install/prereq.sh', import.meta.url), 'utf8');
const LEGACY = 'fleet.thetech.network';
const TENANT = 'https://bbb-test.fltwrt.com';
const isRoot = process.getuid?.() === 0;

/** Piped into sh, the way `curl …/prereq | sudo sh` runs it. */
function prereq(env = {}) {
  const { FLEETWRIGHT_USER: _u, SUDO_USER: _s, FLEETWRIGHT_COORDINATOR_URL: _c, AGENT_FLEET_COORDINATOR_URL: _a, ...base } = process.env;
  const r = spawnSync('sh', ['-s'], { input: PREREQ, encoding: 'utf8', env: { ...base, ...env } });
  return { ...r, out: `${r.stdout}${r.stderr}` };
}

test('fetched from a second fleet, every command it prints is that fleet\'s and never the legacy one\'s', { skip: isRoot && 'as root it would install Node here' }, () => {
  const r = prereq({ FLEETWRIGHT_COORDINATOR_URL: TENANT });
  assert.ok(r.out.includes(`${TENANT}/`), r.out);
  assert.ok(!r.out.includes(LEGACY), `prereq.sh named the legacy fleet:\n${r.out}`);
});

test('with no address, or one that is not an origin, it prints a placeholder rather than any fleet', { skip: isRoot && 'as root it would install Node here' }, () => {
  for (const given of ['', 'bbb-test.fltwrt.com', "https://x.example';id;'", 'https://x.example/path?q']) {
    const r = prereq(given ? { FLEETWRIGHT_COORDINATOR_URL: given } : {});
    assert.ok(r.out.includes('https://<your-fleet>/'), `${JSON.stringify(given)}:\n${r.out}`);
    assert.ok(!r.out.includes(LEGACY), `${JSON.stringify(given)} fell back to the legacy fleet:\n${r.out}`);
    assert.ok(!r.out.includes(';id;'), `${JSON.stringify(given)} was printed into a command:\n${r.out}`);
  }
});

/**
 * A Debian box as prereq.sh sees it, every outside effect a stub: root by
 * `id`, Linux by `uname`, apt answering CANDIDATE and logging what it was
 * asked, no node anywhere root owns (`stat` says another uid owns
 * everything), and nodejs.org unreachable, so the run ends before it would
 * write /usr/local.
 *
 * @param {import('node:test').TestContext} t
 * @param {string} candidate
 */
function debian(t, candidate) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'prereq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (/** @type {string} */ name, /** @type {string} */ body) => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  };
  stub('id', 'echo 0');
  stub('uname', 'case "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac');
  stub('stat', 'echo "1000 755"');
  stub('apt-get', `printf '%s\\n' "$*" >> "${dir}/apt.log"`);
  stub('apt-cache', `printf 'nodejs:\\n  Installed: (none)\\n  Candidate: ${candidate}\\n'`);
  stub('curl', 'exit 22');
  const r = prereq({ PATH: `${dir}:${process.env.PATH}`, FLEETWRIGHT_COORDINATOR_URL: TENANT });
  const apt = existsSync(path.join(dir, 'apt.log')) ? readFileSync(path.join(dir, 'apt.log'), 'utf8') : '';
  return { ...r, apt };
}

test('Debian 13\'s nodejs 20 is not installed, and the box is told so before Node\'s own build is fetched', (t) => {
  const r = debian(t, '20.19.2+dfsg-1');
  assert.doesNotMatch(r.apt, /install/, `the distribution's node 20 was installed:\n${r.apt}`);
  assert.match(r.out, /the distribution's nodejs is 20\.19\.2\+dfsg-1, older than 24, so it is left alone/);
  // Then Node's own build, which these stubs cannot reach: it stops, with
  // nothing changed.
  assert.notEqual(r.status, 0);
  assert.match(r.out, /Nothing was changed\./);
});

test('a distribution whose nodejs is new enough installs it, and nothing else', (t) => {
  const r = debian(t, '1:24.11.1-1');
  assert.match(r.apt, /install -y -qq nodejs/, r.out);
  assert.match(r.out, /Installing node 24\.11\.1-1 from the distribution/);
});

test('a package manager that cannot name a version is not taken at its word', (t) => {
  const r = debian(t, '(none)');
  assert.doesNotMatch(r.apt, /install/, r.apt);
  assert.match(r.out, /the distribution offers no nodejs it can name a version for, so none is installed from it/);
});
