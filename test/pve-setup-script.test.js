// THE SETUP SCRIPT ITSELF, run: install/fleetwright-pve-setup against
// stand-ins for Proxmox's own commands that keep what they are told. The
// other tests hold its text to the code that relies on it; this one runs it.
//
// Written after a real run stopped in the firewall step "without saying why":
// the pvesh wrapper waited on "$!", which bash had not set, and under `set -u`
// that ended the script on its first pvesh call, past the ERR trap, with no
// fleetwright-error line for the phone to show. A text check could not see it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../install/fleetwright-pve-setup', import.meta.url));
const ready = spawnSync('perl', ['-MJSON::PP', '-e', '1']).status === 0;
const skip = !ready && 'needs perl with JSON::PP, as every Proxmox node has';

/**
 * A node: its commands, and the firewall group's state in files. Anything
 * the script asks that these do not know fails, as an unknown call would.
 *
 * @param {{ group?: boolean, rules?: number }} [start]
 */
function node({ group = false, rules = 0 } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-script-'));
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  spawnSync('mkdir', ['-p', bin, state]);
  if (group) writeFileSync(path.join(state, 'group'), '');
  writeFileSync(path.join(state, 'rules'), String(rules));
  const tools = {
    pvesh: `S='${state}'
echo "pvesh $*" >> "$S/log"
case "$1 $2" in
  "get /cluster/firewall/groups") [ -f "$S/group" ] && echo '[{"group":"fleetwright-fence"}]' || echo '[]' ;;
  "create /cluster/firewall/groups") [ -f "$S/group" ] && { echo "group 'fleetwright-fence' already exists" >&2; exit 255; }; : > "$S/group" ;;
  "get /cluster/firewall/groups/fleetwright-fence") n=$(cat "$S/rules"); printf '['; i=0; while [ $i -lt $n ]; do [ $i -gt 0 ] && printf ','; printf '{"pos":%d}' $i; i=$((i+1)); done; echo ']' ;;
  "delete /cluster/firewall/groups/fleetwright-fence/0") echo $(( $(cat "$S/rules") - 1 )) > "$S/rules" ;;
  "create /cluster/firewall/groups/fleetwright-fence") echo $(( $(cat "$S/rules") + 1 )) > "$S/rules" ;;
  "get /cluster/firewall/options") echo '{"enable":1}' ;;
  *) echo "the stand-in has no pvesh $*" >&2; exit 255 ;;
esac`,
    pveum: `case "$*" in
  "pool list --output-format json") echo '[]' ;;
  "role list --output-format json") echo '[]' ;;
  "user list --output-format json") echo '[]' ;;
  "user token add"*) echo '{"value":"0b8e6f0e-6a3e-4c55-9f4c-7c5d2b1a9e01"}' ;;
esac`,
    pvesm: 'echo "Name Type Status"; echo "local-lvm lvmthin active"',
    pveversion: 'echo "pve-manager/9.0.3/0000 (running kernel: 6.14.8-2-pve)"',
    hostname: '[ "$1" = -I ] && echo 10.69.10.10 || echo pve1',
    // ROOT, as the script insists on being run: nothing in these steps
    // touches the machine itself, only the stand-ins.
    id: '[ "$1" = -u ] && echo 0 || command id "$@"',
    ip: 'exit 0',
    qm: 'exit 0',
    pct: 'exit 0',
    pvenode: 'exit 0',
    systemctl: 'exit 0',
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  /** @param {string} [script] */
  const run = (script = SCRIPT) => {
    const r = spawnSync('bash', [script, '--coordinator', 'https://fleet.example.com', '--no-image'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      timeout: 60_000,
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return {
    dir,
    run,
    rules: () => Number(readFileSync(path.join(state, 'rules'), 'utf8')),
    asked: () => (existsSync(path.join(state, 'log')) ? readFileSync(path.join(state, 'log'), 'utf8') : ''),
  };
}

/** @param {string} out */
const steps = (out) => out.split('\n').filter((l) => l.startsWith('fleetwright-step: ')).map((l) => l.slice(18));

test('the firewall step makes its group on a new cluster and remakes its rules on one it set up before', { skip }, () => {
  for (const start of [{}, { group: true, rules: 10 }, { group: true, rules: 3 }]) {
    const n = node(start);
    const { out } = n.run();
    assert.ok(!/unbound variable/.test(out), out);
    assert.deepEqual(steps(out).slice(0, 5), ['pool', 'user', 'token', 'fence', 'networks'], `${JSON.stringify(start)}\n${out}`);
    // Ten rules, whatever it found: SSH in, DHCP and DNS out, six private ranges dropped.
    assert.equal(n.rules(), 10, JSON.stringify(start));
    assert.equal(/create \/cluster\/firewall\/groups --group/.test(n.asked()), !start.group, 'the group was made again, or not made');
  }
});

test('every way the script stops says why, even one that skips the ERR trap', { skip }, () => {
  // A call the stand-in does not know (the first in the networks step) is a
  // failure in Proxmox's own words.
  const n = node();
  const failed = n.run();
  assert.equal(failed.code, 1);
  assert.match(failed.out, /^fleetwright-error: the stand-in has no pvesh .* \(line \d+\)$/m);
  // AN UNSET VARIABLE ends bash under `set -u` without the ERR trap: what the
  // first real run hit. The script, with one read of a variable nothing sets
  // put in after the token step, still leaves a reason.
  const broken = path.join(n.dir, 'broken');
  writeFileSync(broken, readFileSync(SCRIPT, 'utf8').replace('\nstep fence\n', '\nstep fence\n: "$NOTHING_SETS_THIS"\n'));
  const silent = node().run(broken);
  assert.notEqual(silent.code, 0);
  assert.match(silent.out, /unbound variable/);
  const said = silent.out.split('\n').filter((l) => l.startsWith('fleetwright-error: '));
  assert.equal(said.length, 1, silent.out);
  assert.match(said[0], /stopped unexpectedly \(exit \d+\)/);
});

// A GREP THAT FINDS NOTHING IS NOT AN ERROR. Every "$(grep ...)" and "$(sed ...)" the script
// reads a file with, run as the script runs it (set -Eeuo pipefail, its ERR
// trap) against files with nothing in them yet: the image step's console
// before the build's first marker. Each printed "fleetwright-error: tail -n
// 1 failed" on a real run that then succeeded; the route through a machine
// ends the setup on any error line, so that run would have failed there.
test('the script reading a file that does not say anything yet is not an error', () => {
  const script = readFileSync(SCRIPT, 'utf8');
  const lines = script.split('\n').filter((l) => !/^\s*#/.test(l) && (l.includes('"$(grep') || l.includes('"$(sed')));
  assert.ok(lines.length >= 5, `found ${lines.length} of the script's greps`);
  const errorish = /^BUILD_ERR=.*$/m.exec(script)?.[0];
  assert.ok(errorish, 'the script no longer says what reads as an error');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-grep-'));
  const empty = path.join(dir, 'empty');
  writeFileSync(empty, '');
  for (const line of lines) {
    const from = (line.includes('"$(grep') ? line.indexOf('"$(grep') : line.indexOf('"$(sed')) + 1;
    const sub = line.slice(from, line.lastIndexOf(')"') + 1);
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; trap 'echo "ERR at $BASH_COMMAND"' ERR; ${errorish}; console=${empty}; LAST_ERR=${empty}; v="${sub}"; echo "ok[$v]"`], { encoding: 'utf8' });
    assert.equal(r.stdout, 'ok[]\n', `${sub}\n${r.stdout}${r.stderr}`);
  }
});

// THE SCRIPT FINDS ITS IMAGE AND ITS UNFINISHED BUILDS by their tags, read
// where Proxmox gives tags: /cluster/resources. It once read /pools/<pool>,
// whose members Proxmox gives no tags (pve-manager, PVE/API2/Pool.pm), so the
// first real node's template was never found and the next run built another.
// The script's own `tagged`, run against an answer shaped as Proxmox's.
test('the script finds its templates and its builds by tag, in its own pool only', { skip }, () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const fn = /^tagged\(\) \{\n[\s\S]*?\n\}\n/m.exec(text)?.[0];
  assert.ok(fn, 'the script has no tagged()');
  assert.ok(!/\/pools\/\$POOL"? --output-format/.test(text), 'the script reads tags from /pools/<pool> again');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-tagged-'));
  const resources = [
    { type: 'qemu', vmid: 9001, pool: 'fleetwright', template: 1, tags: 'fleetwright-image' },
    { type: 'qemu', vmid: 9000, pool: 'fleetwright', template: 1, tags: 'fleetwright-image;other' },
    { type: 'qemu', vmid: 9002, pool: 'fleetwright', tags: 'fleetwright-build' },
    { type: 'qemu', vmid: 9003, pool: 'fleetwright', template: 1, tags: 'fleetwright-build' },
    { type: 'qemu', vmid: 500, pool: 'elsewhere', template: 1, tags: 'fleetwright-image' },
    { type: 'qemu', vmid: 501, template: 1, tags: 'fleetwright-image' },
    { type: 'lxc', vmid: 502, pool: 'fleetwright', tags: 'fleetwright-build' },
    { type: 'qemu', vmid: 503, pool: 'fleetwright', template: 1, tags: 'not-fleetwright-image' },
  ];
  writeFileSync(path.join(dir, 'pvesh'), `#!/bin/bash\n[ "$*" = "get /cluster/resources --type vm --output-format json" ] || exit 9\necho '${JSON.stringify(resources)}'\n`);
  chmodSync(path.join(dir, 'pvesh'), 0o755);
  const ask = (/** @type {string} */ args) => {
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; POOL=fleetwright; ${fn}tagged ${args}`], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter(Boolean);
  };
  assert.deepEqual(ask('1 fleetwright-image'), ['9000', '9001']);
  assert.deepEqual(ask('0 fleetwright-build'), ['9002']);
  assert.deepEqual(ask('1 fleetwright-session'), []);
});

// WHICH IMAGE A TEMPLATE IS, by its fleetwright-os-<key> tag, and Debian 13
// for one built before there was a choice, which carries no such tag. Asked
// for: "Other images Ubuntu Rocky or whatever else". A wrong answer here
// builds a second Debian or never builds Ubuntu.
test('the script tells its images apart by tag, and an old untagged one is Debian 13', { skip }, () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const fns = ['tagged', 'templates_of'].map((n) => new RegExp(`^${n}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, 'm').exec(text)?.[0]);
  assert.ok(fns.every(Boolean), 'the script has no tagged() or templates_of()');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-images-'));
  const resources = [
    { type: 'qemu', vmid: 9001, pool: 'fleetwright', template: 1, tags: 'fleetwright-image' },
    { type: 'qemu', vmid: 9004, pool: 'fleetwright', template: 1, tags: 'fleetwright-image;fleetwright-os-ubuntu-24.04' },
    { type: 'qemu', vmid: 9005, pool: 'fleetwright', template: 1, tags: 'fleetwright-image;fleetwright-os-debian-13' },
    { type: 'qemu', vmid: 9006, pool: 'fleetwright', template: 1, tags: 'fleetwright-os-ubuntu-26.04' },
  ];
  writeFileSync(path.join(dir, 'pvesh'), `#!/bin/bash\n[ "$*" = "get /cluster/resources --type vm --output-format json" ] || exit 9\necho '${JSON.stringify(resources)}'\n`);
  chmodSync(path.join(dir, 'pvesh'), 0o755);
  const ask = (/** @type {string} */ key) => {
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; POOL=fleetwright; ${fns.join('')}templates_of ${key}`], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter(Boolean);
  };
  assert.deepEqual(ask('debian-13'), ['9001', '9005']);
  assert.deepEqual(ask('ubuntu-24.04'), ['9004']);
  // Not the fleet's image without its own tag, whatever else it carries.
  assert.deepEqual(ask('ubuntu-26.04'), []);
});

test('the script refuses an image it has no pin for, before it touches anything', { skip }, () => {
  const n = node();
  const r = spawnSync('bash', [SCRIPT, '--images', 'debian-13,rocky-10'], { encoding: 'utf8', env: { ...process.env, PATH: `${n.dir}/bin:${process.env.PATH}` } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^fleetwright-error: --images takes debian-13, ubuntu-24\.04, ubuntu-26\.04; rocky-10 is not one of them$/m);
  assert.equal(n.asked(), '', 'the script asked the node something first');
});

// THE NAME A PUBLIC CERTIFICATE IS CHECKED AS, picked by the script's own
// lines from the certificate the web interface has: the node's own name when
// it is covered, else the first name the certificate was issued to, else the
// node's name under a wildcard for its domain. None when the address already
// is a name, because then the address is what the certificate is held to.
test('the script names the host a public certificate is checked as, from the certificate', { skip }, () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const start = text.indexOf('NAME=""\nhost_part=');
  const end = text.indexOf('\nLINE="$(KIND=proxmox');
  assert.ok(start > 0 && end > start, 'the script has no name block');
  const block = text.slice(start, end);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-name-'));
  const certWith = (/** @type {string} */ san) => {
    const run = (/** @type {string[]} */ args) => assert.equal(spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' }).status, 0);
    run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '1', '-subj', '/CN=x', '-addext', `subjectAltName=${san}`]);
    return path.join(dir, 'c.pem');
  };
  writeFileSync(path.join(dir, 'hostname'), '#!/bin/bash\n[ "$1" = -f ] && echo "$FQDN"\n');
  chmodSync(path.join(dir, 'hostname'), 0o755);
  const pick = (/** @type {string} */ san, /** @type {string} */ address, fqdn = 'pve01.example.test') => {
    const custom = certWith(san);
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; say() { :; }; die() { echo "DIED: $*"; exit 1; }; TRUST=public; CUSTOM='${custom}'; ADDRESS='${address}'\n${block}\necho "NAME=$NAME"`], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FQDN: fqdn },
    });
    return `${r.stdout}${r.stderr}`.trim();
  };
  assert.equal(pick('DNS:other.example.test,DNS:pve01.example.test', '10.69.10.10:8006'), 'NAME=pve01.example.test');
  assert.equal(pick('DNS:*.example.test,DNS:pve.example.test', '10.69.10.10:8006'), 'NAME=pve.example.test');
  assert.equal(pick('DNS:*.example.test', '10.69.10.10:8006'), 'NAME=pve01.example.test');
  assert.match(pick('DNS:*.elsewhere.test', '10.69.10.10:8006'), /^DIED: .*names no host/);
  assert.equal(pick('DNS:pve01.example.test', 'pve01.example.test:8006'), 'NAME=', 'an address that is a name is what the certificate is held to');
  assert.equal(pick('DNS:pve01.example.test', '[fd00::10]:8006'), 'NAME=pve01.example.test');
});

// THE IMAGE STEP'S FUNCTIONS, run as the script runs them, against stand-ins
// that keep what they are told and a perl that plays the console's reader,
// writing what the build VM printed. `running` is what qm says of the VM
// while the setup waits on it.
/**
 * @param {string[]} console  the lines the build VM's console printed
 * @param {{ running?: boolean }} [opts]
 */
function buildImage(console, { running = false } = {}) {
  const text = readFileSync(SCRIPT, 'utf8');
  const names = ['say', 'step', 'die', 'part', 'json', 'pinned', 'free_vmid', 'tagged', 'templates_of', 'build_image', 'console_lines', 'console_said', 'keep_console', 'build_failed', 'build_unfinished'];
  // A one-line function first (`say() { ...; }`), then a block to its own
  // closing brace; the other way round, the lazy block swallowed the script
  // after a one-liner.
  const fns = names.map((n) => new RegExp(`^${n}\\(\\) \\{[^\\n]*\\}\\n|^${n}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(text)?.[0]);
  assert.ok(fns.every(Boolean), `the script is missing one of ${names.join(', ')}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-image-'));
  const bin = path.join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  const log = path.join(dir, 'qm.log');
  const said = path.join(dir, 'console.txt');
  writeFileSync(said, console.map((l) => `${l}\n`).join(''));
  const tools = {
    qm: `echo "$*" >> '${log}'\ncase "$1" in status) echo "status ${running ? 'running' : 'stopped'}" ;; esac\nexit 0`,
    pvesh: `case "$1 $2" in "get /cluster/nextid") echo 9100 ;; "get /cluster/resources") echo '[]' ;; *) echo "no pvesh $*" >&2; exit 255 ;; esac`,
    // The image is "already downloaded and checked": the sum stand-in agrees with any file.
    sha512sum: 'exit 0',
    sha256sum: 'exit 0',
    // THE CONSOLE'S READER is perl on a socket; everything else the script
    // asks perl (JSON::PP) is the real one.
    perl: `case "$1" in -MIO::Socket::UNIX) cat '${said}' >> "\${@: -1}"; exit 0 ;; *) exec /usr/bin/perl "$@" ;; esac`,
    sleep: 'exit 0',
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  const kept = path.join(dir, 'fleetwright-pve-build.log');
  const harness = [
    'set -Eeuo pipefail',
    'POOL=fleetwright STORAGE=local-lvm BRIDGE=vmbr0 SNIPPETS=local CHANNEL=stable REBUILD=0 VMIDS="" SAID="" BUILDING=""',
    `LAST_ERR=${path.join(dir, 'last-err')} BUILD_LOG=${kept}`,
    /^BUILD_ERR=.*$/m.exec(text)?.[0] ?? '',
    ...fns,
    'build_image debian-13 1 1',
  ].join('\n');
  const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 60_000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.ok(existsSync(log), `qm was never asked anything:\n${out}`);
  return { code: r.status, out, stdout: r.stdout, qm: readFileSync(log, 'utf8'), kept: existsSync(kept) ? readFileSync(kept, 'utf8') : null, keptAt: kept };
}

// STOPPED IS NOT DONE, on Proxmox as on Xen Orchestra. The build's
// cloud-config says `fleetwright-build: off` on the console before it powers
// off, and the script used to take any stopped VM for an installed one: a VM
// stopped from the web interface, a node rebooted for maintenance, an install
// cut off mid-step, each ran `qm template` and became the image every later
// machine was cloned from. Reproduced by a review that ran this function
// against a stand-in qm with no marker on the console.
test('the image build becomes a template only once its console said off; a halt without the word keeps the VM and the old image', { skip }, () => {
  const done = buildImage(['fleetwright-build: up', 'fleetwright-build: fleetwright', 'fleetwright-build: off']);
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /^fleetwright: image: template 9100, fleetwright-debian-13$/m);
  assert.match(done.qm, /^template 9100$/m, 'the build that said off is the template');

  // A console that said nothing at all is said as that, never as a guess.
  const halted = buildImage([]);
  assert.equal(halted.code, 1, halted.out);
  // The error line whole, compared as text: the kept path is a temporary
  // directory's, and a path made into a pattern is a pattern of whatever
  // characters it happens to hold.
  assert.deepEqual(halted.out.split('\n').filter((l) => l.startsWith('fleetwright-error: ')), [
    'fleetwright-error: VM 9100 powered off before it said the install was done. Its console did not say why. It was not made the template; the pool keeps the image it had. ' +
      `VM 9100 is kept, stopped, as fleetwright-debian-13-build-stopped-before-done; running this again removes it and builds afresh. Its console is kept on the node in ${halted.keptAt}.`,
  ]);
  assert.doesNotMatch(halted.qm, /^template /m, 'a halt without the word became the template');
  assert.doesNotMatch(halted.qm, /^destroy 9100/m, 'the VM is kept for looking at, not removed');
  assert.match(halted.qm, /^set 9100 --name fleetwright-debian-13-build-stopped-before-done$/m);
});

// A BUILD THAT FAILED SAYS WHY, AND WHAT IT PRINTED OUTLIVES ITS VM. Two
// builds in a row on a real cluster reported only "Its console said: [FAILED]
// Failed to start cloud-final.service", and the VM was removed with the rest.
// Every line cloud-init prints reaches the console behind journald's
// "[  61.234567] cloud-init[812]: " stamp, and the reader skipped lines that
// began with a bracket so as to skip systemd's: the line that said why was
// never a candidate. Now the build names what it was doing and prints its
// output's tail itself; a console without those is read with the stamp off.
test('a failed build says what it was doing and why, and its console is kept on the node and in the journal', { skip }, () => {
  const stamped = [
    '[   12.104433] cloud-init[812]: Hit:1 http://deb.debian.org/debian trixie InRelease',
    'fleetwright-build: up',
    'fleetwright-build: fleetwright',
    '[   61.234567] cloud-init[812]: curl: (6) Could not resolve host: fleet-apt.thetech.network',
  ];
  const tail = ['[   62.871002] cloud-init[812]: 2026-12-14 04:03:40,123 - cc_scripts_user.py[WARNING]: Failed to run module scripts_user (scripts in /var/lib/cloud/instance/scripts)', '[FAILED] Failed to start cloud-final.service - Cloud-init: Final Stage.'];
  const failed = buildImage([
    ...stamped,
    "fleetwright-build-stopped: 6 fetching the fleet's signing key from fleet-apt.thetech.network",
    'fleetwright-build-output: Reading package lists...',
    'fleetwright-build-output: curl: (6) Could not resolve host: fleet-apt.thetech.network',
    'fleetwright-build: failed 6',
    ...tail,
  ], { running: true });
  assert.equal(failed.code, 1, failed.out);
  const error = failed.out.split('\n').filter((l) => l.startsWith('fleetwright-error: '));
  assert.deepEqual(error, [
    "fleetwright-error: the image's build stopped inside VM 9100. It stopped while fetching the fleet's signing key from fleet-apt.thetech.network, exit 6; its output ended: curl: (6) Could not resolve host: fleet-apt.thetech.network. " +
      `VM 9100 was removed; running this again builds it afresh. Its console is kept on the node in ${failed.keptAt}.`,
  ]);
  assert.match(failed.qm, /^destroy 9100 --purge 1$/m, 'the failed build is removed, as before');
  // KEPT: whole on the node, and its lines in the journal under the VM's name.
  assert.match(String(failed.kept), /Could not resolve host/);
  assert.match(failed.stdout, /^fleetwright-console-of: 9100 fleetwright-debian-13-build$/m);
  assert.match(failed.stdout, /^fleetwright-console: \[FAILED\] Failed to start cloud-final\.service - Cloud-init: Final Stage\.$/m);
  assert.match(failed.stdout, /^fleetwright-console: \[   61\.234567\] cloud-init\[812\]: curl: \(6\) Could not resolve host/m);

  // A BUILD THAT SAID NOTHING OF ITS OWN (one that ran out the clock, or a
  // stage before its script failed) is read from the console's own lines,
  // stamp and all, past systemd's status and cloud-init's summary.
  const quiet = buildImage([...stamped, 'fleetwright-build: failed 1', ...tail], { running: true });
  assert.match(quiet.out, /^fleetwright-error: the image's build stopped inside VM 9100\. Its console said: curl: \(6\) Could not resolve host: fleet-apt\.thetech\.network\. VM 9100 was removed/m);
});

// WHAT A CLUSTER'S MACHINES MAY DO FROM CHAT, as a Xen Orchestra pool's
// policy says it. Asked for: "no way to allow updates and reboots for proxmox
// vms those exist in xen". `--grants` is read by the script's own lines and
// put in the line every box reads, and left out when it was not given.
test('the script puts what --grants said in the line, and nothing when it was not given', { skip }, () => {
  const text = readFileSync(SCRIPT, 'utf8');
  const parse = text.slice(text.indexOf('GRANT_UPGRADES=""\nGRANT_REBOOT=""'), text.indexOf('esac\n', text.indexOf('GRANT_UPGRADES=""\nGRANT_REBOOT=""')) + 5);
  const lineStart = text.indexOf('LINE="$(KIND=proxmox');
  const line = text.slice(lineStart, text.indexOf(`print "fleetwright-pve:1:$b";')"`, lineStart) + `print "fleetwright-pve:1:$b";')"`.length);
  assert.ok(parse.includes('--grants is upgrades') && line.includes('$r{grants}'));
  const run = (/** @type {string} */ grants) => {
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail; die() { echo "DIED: $*"; exit 1; }; GRANTS='${grants}'\n${parse}\nADDRESS=10.0.0.1:8006 NAME= USER_ID=fleetwright@pve TOKEN_NAME=fleet SECRET=s POOL=fleetwright TRUST=public CA= VMID_FROM= VMID_TO= WATCH_FILE=\n${line}\necho "$LINE"`], { encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`.trim();
    if (out.startsWith('DIED')) return out;
    const b64 = out.slice('fleetwright-pve:1:'.length).replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')).grants ?? null;
  };
  assert.deepEqual(run('upgrades,reboot'), { upgrades: true, reboot: true });
  assert.deepEqual(run('reboot'), { upgrades: false, reboot: true });
  assert.deepEqual(run('none'), { upgrades: false, reboot: false });
  assert.equal(run(''), null, 'a run that did not say put an answer in the line');
  assert.match(String(run('everything')), /^DIED: --grants is upgrades/);
});

// THE CLUSTER'S OWN MACHINE IS NAMED FOR WHAT IT IS: `fw-pve-` and its fleet
// name, so `holder-e3352d` is the VM fw-pve-holder-e3352d. Asked for by the
// owner, who could not tell which VM on a hypervisor was which holder. Its
// hostname and the name it joins under stay the fleet name; one made before
// this is renamed the next time a run finds it, by the node it is on, and
// nothing that is not the step's own is ever touched. Made again, the one
// removed is said by its fleet name whichever name its VM had, which is what
// the box reading the journal retires (pve-setup.js, progressOf). The holder
// step, run as the script runs it, against stand-ins that keep what they are
// told.
test('the holder step makes fw-pve-holder-…, renames one it finds by the old name, and says the fleet name of one it removes', { skip }, async () => {
  const { progressOf } = await import('../src/fleet/host/pve-setup.js');
  const text = readFileSync(SCRIPT, 'utf8');
  const start = text.indexOf('\nstep holder\n');
  const end = text.indexOf('\n# --- 6. an edge router');
  assert.ok(start > 0 && end > start, 'the script has no holder step');
  const names = ['say', 'step', 'die', 'part', 'json', 'pvesh', 'free_vmid', 'tagged', 'templates_of', 'role'];
  const fns = names.map((n) => new RegExp(`^${n}\\(\\) \\{[^\\n]*\\}\\n|^${n}\\(\\) \\{(?: #[^\\n]*)?\\n[\\s\\S]*?^\\}\\n`, 'm').exec(text)?.[0]);
  assert.ok(fns.every(Boolean), `the script is missing one of ${names.join(', ')}`);
  const image = { type: 'qemu', vmid: 9000, node: 'pve1', pool: 'fleetwright', template: 1, tags: 'fleetwright-image' };
  /**
   * @param {any[]} vms  the cluster's guests besides its image
   * @param {{ join?: string, again?: boolean }} [opts]
   */
  const run = (vms, { join, again = false } = {}) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-pve-holder-'));
    const bin = path.join(dir, 'bin');
    const snippets = path.join(dir, 'snippets');
    spawnSync('mkdir', ['-p', bin, snippets]);
    const log = path.join(dir, 'log');
    writeFileSync(path.join(dir, 'resources.json'), JSON.stringify([image, ...vms]));
    const tools = {
      pvesh: `echo "pvesh $*" >> '${log}'\ncase "$1 $2" in "get /cluster/resources") cat '${dir}/resources.json' ;; "get /cluster/nextid") echo 9200 ;; set\\ *|create\\ *|delete\\ *) ;; *) echo "no pvesh $*" >&2; exit 255 ;; esac`,
      qm: `echo "qm $*" >> '${log}'\n[ "$1" = config ] && echo 'ide2: local-lvm:vm-9200-cloudinit,media=cdrom'\nexit 0`,
      pveum: `echo "pveum $*" >> '${log}'\n[ "$1 $2" = "role list" ] && echo '[]'\nexit 0`,
      'systemd-run': 'exit 0',
    };
    for (const [name, body] of Object.entries(tools)) {
      writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    }
    let joinFile = '';
    if (join) {
      joinFile = path.join(dir, 'join.json');
      writeFileSync(joinFile, JSON.stringify({ hostId: join, pin: '482913', address: '10.69.10.10:8006' }));
    }
    const harness = [
      'set -Eeuo pipefail',
      `POOL=fleetwright STORAGE=local-lvm BRIDGE=vmbr0 SNIPPETS=local SNIPPET_DIR='${snippets}' VMIDS="" USER_ID=fleetwright@pve`,
      `ADDRESS=10.69.10.10:8006 COORDINATOR=https://fleet.example.com COORD_HOST=fleet.example.com GRANT_UPGRADES="" GRANT_REBOOT=""`,
      `HOLDER_JOIN='${joinFile}' HOLDER_AGAIN=${again ? 1 : 0} LAST_ERR='${path.join(dir, 'last-err')}'`,
      ...fns,
      text.slice(start + 1, end),
    ].join('\n');
    const r = spawnSync('bash', ['-c', harness], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 60_000 });
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, out);
    const asked = existsSync(log) ? readFileSync(log, 'utf8') : '';
    return { out, asked, snippet: (/** @type {number} */ id) => readFileSync(path.join(snippets, `fleetwright-holder-${id}.yaml`), 'utf8') };
  };
  const holder = (/** @type {number} */ vmid, /** @type {string} */ name, status = 'running', more = {}) => ({ type: 'qemu', vmid, node: 'pve2', name, status, tags: 'fleetwright-holder', ...more });

  // MADE: the VM is fw-pve-holder-…, and it boots and joins as holder-….
  const made = run([], { join: 'holder-e3352d' });
  assert.match(made.asked, /^qm clone 9000 9200 --name fw-pve-holder-e3352d --full 1 --storage local-lvm$/m, made.asked);
  const snippet = made.snippet(9200);
  assert.match(snippet, /^hostname: holder-e3352d$/m, 'its hostname is the fleet name');
  assert.ok(snippet.includes('"hostId":"holder-e3352d"'), 'and it joins under the fleet name');

  // THERE, by the old name: named by the convention through its own node,
  // running or started, and said so in the run's own words.
  for (const status of ['running', 'stopped']) {
    const old = run([holder(130, 'holder-e3352d', status)]);
    assert.match(old.asked, /^pvesh set \/nodes\/pve2\/qemu\/130\/config --name fw-pve-holder-e3352d$/m, old.asked);
    assert.match(old.out, /^fleetwright: named it fw-pve-holder-e3352d; the fleet still knows it as holder-e3352d$/m);
    assert.doesNotMatch(old.asked, /^qm clone /m, 'made again for a name');
  }

  // NOTHING ELSE IS RENAMED: one already named by the convention, one named
  // by somebody, and guests that are not the step's own (no tag, in the
  // pool, a template), even with the old name.
  for (const vms of [
    [holder(130, 'fw-pve-holder-e3352d')],
    [holder(130, 'my holder')],
    [{ ...holder(131, 'holder-111111'), tags: '' }, holder(132, 'holder-222222', 'running', { pool: 'fleetwright' }), holder(133, 'holder-333333', 'stopped', { template: 1 })],
  ]) {
    const left = run(vms);
    assert.doesNotMatch(left.asked, /^pvesh set /m, JSON.stringify(vms));
  }

  // MADE AGAIN: each one removed is said by its fleet name, whichever name
  // its VM had, and a label is said by nobody's.
  const again = run([holder(130, 'holder-aaaaaa'), holder(131, 'fw-pve-holder-bbbbbb'), holder(132, 'my holder')], { join: 'holder-e3352d', again: true });
  assert.deepEqual(again.out.split('\n').filter((l) => l.startsWith('fleetwright-holder-removed: ')), ['fleetwright-holder-removed: holder-aaaaaa', 'fleetwright-holder-removed: holder-bbbbbb']);
  assert.deepEqual(progressOf(again.out).removed, ['holder-aaaaaa', 'holder-bbbbbb'], 'what the box reading the journal retires');
  assert.match(again.asked, /^qm clone 9000 9200 --name fw-pve-holder-e3352d /m);
});
