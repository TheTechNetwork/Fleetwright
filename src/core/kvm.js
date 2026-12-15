// Whether this box can run microVMs, measured from inside (protocol 32,
// docs/hypervisors.md "A lasting machine"). The hub's `platform` block says
// it as `kvm` (`available` or `unavailable`) and, when not, `kvmWhy`.
//
// MEASURED, NEVER INFERRED (C-5). A hypervisor that was asked for nested
// virtualization, a kernel that ships KVM and a /dev/kvm that exists are each
// a reason to expect it, and none is evidence: what the box says is what
// happened when this process, as the service user, opened /dev/kvm and asked
// KVM for a virtual machine. In order, each the first thing that stopped it:
//
//   platform    a Mac, which has no KVM
//   no_cpu      the processor shows neither vmx nor svm, which is what a
//               VM whose hypervisor does not pass virtualization through
//               looks like from inside
//   no_module   there is no /dev/kvm: the kernel has no KVM, or it is not
//               loaded
//   no_access   /dev/kvm is there and the service user may not open it:
//               not in the `kvm` group (install.sh adds it where it can)
//   no_vm       it opened, and KVM_CREATE_VM was refused
//
// A box that cannot ask (no python3, the probe did not finish, /proc
// unreadable) says nothing, which every reader takes as cannot tell.
//
// PYTHON, NOT AN ADDON: the two ioctls are one line each in Python's fcntl,
// which every Linux box this runs on has (cloud-init is written in it), and
// node has no ioctl of its own. `-I` so nothing in the working directory or
// the environment is imported.
//
// ASKED ONCE EVERY TEN MINUTES at most: a group membership changes with a
// restart of the service, and a node's nested setting with a restart of the
// node, so a fresher answer would only cost a process per health frame.

import { readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { hostOs } from './platform.js';

/** How long one measurement is believed. */
export const KVM_CACHE_MS = 10 * 60_000;

/**
 * The probe, run as `python3 -I -c`. It prints one word: `ok`, or the reason.
 * KVM_GET_API_VERSION is `_IO(0xAE, 0x00)` and answers 12 on every kernel
 * since 2.6.22; KVM_CREATE_VM is `_IO(0xAE, 0x01)` and answers a descriptor
 * for the new VM, closed again at once.
 */
export const KVM_PROBE = [
  'import errno, fcntl, os',
  'try:',
  '    f = os.open("/dev/kvm", os.O_RDWR | os.O_CLOEXEC)',
  'except OSError as e:',
  '    print("no_access" if e.errno in (errno.EACCES, errno.EPERM) else "no_module")',
  '    raise SystemExit(0)',
  'try:',
  '    if fcntl.ioctl(f, 0xAE00) != 12:',
  '        print("no_vm")',
  '    else:',
  '        os.close(fcntl.ioctl(f, 0xAE01, 0))',
  '        print("ok")',
  'except OSError:',
  '    print("no_vm")',
].join('\n');

/** Run the probe; its word, or null when it could not be run or did not answer. */
function runProbe() {
  return new Promise((resolve) => {
    execFile('python3', ['-I', '-c', KVM_PROBE], { timeout: 5_000, encoding: 'utf8' }, (error, stdout) => {
      resolve(error ? null : String(stdout || '').trim());
    });
  });
}

/**
 * One measurement.
 *
 * @param {{ platform?: string, readFile?: (p: string) => string, exists?: (p: string) => boolean, run?: () => Promise<string|null> }} [opts]
 * @returns {Promise<{ kvm?: 'available'|'unavailable', kvmWhy?: 'platform'|'no_cpu'|'no_module'|'no_access'|'no_vm' }>}
 */
export async function kvmFacts({ platform = process.platform, readFile = (p) => readFileSync(p, 'utf8'), exists = existsSync, run = runProbe } = {}) {
  if (hostOs(platform) === 'darwin') return { kvm: 'unavailable', kvmWhy: 'platform' };
  let cpuinfo;
  try {
    cpuinfo = readFile('/proc/cpuinfo');
  } catch {
    return {};
  }
  if (!/^flags\s*:.*\b(?:vmx|svm)\b/m.test(cpuinfo)) return { kvm: 'unavailable', kvmWhy: 'no_cpu' };
  if (!exists('/dev/kvm')) return { kvm: 'unavailable', kvmWhy: 'no_module' };
  const said = await run().catch(() => null);
  if (said === 'ok') return { kvm: 'available' };
  if (said === 'no_access' || said === 'no_module' || said === 'no_vm') return { kvm: 'unavailable', kvmWhy: said };
  return {};
}

/** @type {{ at: number, facts: Awaited<ReturnType<typeof kvmFacts>>, asking: Promise<void>|null }} */
const cache = { at: 0, facts: {}, asking: null };

/**
 * What the last measurement said, for the `platform` block, which is read
 * synchronously on every health frame: a measurement older than
 * KVM_CACHE_MS is started again in the background, and until it answers the
 * last one stands (none, at first, which is cannot tell).
 *
 * @param {{ now?: () => number, measure?: () => ReturnType<typeof kvmFacts> }} [opts]
 */
export function kvmNow({ now = Date.now, measure = kvmFacts } = {}) {
  if (!cache.asking && now() - cache.at >= KVM_CACHE_MS) {
    cache.at = now();
    cache.asking = Promise.resolve()
      .then(() => measure())
      .then((facts) => { cache.facts = facts; }, () => { cache.facts = {}; })
      .finally(() => { cache.asking = null; });
  }
  return { ...cache.facts };
}

/** The measurement in flight, if any, for a caller that wants to wait for it. */
export function kvmSettled() {
  return cache.asking ?? Promise.resolve();
}
