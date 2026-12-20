// A lasting machine on the box (protocol 32, docs/hypervisors.md "A lasting
// machine"): the sidecar takes it only signed by its person, the machine's
// first boot joins it as a permanent box and never runs an older join script
// into it, the join script hands it to the installer as `fleetwright join
// --token` would, and the Proxmox setup measures nested virtualization.
// The installer's /dev/kvm step is test/install-kvm.test.js.
//
//   node --test test/lasting-host.test.js
//
// Every embedded script here is RUN, with stand-ins for what only a real
// machine has, never read for a pattern alone: a script that only looked
// right is how a box never joins with nobody there to read why.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { Sidecar } from '../src/fleet/host/sidecar.js';
import { HubClient } from '../src/fleet/host/hub-client.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { LASTING_RUNCMD } from '../src/fleet/host/vm-image.js';
import { lastingCloudConfig, machineCloudConfig } from '../src/fleet/host/xo-pools.js';
import { holderCloudConfig } from '../src/fleet/host/xo-holder.js';
import { pveVendorConfig } from '../src/fleet/host/pve-pools.js';
import { startStubHub } from './helpers/stub-hub.js';

const ELI = 'eli@example.com';
const IMAGE = '0b1e8c2a-3f4d-4e5a-9b6c-7d8e9f0a1b2c';
const TOKEN = `fwj_${'a'.repeat(12)}_${'b'.repeat(48)}`;
const ROOT = new URL('..', import.meta.url).pathname;

/** A directory of the run's own, gone when the test is. @param {import('node:test').TestContext} t @param {string} name */
function scratch(t, name) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A program on PATH that records how it was run, and exits `code`. @param {string} bin @param {string} name @param {number} [code] */
function stub(bin, name, code = 0) {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${name} $*" >>"$(dirname "$0")/calls"\nexit ${code}\n`);
  chmodSync(file, 0o755);
}

let seq = 0;
/** @param {Record<string, unknown>} [params] */
const ask = (params = {}) => ({
  v: PROTOCOL_VERSION, kind: 'intent', id: `idem-lasting-${String(++seq).padStart(4, '0')}`, verb: 'lasting',
  params: { op: 'make', name: 'lab-box', template: IMAGE, cpus: 4, memory: 8, token: TOKEN, ...params }, actor: ELI, issuedAt: Date.now(),
});

