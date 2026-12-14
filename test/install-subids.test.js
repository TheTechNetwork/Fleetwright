// A subordinate ID range the box does not have is not "allocated".
//
//   node --test test/install-subids.test.js
//
// An unprivileged Proxmox LXC container is a user namespace of 65536 IDs: its
// /proc/self/uid_map reads `0 100000 65536`. Debian's useradd gave the service
// user `fleetwright:100000:65536` all the same, and the installer printed
// "ok subuid/subgid range allocated for fleetwright" about IDs the container
// has never had. Then the pull failed, then the build, both with
// `cannot set up namespace using "/usr/bin/newuidmap": exit status 1`, which
// says nothing about why. That was a real box, and its two files are the
// fixture below.
//
// The installer's own section is run, from its heading to the next one, with
// the two maps and the two files moved into a directory of the test's. The
// paths are swapped in the extracted text rather than through a seam, as in
// install-homebrew-offer.test.js: they are the rule, and the installer should
// not grow a variable for a test. podman is never run; `as_user` stands in and
// says what it was asked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

/** The sandbox-image section, as the installer has it. */
function section() {
  const from = SH.indexOf('# --- 5b. the sandbox image');
  assert.ok(from >= 0, 'the sandbox image section is gone');
  const to = SH.indexOf('\n# The three env files hold tokens', from);
  assert.ok(to > from, 'the end of the sandbox image section moved');
  return SH.slice(from, to);
}

const INIT = '         0          0 4294967295\n';
const LXC = '         0     100000      65536\n';
const LARGER = '         0     100000     165536\n';

/**
 * The section on a stubbed box.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ uidMap?: string|null, gidMap?: string|null, subuid?: string, subgid?: string,
 *           newuidmap?: boolean, usermodWorks?: boolean }} box
 */
function run(t, { uidMap = INIT, gidMap = uidMap, subuid = '', subgid = subuid, newuidmap = true, usermodWorks = true }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'subids-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'proc'));
  mkdirSync(path.join(dir, 'etc'));
  if (uidMap !== null) writeFileSync(path.join(dir, 'proc', 'uid_map'), uidMap);
  if (gidMap !== null) writeFileSync(path.join(dir, 'proc', 'gid_map'), gidMap);
  writeFileSync(path.join(dir, 'etc', 'subuid'), subuid);
  writeFileSync(path.join(dir, 'etc', 'subgid'), subgid);

  // A PATH of the tools the section uses and nothing else, so that whether
  // newuidmap is "here" is the test's to say, whatever this machine has.
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of ['awk', 'grep', 'sed', 'mktemp', 'tail', 'cat']) {
    const at = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    assert.ok(at, `${tool} is not on this machine`);
    symlinkSync(at, path.join(bin, tool));
  }
  if (newuidmap) {
    writeFileSync(path.join(bin, 'newuidmap'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'newuidmap'), 0o755);
  }

  const body = section()
    .replaceAll('/proc/self/', `${dir}/proc/`)
    .replaceAll('/etc/subuid', `${dir}/etc/subuid`)
    .replaceAll('/etc/subgid', `${dir}/etc/subgid`);
  assert.ok(body.includes(`${dir}/etc/subuid`), 'nothing was stubbed');

  const script = `
set -euo pipefail
PATH=${JSON.stringify(bin)}
say()  { printf 'say  %s\\n' "$*"; }
ok()   { printf 'ok   %s\\n' "$*"; }
warn() { printf 'warn %s\\n' "$*"; }
pkg_install() { return 1; }
pkg_why() { printf 'no network'; }
set_env() { printf 'set_env %s\\n' "$*" >> "$X/log"; }
id() { [ "$1" = -u ] && { echo 999; return 0; }; echo root; }
usermod() {
  printf 'usermod %s\\n' "$*" >> "$X/log"
  [ "$X_USERMOD" = 1 ] || return 1
  echo "fleetwright:100000:65536" >> "$X/etc/subuid"
  echo "fleetwright:100000:65536" >> "$X/etc/subgid"
}
as_user() { printf 'as_user %s\\n' "$1" >> "$X/log"; return 1; }
HAVE_PODMAN=1 RUN_USER=fleetwright DIR=/opt/fleetwright ENV_FILE=/etc/fleetwright.env TMPDIR="$X"
${body}
`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { X: dir, X_USERMOD: usermodWorks ? '1' : '0' },
  });
  const log = existsSync(path.join(dir, 'log')) ? readFileSync(path.join(dir, 'log'), 'utf8') : '';
  // The fix names the host's own files, which the swap above moved too.
  const out = (r.stdout + r.stderr).replaceAll(`${dir}/etc/`, '/etc/');
  return { out, status: r.status, log, subuid: readFileSync(path.join(dir, 'etc', 'subuid'), 'utf8') };
}

