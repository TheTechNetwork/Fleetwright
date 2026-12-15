// Whether a box can run microVMs, as it measured from inside (src/core/kvm.js,
// protocol 32). Each reason is the first thing that stopped it, and a box
// that could not ask says nothing, which is cannot tell (C-5), never "no".
//
//   node --test test/kvm.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { kvmFacts, kvmNow, kvmSettled, KVM_CACHE_MS, KVM_PROBE } from '../src/core/kvm.js';

const INTEL = 'processor\t: 0\nflags\t\t: fpu vme de pse tsc msr pae mce vmx ept\n';
const PLAIN = 'processor\t: 0\nflags\t\t: fpu vme de pse tsc msr pae mce hypervisor\n';

/** @param {{ cpuinfo?: string|null, dev?: boolean, said?: string|null }} box */
const measure = ({ cpuinfo = INTEL, dev = true, said = 'ok' }) =>
  kvmFacts({
    platform: 'linux',
    readFile: () => {
      if (cpuinfo === null) throw new Error('EACCES');
      return cpuinfo;
    },
    exists: (p) => p === '/dev/kvm' && dev,
    run: async () => said,
  });

test('each reason a box cannot run microVMs is the first thing that stopped it', async () => {
  assert.deepEqual(await measure({}), { kvm: 'available' });
  assert.deepEqual(await kvmFacts({ platform: 'darwin' }), { kvm: 'unavailable', kvmWhy: 'platform' });
  assert.deepEqual(await measure({ cpuinfo: PLAIN }), { kvm: 'unavailable', kvmWhy: 'no_cpu' }, 'a hypervisor that passes nothing through');
  assert.deepEqual(await measure({ dev: false }), { kvm: 'unavailable', kvmWhy: 'no_module' });
  assert.deepEqual(await measure({ said: 'no_access' }), { kvm: 'unavailable', kvmWhy: 'no_access' });
  assert.deepEqual(await measure({ said: 'no_vm' }), { kvm: 'unavailable', kvmWhy: 'no_vm' });
  assert.deepEqual(await measure({ cpuinfo: 'flags : svm\n' }), { kvm: 'available' }, 'AMD’s flag is as good');
});

test('a box that could not ask says nothing, never no', async () => {
  assert.deepEqual(await measure({ said: null }), {}, 'no python3, or it did not finish');
  assert.deepEqual(await measure({ said: 'Traceback' }), {}, 'an answer that is not one of its words');
  assert.deepEqual(await measure({ cpuinfo: null }), {}, '/proc unreadable');
});

test('the probe opens /dev/kvm and asks for a VM, and Python reads it as written', async (t) => {
  // Compiled for real, so a typo in the embedded script fails here and not on
  // a machine nobody can log in to.
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync('python3', ['-I', '-c', `compile(${JSON.stringify(KVM_PROBE)}, "probe", "exec")`]);
  } catch (e) {
    if (/** @type {any} */ (e).code === 'ENOENT') return t.skip('no python3 here');
    throw e;
  }
  assert.match(KVM_PROBE, /0xAE00/);
  assert.match(KVM_PROBE, /0xAE01/);
});

test('measured once in ten minutes, the last answer standing in between', async () => {
  let clock = 1_000_000_000;
  let asked = 0;
  const said = [{ kvm: /** @type {const} */ ('unavailable'), kvmWhy: /** @type {const} */ ('no_access') }, { kvm: /** @type {const} */ ('available') }];
  const read = () => kvmNow({ now: () => clock, measure: async () => said[asked++] ?? {} });
  read();
  await kvmSettled();
  assert.deepEqual(read(), { kvm: 'unavailable', kvmWhy: 'no_access' });
  clock += KVM_CACHE_MS - 1;
  assert.deepEqual(read(), { kvm: 'unavailable', kvmWhy: 'no_access' });
  assert.equal(asked, 1, 'not asked again inside ten minutes');
  clock += 1;
  read();
  await kvmSettled();
  assert.deepEqual(read(), { kvm: 'available' }, 'a restart that added the group shows within ten minutes');
  assert.equal(asked, 2);
});