test('a box makes or removes a lasting machine only as its person signed it, whatever its mode, and asks its pools for nothing else', async (t) => {
  const stubHub = await startStubHub({});
  t.after(() => stubHub.close());
  /** @type {any[]} */
  const asked = [];
  const pools = {
    held: new Map(),
    holdsAny: () => true,
    report: () => [],
    refresh: async () => {},
    adopt: (/** @type {any} */ a) => a,
    makeLasting: async (/** @type {any} */ a) => (asked.push(['make', a]), { ok: true, text: 'Making lab-box on pve.lan:8006… It joins the fleet in about ten minutes.' }),
    removeLasting: async (/** @type {any} */ a) => (asked.push(['remove', a]), { ok: true, text: 'lab-box is removed from pve.lan:8006, its disk with it.' }),
  };
  const say = { verdict: /** @type {string|null} */ ('unsigned') };
  const sidecar = new Sidecar({
    hub: new HubClient({ baseUrl: stubHub.baseUrl, token: null, readTimeoutMs: 2000 }),
    transport: /** @type {any} */ ({ origin: 'https://coord.example.workers.dev/x', onMessage() {}, send() {}, start: async () => true, stop: async () => true }),
    hostId: 'ops-box',
    healthIntervalMs: 0,
    watch: false,
    xoPools: /** @type {any} */ (pools),
    edgeWatch: /** @type {any} */ ({ reportFor: () => null, start() {}, stop() {} }),
    xoStateDir: scratch(t, 'lasting-sidecar'),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  sidecar.intentKeys = /** @type {any} */ ({
    check: async () => ({ verdict: say.verdict }),
    isSigner: () => true, problem: null, directory: new Set([ELI]), current: new Set([ELI]),
    report: () => ({ keys: 1, keysAt: null, checked: {} }),
  });
  sidecar.coordinatorSpeaks = PROTOCOL_VERSION;
  for (const [verdict, words] of /** @type {Array<[string|null, RegExp]>} */ ([
    ['unsigned', /this one was not \(unsigned\)\. Nothing was made\.$/],
    ['delegated', /a delegation does not carry it\. Nothing was made\.$/],
    [null, /cannot check anybody’s signature right now/],
  ])) {
    say.verdict = verdict;
    const r = await sidecar.handle(ask());
    assert.equal(r.ok, false, String(verdict));
    assert.equal(r.error?.code, 'signature_required');
    assert.match(r.text, words);
  }
  say.verdict = 'delegated';
  assert.match((await sidecar.handle({ ...ask(), params: { op: 'remove', name: 'lab-box' } })).text, /a delegation does not carry it\. Nothing was removed\.$/);
  assert.deepEqual(asked, [], 'no pool was asked for any of those');
  assert.deepEqual(stubHub.commands, [], 'and the hub was never sent a line');

  say.verdict = 'signed';
  const made = await sidecar.handle(ask());
  assert.equal(made.ok, true, made.text);
  assert.deepEqual(asked[0], ['make', { owner: ELI, name: 'lab-box', template: IMAGE, token: TOKEN, cpus: 4, memory: 8, disk: null, network: null, coordinatorUrl: 'https://coord.example.workers.dev' }]);
  const removed = await sidecar.handle({ ...ask(), params: { op: 'remove', name: 'lab-box' } });
  assert.equal(removed.ok, true, removed.text);
  assert.deepEqual(asked[1], ['remove', { owner: ELI, name: 'lab-box' }]);
});

/**
 * install/fleetwright-vm-join with every path it writes or reads under `root`,
 * and stand-ins for the commands only a machine has, the installer included.
 *
 * `fleet` is how the installer's join ended, as the sidecar leaves it beside
 * its key (src/fleet/host/vm-join.js, joinWithToken): `named`, the fleet
 * answered with the machine's name; `silent`, nothing answered and the token
 * is kept for the service; `refused`, the fleet said no and the token is
 * gone. The installer ends 0 after each.
 *
 * `drive` is what `blkid -L cidata` finds, standing in for the cloud-init
 * drive: a file, or a device of the kernel's own, because a block device is
 * the one thing here nothing but root can make. So the script's "is it a
 * block device" is asked as "is it there", and `readOnly` is what `blockdev
 * --getro` says of it. `dd` and the search are the machine's own.
 *
 * @param {import('node:test').TestContext} t @param {Record<string, unknown>|string} join  the join file, or its text
 * @param {{ kvm?: boolean, fleet?: 'named'|'silent'|'refused', drive?: string|null, readOnly?: boolean }} [opts]
 */
function joinScript(t, join, { kvm = false, fleet = 'named', drive = null, readOnly = false } = {}) {
  const root = scratch(t, 'lasting-join');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const c of ['blkid', 'hostnamectl', 'modprobe', 'shutdown', 'systemctl', 'fleetwright']) stub(bin, c, c === 'blkid' ? 1 : 0);
  const at = (/** @type {string} */ p) => path.join(root, p);
  if (drive) {
    writeFileSync(path.join(bin, 'blkid'), `#!/bin/sh\n[ "$1 $2" = "-L cidata" ] || exit 1\nprintf '%s\\n' '${drive}'\n`, { mode: 0o755 });
    writeFileSync(path.join(bin, 'blockdev'), `#!/bin/sh\n[ "$1" = --getro ] || exit 1\necho ${readOnly ? 1 : 0}\n`, { mode: 0o755 });
  }
  // For the join that is not lasting: install(1) without the owner only root
  // may give a file, and the /etc it reads the sidecar's unit from and writes
  // its environment in.
  writeFileSync(path.join(bin, 'install'), '#!/bin/bash\na=()\nwhile [ $# -gt 0 ]; do if [ "$1" = -o ]; then shift 2; else a+=("$1"); shift; fi; done\nexec /usr/bin/install "${a[@]}"\n', { mode: 0o755 });
  mkdirSync(at('etc/systemd/system'), { recursive: true });
  writeFileSync(at('etc/systemd/system/fleetwright-sidecar.service'), '[Service]\nUser=fleetwright-sidecar\n');
  const installer = at('usr/local/lib/fleetwright-sidecar/current/install/install.sh');
  mkdirSync(path.dirname(installer), { recursive: true });
  // The installer: what it was run with, and what its join left behind.
  const state = at('var/lib/fleetwright-sidecar');
  const left = { named: `printf '{"hostId":"lab-box"}\\n' >"${state}/host-id.json"`, silent: `printf '{"v":1}\\n' >"${state}/join.json"`, refused: ':' }[fleet];
  writeFileSync(installer, `env | grep '^FLEETWRIGHT_' | sort >"${at('installer-env')}"\nprintf '%s\\n' "$*" >"${at('installer-args')}"\nmkdir -p "${state}"\n${left}\n`);
  if (kvm) writeFileSync(at('dev-kvm'), '');
  mkdirSync(at('run/fleetwright'), { recursive: true });
  writeFileSync(at('run/fleetwright/join.json'), typeof join === 'string' ? join : JSON.stringify(join));
  const script = readFileSync(path.join(ROOT, 'install/fleetwright-vm-join'), 'utf8')
    .replaceAll('[ -b "$drive" ]', '[ -e "$drive" ]')
    .replaceAll('/usr/local/lib/fleetwright-sidecar', at('usr/local/lib/fleetwright-sidecar'))
    .replaceAll('/opt/fleetwright', at('opt/fleetwright'))
    .replaceAll('/usr/lib/fleetwright', at('usr/lib/fleetwright'))
    .replaceAll('/var/lib/fleetwright-sidecar', at('var/lib/fleetwright-sidecar'))
    .replaceAll('/etc/', `${at('etc')}/`)
    .replaceAll('/dev/kvm', at('dev-kvm'));
  writeFileSync(at('vm-join'), script);
  const run = (/** @type {string[]} */ args) => spawnSync('bash', [at('vm-join'), ...args], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  const calls = () => (existsSync(path.join(bin, 'calls')) ? readFileSync(path.join(bin, 'calls'), 'utf8').trim().split('\n') : []);
  return { root, at, run, calls };
}

test('a lasting join runs the installer as `fleetwright join --token` does, names the machine, and never powers it off', (t) => {
  const j = joinScript(t, { v: 1, coordinator: 'https://fleet.example.com', token: TOKEN, hostId: 'lab-box', lasting: 1, grants: { upgrades: true, reboot: false } });
  const r = j.run([j.at('run/fleetwright/join.json')]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /joined https:\/\/fleet\.example\.com as lab-box, a lasting machine; it has no end/);
  assert.deepEqual(readFileSync(j.at('installer-env'), 'utf8').trim().split('\n'), [
    'FLEETWRIGHT_ASK_NONE=1',
    'FLEETWRIGHT_COORDINATOR_URL=https://fleet.example.com',
    'FLEETWRIGHT_GRANT_REBOOT=off',
    'FLEETWRIGHT_GRANT_UPGRADES=on',
    'FLEETWRIGHT_HOST_ID=lab-box',
    `FLEETWRIGHT_JOIN_TOKEN=${TOKEN}`,
  ]);
  assert.equal(readFileSync(j.at('installer-args'), 'utf8').trim(), '--wizard');
  assert.equal(existsSync(j.at('run/fleetwright/join.json')), false, 'the token left the file before the installer ran');
  assert.ok(j.calls().includes('hostnamectl set-hostname lab-box'));
  assert.ok(j.calls().some((c) => c.startsWith('modprobe kvm_')), 'no /dev/kvm: the module is loaded');
  assert.ok(!j.calls().some((c) => c.startsWith('shutdown') || c.startsWith('systemctl')), 'nothing scheduled its end, and the installer starts the services');
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'the token is never printed');
});

test('a lasting join says joined only once the fleet has named the machine: no answer is said as still asking, a refusal as not joined', (t) => {
  // The installer ends 0 after all three, and this said "joined" after each.
  // Found by scripts/lasting-smoke.mjs: the installer's own try got no answer
  // and the console read joined before the machine was let in.
  const join = { v: 1, coordinator: 'https://fleet.example.com', token: TOKEN, hostId: 'lab-box', lasting: 1 };
  const silent = joinScript(t, join, { fleet: 'silent' });
  const waiting = silent.run([silent.at('run/fleetwright/join.json')]);
  assert.equal(waiting.status, 0, waiting.stderr + waiting.stdout);
  assert.match(waiting.stdout, /^fleetwright-vm-join: https:\/\/fleet\.example\.com has not answered, so lab-box has not joined yet\. It is installed and has no end; its sidecar keeps asking with the join token, which the fleet takes for an hour from when the machine was made$/m);
  assert.doesNotMatch(waiting.stdout, /joined https/, 'a machine nothing answered is not said to have joined');
  const refused = joinScript(t, join, { fleet: 'refused' });
  const no = refused.run([refused.at('run/fleetwright/join.json')]);
  assert.equal(no.status, 1, 'a refused join is a first boot that failed');
  assert.match(no.stdout, /^fleetwright-vm-join: https:\/\/fleet\.example\.com refused the join token, so lab-box did not join\. The installer's log above says why; remove it from the hypervisor's page and make it again$/m);
  assert.doesNotMatch(no.stdout, /joined https/);
  for (const j of [silent, refused]) assert.ok(!j.calls().some((c) => c.startsWith('shutdown')), 'and neither powers the machine off: it is still a lasting machine’s VM');
});

test('a join that is not lasting is the temporary machine’s, and a malformed lasting one is refused before anything runs', (t) => {
  const bad = joinScript(t, { v: 1, coordinator: 'https://fleet.example.com', token: 'fwj_nope', hostId: 'lab-box', lasting: 1 });
  const r = bad.run([bad.at('run/fleetwright/join.json')]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /the join file's token is not a join token/);
  assert.equal(existsSync(bad.at('installer-env')), false);
  const named = joinScript(t, { v: 1, coordinator: 'https://fleet.example.com', token: TOKEN, hostId: 'Lab_Box', lasting: 1 }, { kvm: true });
  assert.equal(named.run([named.at('run/fleetwright/join.json')]).status, 1, 'a name no lasting machine can have');
  // --can: lasting yes, anything else no, and nothing touched either way.
  assert.equal(named.run(['--can', 'lasting']).status, 0);
  assert.equal(named.run(['--can', 'teleport']).status, 1);
  assert.deepEqual(named.calls(), []);
});

/** The join file a cloud-config writes, as cloud-init writes it: the line under its `content: |`. @param {string} config */
function joinFileOf(config) {
  const lines = config.split('\n');
  return `${lines[lines.indexOf('    content: |', lines.indexOf('  - path: /run/fleetwright/join.json')) + 1].trim()}\n`;
}

/** What the script said about the drive: every line of its own that names it. @param {{ stdout: string }} r */
const saidOfDrive = (r) => r.stdout.split('\n').filter((l) => l.includes('cloud-init drive'));

const LASTING_DRIVE = lastingCloudConfig({ name: 'lab-box', coordinatorUrl: 'https://fleet.example.com', token: TOKEN });
const WHO_READS = 'where root here and whoever can read this machine\'s disks on the hypervisor can read it until the drive is taken off the machine';

test('the join script says it wiped the cloud-init drive when the write took, and the join is gone from it', (t) => {
  // Xen Orchestra's drive: a disk, holding the cloud-config the box wrote.
  const drive = path.join(scratch(t, 'cidata'), 'drive');
  writeFileSync(drive, LASTING_DRIVE);
  const j = joinScript(t, joinFileOf(LASTING_DRIVE), { drive });
  const r = j.run([j.at('run/fleetwright/join.json')]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(saidOfDrive(r), ['fleetwright-vm-join: wiped the cloud-init drive']);
  assert.ok(!readFileSync(drive).includes(TOKEN), 'and it was: the token is not on the drive any more');
});

test('a cloud-init drive that refuses the write is never said to be wiped, and the machine still joins', { skip: !existsSync('/dev/full') && 'needs /dev/full, a device that refuses every write' }, (t) => {
  // It said "wiped the cloud-init drive" whatever dd answered (C-5): on
  // Proxmox VE the drive is a CD-ROM and the write never takes. /dev/full
  // refuses the write for root too, which a file's mode does not.
  const j = joinScript(t, joinFileOf(LASTING_DRIVE), { drive: '/dev/full' });
  const r = j.run([j.at('run/fleetwright/join.json')]);
  assert.deepEqual(saidOfDrive(r), ['fleetwright-vm-join: could not wipe the cloud-init drive /dev/full: the write failed; a search of it did not find the join this machine was given']);
  assert.equal(r.status, 0, 'a drive it could not wipe does not stop the join');
  assert.match(r.stdout, /joined https:\/\/fleet\.example\.com as lab-box, a lasting machine/);
});

test('a read-only cloud-init drive is said as not wiped and left alone, with whether the join was found on it and which', (t) => {
  const dir = scratch(t, 'cidata');
  let n = 0;
  /** @param {string} content @param {string} join @param {string} said */
  const boot = (content, join, said) => {
    const drive = path.join(dir, `drive-${++n}`);
    writeFileSync(drive, content);
    const j = joinScript(t, join, { drive, readOnly: true });
    const r = j.run([j.at('run/fleetwright/join.json')]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(saidOfDrive(r), [`fleetwright-vm-join: the cloud-init drive ${drive} is read-only, so it was not wiped${said}`]);
    assert.equal(readFileSync(drive, 'utf8'), content, 'nothing was written to it');
  };
  // PROXMOX VE, a session's machine or a lasting one: the drive holds the
  // snippet every clone boots with, and the join came in the SMBIOS serial.
  boot(pveVendorConfig(), joinFileOf(LASTING_DRIVE), '; a search of it did not find the join this machine was given');
  // A DRIVE THAT DOES HOLD IT, by what each kind of machine joins with: the
  // cloud-config each box's own code writes (a cluster's own machine is given
  // its pin this way on Proxmox VE too, install/fleetwright-pve-setup).
  boot(LASTING_DRIVE, joinFileOf(LASTING_DRIVE), `, with the join token still on it, ${WHO_READS}`);
  const session = machineCloudConfig({ name: 'vm-0123456789ab', coordinatorUrl: 'https://fleet.example.com', ticket: `fwt_${'0'.repeat(12)}_${'c'.repeat(48)}`, owner: ELI, minutes: 60 });
  boot(session, joinFileOf(session), `, with the ticket still on it, ${WHO_READS}`);
  const holder = holderCloudConfig({ hostId: 'holder-0a1b2c', pin: '123456', coordinatorUrl: 'https://fleet.example.com', address: 'xo.example.com', secret: 'ab'.repeat(32) });
  boot(holder, joinFileOf(holder), `, with the pin and the secret still on it, ${WHO_READS}`);
});

/**
 * LASTING_RUNCMD as cloud-init runs it, `sh -c` on the block, with the join
 * script a stand-in that says whether it can join a lasting machine.
 *
 * @param {import('node:test').TestContext} t @param {Record<string, unknown>} join @param {boolean} can
 */
function firstBoot(t, join, can) {
  const root = scratch(t, 'lasting-boot');
  const at = (/** @type {string} */ p) => path.join(root, p);
  mkdirSync(at('run/fleetwright'), { recursive: true });
  mkdirSync(at('usr/local/sbin'), { recursive: true });
  writeFileSync(at('run/fleetwright/join.json'), JSON.stringify(join));
  writeFileSync(at('ttyS0'), '');
  // An image from before lasting machines reads `--can` as a missing file.
  writeFileSync(at('usr/local/sbin/fleetwright-vm-join'), `#!/bin/sh\nif [ "$1" = --can ]; then exit ${can ? 0 : 1}; fi\nprintf '%s\\n' "$*" >"${at('ran')}"\n`);
  chmodSync(at('usr/local/sbin/fleetwright-vm-join'), 0o755);
  const block = LASTING_RUNCMD.split('\n').slice(1).map((l) => l.replace(/^ {4}/, '')).join('\n')
    .replaceAll('/run/fleetwright', at('run/fleetwright'))
    .replaceAll('/usr/local/sbin', at('usr/local/sbin'))
    .replaceAll('/opt/fleetwright', at('opt/fleetwright'))
    .replaceAll('/etc/apt', at('etc/apt'))
    .replaceAll('/dev/ttyS0', at('ttyS0'));
  const r = spawnSync('sh', ['-c', block], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  return { r, at, ran: existsSync(at('ran')) ? readFileSync(at('ran'), 'utf8').trim() : null, console: readFileSync(at('ttyS0'), 'utf8') };
}

test('a first boot runs a join script into a lasting join only if it says it can, and says why on the console when not', (t) => {
  const lasting = { v: 1, coordinator: 'https://fleet.example.com', token: TOKEN, hostId: 'lab-box', lasting: 1 };
  const able = firstBoot(t, lasting, true);
  assert.equal(able.r.status, 0, able.r.stderr);
  assert.equal(able.ran, able.at('run/fleetwright/join.json'));
  const old = firstBoot(t, lasting, false);
  assert.equal(old.r.status, 1);
  assert.equal(old.ran, null, 'an old join script would have powered it off in an hour, so it is not run');
  assert.equal(old.console, "fleetwright-join: this image's Fleetwright is too old to join as a lasting machine; rebuild the image\n");
  assert.equal(existsSync(old.at('run/fleetwright/join.json')), false, 'and the token it will never spend is gone');
  // A temporary machine's join goes to the join script as it always did.
  const temporary = firstBoot(t, { v: 1, coordinator: 'https://fleet.example.com', ticket: `fwt_${'1'.repeat(12)}_${'2'.repeat(48)}`, owner: ELI, minutes: 380 }, false);
  assert.equal(temporary.r.status, 0, temporary.r.stderr);
  assert.equal(temporary.ran, temporary.at('run/fleetwright/join.json'));
});

test('the Proxmox setup measures nested virtualization from KVM’s own module, and says not measured, never off, without one', (t) => {
  const script = readFileSync(path.join(ROOT, 'install/fleetwright-pve-setup'), 'utf8');
  const fn = /\nnested_of\(\) \{[\s\S]*?\n\}\n/.exec(script)?.[0];
  assert.ok(fn);
  const root = scratch(t, 'lasting-nested');
  const said = (/** @type {Record<string, string>} */ modules) => {
    rmSync(path.join(root, 'sys'), { recursive: true, force: true });
    for (const [m, v] of Object.entries(modules)) {
      mkdirSync(path.join(root, `sys/module/kvm_${m}/parameters`), { recursive: true });
      writeFileSync(path.join(root, `sys/module/kvm_${m}/parameters/nested`), `${v}\n`);
    }
    return spawnSync('bash', ['-c', `${fn}\nnested_of "$1"`, 'x', root], { encoding: 'utf8' }).stdout;
  };
  assert.equal(said({ intel: 'Y' }), 'intel on\n');
  assert.equal(said({ intel: 'N' }), 'intel off\n');
  assert.equal(said({ amd: '1' }), 'amd on\n');
  assert.equal(said({ amd: '0' }), 'amd off\n');
  assert.equal(said({}), '', 'no KVM module loaded: not measured');
});