test('a range outside the container’s IDs is not called allocated, and the fix on the host is named', (t) => {
  // The box: an unprivileged LXC with the default map, and the range
  // Debian's useradd wrote.
  const r = run(t, { uidMap: LXC, subuid: 'fleetwright:100000:65536\n' });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /ok {3}subuid\/subgid range allocated/, `it still claims a range that cannot work:\n${r.out}`);
  assert.match(r.out, /warn fleetwright has a subordinate uid range 100000-165535, and this box has only uids 0-65535 — rootless podman cannot map it, so the sandbox will not start/);
  // What fixes it, with the numbers this box needs: its own base, and enough
  // IDs to reach the end of the range.
  assert.match(r.out, /pct set <id> --features nesting=1,keyctl=1/);
  assert.match(r.out, /root:100000:165536 in the host's \/etc\/subuid and \/etc\/subgid/);
  assert.match(r.out, /lxc\.idmap: u 0 100000 165536 {2}and {2}lxc\.idmap: g 0 100000 165536 {2}in \/etc\/pve\/lxc\/<id>\.conf/);
  assert.match(r.out, /restart the container and run this again/);
  // And no pull or build that could only fail with the newuidmap line.
  assert.doesNotMatch(r.log, /podman (pull|build)/, r.log);
  assert.match(r.out, /warn not fetching the sandbox image: fleetwright's subordinate IDs are outside this box's \(above\)\./);
  assert.doesNotMatch(r.out, /falling back to building it here/);
});

test('a gid map too small is reported as gids, though the uid map is fine', (t) => {
  const r = run(t, { uidMap: LARGER, gidMap: LXC, subuid: 'fleetwright:100000:65536\n' });
  assert.match(r.out, /subordinate gid range 100000-165535, and this box has only gids 0-65535/, r.out);
  assert.doesNotMatch(r.out, /ok {3}subuid\/subgid range allocated/);
});

test('the same range in a container with the larger map is allocated, and the image is fetched', (t) => {
  // The box after the host-side fix: `0 100000 165536`.
  const r = run(t, { uidMap: LARGER, subuid: 'fleetwright:100000:65536\n' });
  assert.match(r.out, /ok {3}subuid\/subgid range allocated for fleetwright/, r.out);
  assert.doesNotMatch(r.out, /subordinate|namespace/);
  assert.match(r.log, /as_user podman pull 'ghcr\.io\/thetechnetwork\/fleetwright-session:latest'/, r.log);
});

test('on an ordinary box the range is allocated as before', (t) => {
  const r = run(t, { subuid: 'fleetwright:100000:65536\n' });
  assert.match(r.out, /ok {3}uidmap helpers present/);
  assert.match(r.out, /ok {3}subuid\/subgid range allocated for fleetwright/, r.out);
  assert.match(r.log, /podman pull/);
});

test('with no map to read it cannot tell, so it says what it knows and does not stop the image', (t) => {
  // null is "cannot tell", never "does not fit": a box whose /proc hides the
  // map keeps the behaviour it had.
  const r = run(t, { uidMap: null, subuid: 'fleetwright:100000:65536\n' });
  assert.match(r.out, /ok {3}subuid\/subgid range allocated for fleetwright/, r.out);
  assert.match(r.log, /podman pull/);
});

test('with no range, one is allocated where it fits and refused where it would not', (t) => {
  const fits = run(t, { subuid: '' });
  assert.match(fits.log, /usermod --add-subuids 100000-165535 --add-subgids 100000-165535 fleetwright/, fits.log);
  assert.match(fits.out, /ok {3}allocated a subuid\/subgid range for fleetwright/, fits.out);

  // In the small container nothing is written: a range it cannot use, once
  // in /etc/subuid, would read as allocated on every run after.
  const small = run(t, { uidMap: LXC, subuid: '' });
  assert.doesNotMatch(small.log, /usermod/, small.log);
  assert.equal(small.subuid, '');
  assert.match(small.out, /warn no subuid\/subgid range for fleetwright, and none allocated: the usual one is a uid range 100000-165535, and this box has only uids 0-65535/, small.out);
  assert.match(small.out, /lxc\.idmap: u 0 100000 165536/);
  assert.doesNotMatch(small.log, /podman (pull|build)/);
});

test('the two old failures still say what they said', (t) => {
  // No range and usermod refusing: the line to run.
  const none = run(t, { subuid: '', usermodWorks: false });
  assert.match(none.out, /warn no subuid\/subgid range for fleetwright — rootless podman will not work\./, none.out);
  assert.match(none.out, /warn {3}Add one: {2}usermod --add-subuids 100000-165535 --add-subgids 100000-165535 fleetwright/);
  // No newuidmap, and the package manager could not install it.
  const helpers = run(t, { newuidmap: false, subuid: 'fleetwright:100000:65536\n' });
  assert.match(helpers.out, /warn newuidmap is missing \(no network\) — rootless podman will not work/, helpers.out);
});
