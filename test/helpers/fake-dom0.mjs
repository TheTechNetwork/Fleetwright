// A pool master's own domain, for test/xo-watchdog.test.js: `xe` and the few
// block-device tools adding the watchdog uses (lsblk, blkid, mount, umount,
// mountpoint, chroot), each a shell wrapper the test writes that runs this
// file with its role first.
//
// WHAT IT HOLDS TO, because xo-watchdog.js depends on these and a fake that
// shrugged at them would prove nothing:
//
//   - a VM's power state moves only on vm-shutdown and vm-start, and a disk
//     is plugged into the pool master's domain only between vbd-create and
//     vbd-destroy;
//   - a VBD may not be plugged while the VM whose disk it is runs, as XAPI
//     refuses a disk attached read-write twice;
//   - a filesystem is mounted at the place it was mounted, and mountpoint
//     says so; mounting for writing is recorded apart from read-only;
//   - chroot sees only what was written under the root it is given;
//   - a disk's partitions are listed only after `partsAfter` listings of it,
//     as the kernel and udev make them a moment after the disk, and a
//     partition's type is what `types` says, so a disk of LVM can be one;
//   - a VM's blocked_operations refuse the operations they name with
//     OPERATION_BLOCKED, as Xen Orchestra's "Protect from accidental
//     shutdown" makes them, until a key is removed; and a VM that is running
//     is refused a start (VM_BAD_POWER_STATE).
//
// Every call is appended to the log, so a test can say what was asked, and
// in which order.

import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [role, ...argv] = process.argv.slice(2);
const statePath = String(process.env.FAKE_DOM0_STATE);
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const save = () => writeFileSync(statePath, JSON.stringify(state));
appendFileSync(state.log, `${JSON.stringify({ role, argv })}\n`);

