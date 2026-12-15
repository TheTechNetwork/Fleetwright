// The installer gives the service user /dev/kvm where the kernel has it
// (install/install.sh, kvm_group; docs/deployment.md "MicroVMs"), on every
// install and repair, once, and says so; and nothing where there is none.
// A box's MicroVMs line (src/core/kvm.js) is what it buys.
//
//   node --test test/install-kvm.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;

/** A directory of the run's own, gone when the test is. @param {import('node:test').TestContext} t @param {string} name */
function scratch(t, name) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the installer gives the service user /dev/kvm where there is one, once, and says so', (t) => {
  const script = readFileSync(path.join(ROOT, 'install/install.sh'), 'utf8');
  const fn = /\nkvm_group\(\) \{[\s\S]*?\n\}\n/.exec(script)?.[0];
  assert.ok(fn, 'the step is one function');
  assert.match(script, /\nif \[ "\$PLATFORM" = linux \] && \[ "\$\(id -u\)" = 0 \]; then kvm_group; fi\n/, 'and it runs on every Linux install and repair as root');
  const root = scratch(t, 'lasting-kvm');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const groups = path.join(root, 'groups');
  // getent: the group exists unless told; id: the user's groups, from a file usermod writes.
  writeFileSync(path.join(bin, 'getent'), `#!/bin/sh\n[ -f "${root}/no-group" ] && exit 2\nexit 0\n`);
  writeFileSync(path.join(bin, 'id'), `#!/bin/sh\ncat "${groups}" 2>/dev/null || echo fleetwright\n`);
  writeFileSync(path.join(bin, 'usermod'), `#!/bin/sh\nprintf '%s\\n' "usermod $*" >>"${root}/calls"\necho "fleetwright kvm" >"${groups}"\n`);
  for (const f of ['getent', 'id', 'usermod']) chmodSync(path.join(bin, f), 0o755);
  const dev = path.join(root, 'kvm');
  const run = () => spawnSync('bash', ['-c', `ok() { echo "ok $*"; }\nwarn() { echo "warn $*"; }\nRUN_USER=fleetwright\n${fn}\nkvm_group "$1"`, 'x', dev], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  const calls = () => (existsSync(path.join(root, 'calls')) ? readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n') : []);
  assert.equal(run().stdout, '', 'no /dev/kvm: nothing said, nothing changed');
  assert.deepEqual(calls(), []);
  writeFileSync(dev, '');
  assert.match(run().stdout, /^ok fleetwright can open .*kvm now \(added to the kvm group\)/);
  assert.deepEqual(calls(), ['usermod -aG kvm fleetwright']);
  assert.match(run().stdout, /^ok fleetwright can open .*kvm, so this box can run microVMs/, 'a repair says so again');
  assert.equal(calls().length, 1, 'and adds it once');
  writeFileSync(path.join(root, 'no-group'), '');
  rmSync(groups);
  assert.match(run().stdout, /^warn .* there is no kvm group/);
});