/** @param {string} why */
const refuse = (why, code = 1) => {
  process.stderr.write(`${why}\n`);
  process.exit(code);
};
/** `key=value` arguments, as xe takes them. */
const kv = Object.fromEntries(argv.filter((a) => a.includes('=')).map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
const out = (/** @type {string} */ s) => process.stdout.write(`${s}\n`);

if (role === 'xe') xe(argv[0]);
else if (role === 'lsblk') lsblk();
else if (role === 'blkid') out(state.types?.[argv.at(-1)] ?? (argv.at(-1) === state.rootPart ? state.fs : ''));
else if (role === 'udevadm') process.exit(0);
else if (role === 'mount') mount();
else if (role === 'umount') umount();
else if (role === 'mountpoint') process.exit(state.mounts[argv.at(-1)] ? 0 : 1);
else if (role === 'chroot') chroot();

/** @param {string} cmd */
function xe(cmd) {
  const vm = state.vms[kv.uuid];
  switch (cmd) {
    case 'pool-list': return out('pool-1');
    case 'pool-param-get': return out('host-master');
    case 'host-param-get': return out('192.0.2.1');
    case 'vm-list': {
      if (kv['is-control-domain'] === 'true') return out('dom0-uuid');
      const ids = Object.keys(state.vms).filter((id) => !kv['name-label'] || state.vms[id].name === kv['name-label']);
      return out(ids.join(','));
    }
    case 'vm-param-get': {
      if (!vm) refuse(`The uuid you supplied was invalid.`);
      const p = kv['param-name'];
      if (p === 'networks') return out(vm.running ? vm.networks : '');
      if (p === 'power-state') return out(vm.running ? 'running' : 'halted');
      if (p === 'name-label') return out(vm.name);
      if (p === 'blocked-operations') {
        const blocked = vm.blocked ?? {};
        if (!kv['param-key']) return out(Object.entries(blocked).map(([k, v]) => `${k}: ${v}`).join('; '));
        if (!(kv['param-key'] in blocked)) refuse(`Key ${kv['param-key']} not found in map`);
        return out(blocked[kv['param-key']]);
      }
      return refuse(`no param ${p}`);
    }
    case 'vm-param-remove':
      if (kv['param-name'] !== 'blocked-operations') refuse(`no map ${kv['param-name']}`);
      if (state.liftRefuses) refuse('You do not have the required permissions to perform this operation.');
      delete vm.blocked?.[kv['param-key']];
      return save();
    case 'vm-param-set': {
      const set = argv.find((a) => a.startsWith('blocked-operations:'));
      if (!set) refuse('fake xe: only blocked-operations is set here');
      if (state.protectRefuses) refuse('The server failed to handle your request, due to an internal error.');
      const [op, ...value] = set.slice('blocked-operations:'.length).split('=');
      vm.blocked = { ...vm.blocked, [op]: value.join('=') };
      return save();
    }
    case 'vm-shutdown':
      if (vm.blocked?.clean_shutdown !== undefined) refuse(`You attempted an operation that was explicitly blocked (see the blocked_operations field of the given object).\nref: ${kv.uuid} (${vm.name})\ncode: ${vm.blocked.clean_shutdown}`);
      if (state.shutdownRefuses) refuse('VM_FAILED_SHUTDOWN_ACKNOWLEDGMENT');
      vm.running = false;
      return save();
    case 'vm-start':
      if (vm.running) refuse('You attempted an operation on a VM that was not in an appropriate power state at the time; for example, you attempted to start a VM that was already running.');
      if (vm.blocked?.start !== undefined) refuse(`You attempted an operation that was explicitly blocked (see the blocked_operations field of the given object).\nref: ${kv.uuid} (${vm.name})\ncode: ${vm.blocked.start}`);
      if (state.vbd) refuse('VDI_IN_USE: the disk is attached elsewhere');
      if (state.startRefuses) refuse('HOST_NOT_ENOUGH_FREE_MEMORY');
      vm.running = true;
      return save();
    case 'vbd-list': {
      const v = state.vms[kv['vm-uuid']];
      return out(v ? v.vdi : '');
    }
    case 'vdi-param-get': return out('sr-1');
    case 'pbd-list': return out(state.srUnreachable ? '' : 'pbd-1');
    case 'vbd-create': {
      const owner = Object.values(state.vms).find((/** @type {any} */ v) => v.vdi === kv['vdi-uuid']);
      if (owner?.running) refuse('VDI_IN_USE: the VDI is attached read-write to a running VM');
      state.vbd = 'vbd-9';
      save();
      return out('vbd-9');
    }
    case 'vbd-plug': state.plugged = true; return save();
    case 'vbd-param-get': return out('xvdb');
    case 'vbd-unplug': state.plugged = false; return save();
    case 'vbd-destroy':
      if (state.plugged) refuse('VBD still plugged');
      state.vbd = null;
      return save();
    default: return refuse(`fake xe: nothing for ${cmd}`);
  }
}

function lsblk() {
  if (!state.vbd || !state.plugged) process.exit(32);
  if (argv.includes('-lnpo')) {
    state.listed = (state.listed ?? 0) + 1;
    save();
    const parts = state.parts ?? [state.rootPart];
    return out(state.listed > (state.partsAfter ?? 0) ? ['/dev/xvdb', ...parts].join('\n') : '/dev/xvdb');
  }
}

function mount() {
  if (argv[0] === '--bind') {
    state.mounts[argv[2]] = 'bind';
    return save();
  }
  const ro = argv[0] === '-o' && argv[1] === 'ro';
  const [dev, at] = argv.slice(ro ? 2 : 0);
  if (dev !== state.rootPart) refuse(`mount: ${dev}: wrong fs type`, 32);
  if (!ro && state.mountRefuses) refuse('mount: cannot mount read-write: unsupported feature(s)', 32);
  // THE VM'S FILESYSTEM, as it is to be found: Xen Orchestra built from source.
  // `layout: 'image'` is the prebuilt image xo-vm-import.sh brings: the
  // installer in /opt/XenOrchestraInstallerUpdater, no /opt/xo-installer, and
  // /opt/xo/xo-server the absolute link the installer makes, which points
  // nowhere when followed from outside the VM.
  if (state.layout === 'image') {
    const build = 'opt/xo/xo-builds/xen-orchestra-202612010000/packages/xo-server';
    for (const d of [build, 'opt/XenOrchestraInstallerUpdater', 'root', 'dev', 'proc']) mkdirSync(path.join(at, d), { recursive: true });
    rmSync(path.join(at, 'opt/xo/xo-server'), { force: true });
    symlinkSync(`/${build}`, path.join(at, 'opt/xo/xo-server'));
  } else {
    for (const d of ['opt/xo-installer', 'root', 'dev', 'proc']) mkdirSync(path.join(at, d), { recursive: true });
  }
  state.mounts[at] = ro ? 'ro' : 'rw';
  state.everRw = state.everRw || !ro;
  save();
}

function umount() {
  const at = argv.at(-1);
  if (!state.mounts[at]) refuse(`umount: ${at}: not mounted`, 32);
  if (state.mounts[at] !== 'bind' && Object.keys(state.mounts).some((m) => m !== at && m.startsWith(`${at}/`))) refuse(`umount: ${at}: target is busy`, 32);
  delete state.mounts[at];
  save();
}

function chroot() {
  const [root, ...cmd] = argv;
  if (state.mounts[root] !== 'rw') refuse(`chroot: ${root} is not the filesystem, mounted for writing`, 125);
  const stage = path.join(root, 'root', 'fleetwright-watchdog');
  // WHAT THE SCRIPT WAS HANDED, kept for the test, as the VM would keep it.
  rmSync(state.seen, { recursive: true, force: true });
  if (existsSync(stage)) cpSync(stage, state.seen, { recursive: true });
  state.ran = cmd;
  save();
  process.stdout.write(state.chrootSays);
  process.exit(state.chrootCode);
}
