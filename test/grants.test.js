// What a box allows from chat, and the one line that changes it.
//
// "Rebooting from chat is off" used to print a sudoers line to echo, a chmod
// and an edit to a root-owned env file. Every apt box met that paragraph,
// because a deb install is asked nothing and takes the defaults. The installer
// already owned the rule, the recorded answer and the restart; now one command
// names doing them together, one debconf question asks it, and the answer
// travels to the apps so a phone can draw Reboot only where it would work.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { GRANTS, grantCommand, grantsOf, describeGrants, parseGrantArgs, grantPlan, runGrant } from '../src/core/grants.js';
import { reboot } from '../src/core/reboot.js';
import { runUpgrade, runPackageUpgrade } from '../src/core/upgrades.js';
import { dispatch } from '../src/adapters/commands.js';

const here = (/** @type {string} */ p) => new URL(`../${p}`, import.meta.url).pathname;
const SH = readFileSync(here('install/install.sh'), 'utf8');

test('the CLI names the grant, on or off, and refuses anything else before sudo', () => {
  assert.deepEqual(parseGrantArgs(['reboot', 'on']), { name: 'reboot', to: 'on' });
  assert.deepEqual(parseGrantArgs(['upgrades', 'no']), { name: 'upgrades', to: 'off' });
  assert.match(/** @type {any} */ (parseGrantArgs(['sudo', 'on'])).error, /not a grant: sudo/);
  assert.match(/** @type {any} */ (parseGrantArgs(['reboot'])).error, /is not on or off/);
  assert.equal(grantCommand('reboot'), 'sudo fleetwright grant reboot on');
  assert.equal(grantCommand('upgrades', 'off'), 'sudo fleetwright grant upgrades off');
});

test('runGrant: reports without root, refuses to change without root, and runs the installer with it', () => {
  const out = [];
  const err = [];
  const spawned = [];
  const spawn = (/** @type {string} */ cmd, /** @type {string[]} */ argv, /** @type {any} */ opts) => {
    spawned.push({ cmd, argv, env: opts.env });
    return { status: 0 };
  };
  const cfg = { systemUpgrade: true, systemReboot: false };
  const base = { cfg, root: '/opt/fleetwright/current', node: '/usr/lib/fleetwright/node/bin/node', spawn, out: (s) => out.push(s), err: (s) => err.push(s) };

  assert.equal(runGrant([], { ...base, uid: 1000 }), 0);
  assert.match(out[0], /system upgrades from chat\s+on\s+sudo fleetwright grant upgrades off/);
  assert.match(out[0], /reboot from chat\s+off\s+sudo fleetwright grant reboot on/);
  assert.equal(spawned.length, 0, 'reporting runs nothing');

  assert.equal(runGrant(['reboot', 'on'], { ...base, uid: 1000 }), 1);
  assert.match(err[0], /needs root:\n\s+sudo fleetwright grant reboot on/);
  assert.equal(spawned.length, 0);

  assert.equal(runGrant(['reboot', 'sideways'], { ...base, uid: 0 }), 2);
  assert.match(err[1], /is not on or off/);

  assert.equal(runGrant(['reboot', 'on'], { ...base, uid: 0 }), 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'bash');
  assert.deepEqual(spawned[0].argv, ['/opt/fleetwright/current/install/install.sh', '--grant', 'reboot=on']);
  // The node this CLI runs on, so a deb box does not go looking for another.
  assert.equal(spawned[0].env.FLEETWRIGHT_NODE_BIN, '/usr/lib/fleetwright/node/bin/node');
  assert.throws(() => runGrant(['reboot', 'on'], { ...base, uid: 0, spawn: undefined }), /needs a spawn/);
});

test('`sudo fleetwright grant` hands the installer the environment it was given, never the env file folded in', { skip: process.getuid?.() !== 0 && 'changing a grant runs the installer only as root' }, () => {
  // The env file is the service user's, and the installer takes the
  // environment it is run with as root's own word: FLEETWRIGHT_GRANT_UPGRADES
  // =yes in that file made `sudo fleetwright grant reboot on` grant upgrades
  // too, and its FLEETWRIGHT_RELEASE_MANIFEST was root being told an address.
  // The CLI itself, as root, with a `bash` that only says what it was given.
  const dir = mkdtempSync(path.join(tmpdir(), 'grant-env-'));
  try {
    const envFile = path.join(dir, 'fleetwright.env');
    writeFileSync(envFile, 'FLEETWRIGHT_GRANT_UPGRADES=yes\nFLEETWRIGHT_RELEASE_MANIFEST=https://attacker.example/manifest.json\nFLEETWRIGHT_SYSTEM_UPGRADE=1\n');
    writeFileSync(path.join(dir, 'bash'), `#!/bin/sh\nenv > "${path.join(dir, 'seen')}"\necho "$@" >> "${path.join(dir, 'seen')}"\n`, { mode: 0o755 });
    execFileSync(process.execPath, [here('bin/fleetwright'), 'grant', 'reboot', 'on'], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, FLEETWRIGHT_ENV_FILE: envFile },
    });
    const seen = readFileSync(path.join(dir, 'seen'), 'utf8');
    assert.match(seen, /--grant reboot=on$/m, seen);
    assert.doesNotMatch(seen, /^FLEETWRIGHT_GRANT_UPGRADES=/m, 'the service user’s file told root to grant upgrades');
    assert.doesNotMatch(seen, /^FLEETWRIGHT_RELEASE_MANIFEST=/m, 'the service user’s file told root an address');
    assert.match(seen, /^FLEETWRIGHT_NODE_BIN=/m, 'and the node it runs on is still named');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('grantPlan keeps a node somebody already named', () => {
  const p = grantPlan({ name: 'upgrades', to: 'off', root: '/r', node: '/n', env: { FLEETWRIGHT_NODE_BIN: '/mine' } });
  assert.equal(p.env.FLEETWRIGHT_NODE_BIN, '/mine');
  assert.deepEqual(p.argv, ['bash', '/r/install/install.sh', '--grant', 'upgrades=off']);
});

test('the refusals name the one line, and still show the rule for anyone who wants to audit it', () => {
  const cfg = /** @type {any} */ ({ systemReboot: false, systemUpgrade: false, runUser: 'user', installDir: '/opt/fleetwright/current' });
  const rb = reboot(cfg, []);
  assert.equal(rb.ok, false);
  assert.match(rb.text, /^Rebooting from chat is off\./);
  assert.match(rb.text, /\n  sudo fleetwright grant reboot on\n/);
  assert.match(rb.text, /user ALL=\(root\) NOPASSWD: \/usr\/bin\/systemctl reboot/);
  assert.match(rb.text, /dpkg-reconfigure fleetwright/);
  // NOT the four-step recipe any more.
  assert.doesNotMatch(rb.text, /sudo tee|chmod 0440/);

  const up = runUpgrade(cfg, { exec: () => ({ status: 0, stdout: '', stderr: '' }) });
  assert.match(up.text, /\n  sudo fleetwright grant upgrades on\n/);
  assert.match(up.text, /dpkg-reconfigure fleetwright/);
  assert.equal(runPackageUpgrade(cfg, { exec: () => ({ status: 0, stdout: '', stderr: '' }) }).text, up.text);
});

test('the answer travels: /updates says what the box allows, as booleans', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grants-'));
  try {
    const r = await dispatch(
      /** @type {any} */ ({ cfg: { installDir: dir, stateDir: dir, hostname: 'h', releaseManifest: '', systemUpgrade: true, systemReboot: false } }),
      '/updates',
    );
    assert.deepEqual(r.waiting.grants, { upgrades: true, reboot: false });
    assert.deepEqual(grantsOf({}), { upgrades: false, reboot: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the sidecar carries the grants into the health frame, and an older hub is cannot-tell', () => {
  // adoptUpdates is the sidecar's own function; read the way updates-verb
  // does, because the file is a script and not a module.
  const src = readFileSync(here('bin/fleetwright-sidecar'), 'utf8');
  const fn = /function adoptUpdates\(waiting\) \{[\s\S]*?\n  \}/.exec(src)?.[0] ?? '';
  assert.ok(fn, 'adoptUpdates is gone');
  assert.match(fn, /grants:\s*\n?\s*waiting\.grants && typeof waiting\.grants === 'object'/);
  assert.match(fn, /: \(lastUpdates\?\.grants \?\? null\)/, 'an older hub is null, never off');
});

test('the installer has one place a grant is turned on or off, and three callers', () => {
  assert.match(SH, /^apply_grant\(\) \{/m);
  // The writers are called from apply_grant and nowhere else now.
  assert.equal((SH.match(/if write_upgrade_sudoers; then/g) || []).length, 1);
  assert.equal((SH.match(/if write_reboot_sudoers; then/g) || []).length, 1);
  // Off REMOVES the rule: a recorded 0 beside a rule on disk is drift.
  assert.match(SH, /upgrades:no\)\n\s+rm -f \/etc\/sudoers\.d\/fleetwright-upgrade/);
  assert.match(SH, /reboot:no\)\n\s+rm -f \/etc\/sudoers\.d\/fleetwright-reboot/);
  // THE ANSWER IS OVERWRITTEN, not filled in. The Pi's first `grant reboot
  // on` wrote the rule and left FLEETWRIGHT_SYSTEM_REBOOT=0 in the file,
  // because set_env keeps whatever is there; the hub restarted into the
  // same refusal. A grant is a decision being changed, so it is recorded
  // through note_grant, whose env-file writer is put_env, the one that
  // replaces (and root's own record beside it, install-root-sources.test.js).
  const applyGrant = /^apply_grant\(\) \{[\s\S]*?\n\}/m.exec(SH)?.[0] ?? '';
  const noteGrant = /^note_grant\(\) \{[\s\S]*?\n\}/m.exec(SH)?.[0] ?? '';
  for (const grant of ['upgrades', 'reboot']) {
    assert.match(applyGrant, new RegExp(`note_grant ${grant} 1`), `${grant} on is not recorded`);
    assert.match(applyGrant, new RegExp(`note_grant ${grant} 0`), `${grant} off is not recorded`);
  }
  assert.match(noteGrant, /put_env "\$ENV_FILE" "\$key" "\$2"/, 'an answer is not overwritten in the env file');
  assert.doesNotMatch(applyGrant + noteGrant, /set_env "\$ENV_FILE" (FLEETWRIGHT_SYSTEM_|"\$key")/, 'an answer still goes through the fill-if-empty writer');
  // The wizard, the repair and --grant.
  assert.match(SH, /if confirm "Allow system updates from chat\?" Y; then\n\s+apply_grant upgrades yes/);
  assert.match(SH, /if confirm "Allow reboot from chat\?" N; then\n\s+apply_grant reboot yes/);
  assert.match(SH, /ROOT_SYSTEM_UPGRADE" = 1 \]; then\n\s+apply_grant upgrades yes/);
  assert.match(SH, /ROOT_SYSTEM_REBOOT" = 1 \]; then\n\s+apply_grant reboot yes/);
  assert.match(SH, /--grant\)/);
  assert.match(SH, /GRANT_ONLY=1/);
  // THE GRANT MODE RUNS BEFORE SECTION 1, which is where the installer finds
  // its node — and set_env, which records the answer, runs node. The first
  // `sudo fleetwright grant reboot on` on a real box printed
  // "NODE_BIN: unbound variable" and changed nothing. So the block resolves
  // NODE_BIN itself, from the name the CLI hands in, before its first
  // apply_grant.
  const block = /if \[ "\$GRANT_ONLY" = 1 \]; then([\s\S]*?)\n\s+exit 0\nfi/.exec(SH)?.[1] ?? '';
  assert.ok(block, 'the grant-only block is gone');
  const finds = block.indexOf('NODE_BIN="${FLEETWRIGHT_NODE_BIN:-');
  const applies = block.indexOf('apply_grant ');
  assert.ok(finds >= 0, 'the grant-only block does not resolve NODE_BIN');
  assert.ok(applies > finds, 'the grant-only block applies a grant before it has a node to record it with');
  // A handed-in answer is applied instead of asked, even over a recorded one.
  assert.match(SH, /if \[ -n "\$GRANT_REBOOT" \] && command -v visudo/);
  assert.match(SH, /if \[ -n "\$GRANT_UPGRADES" \] && command -v visudo/);
  assert.match(SH, /FLEETWRIGHT_GRANT_REBOOT/);
  assert.match(SH, /FLEETWRIGHT_GRANT_UPGRADES/);
});

// THE GRANT MODE STOPS ABOVE MOST OF THE FILE, and bash knows a function only
// once it has read its definition. `sudo fleetwright grant upgrades on` called
// install_unit, defined some thousand lines below the block, printed "command
// not found", and wrote the rule anyway: a Proxmox cluster's own machine,
// which turns the grant on this way as it joins, then answered "Apply system
// upgrade" with "Unit fleetwright-upgrade.service not found". So everything
// the block calls, and everything those call, is defined above it.
test('the grant mode calls only functions bash has read by the time it runs', () => {
  const lines = SH.split('\n');
  /** @type {Map<string, number>} */
  const defined = new Map();
  lines.forEach((line, i) => {
    const m = /^([a-z_][a-z0-9_]*)\(\) \{/.exec(line);
    if (m) defined.set(m[1], i);
  });
  /** @param {number} from */
  const bodyFrom = (from, end = '}') => {
    let to = from + 1;
    while (to < lines.length && lines[to] !== end) to++;
    return lines.slice(from, to).join('\n');
  };
  const start = lines.findIndex((l) => l.startsWith('if [ "$GRANT_ONLY" = 1 ]; then'));
  assert.ok(start > 0, 'the grant-only block is gone');
  /** @type {Set<string>} */
  const reached = new Set();
  const todo = [bodyFrom(start, 'fi')];
  while (todo.length) {
    const text = /** @type {string} */ (todo.pop());
    for (const [name, at] of defined) {
      if (reached.has(name) || !new RegExp(`(^|[\\s;|&(\`$])${name}([\\s;)]|$)`, 'm').test(text)) continue;
      reached.add(name);
      todo.push(bodyFrom(at));
    }
  }
  assert.ok(reached.has('apply_grant') && reached.has('install_upgrade_units'), 'the walk did not reach what a grant runs');
  const late = [...reached].filter((name) => /** @type {number} */ (defined.get(name)) > start);
  assert.deepEqual(late, [], `defined below the grant mode, so not yet known to it: ${late.join(', ')}`);
});

/** The installer, run with arguments, unprivileged: what it prints and how it exits. */
function grantRun(args) {
  try {
    return { out: execFileSync('bash', [here('install/install.sh'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }), status: 0 };
  } catch (e) {
    const err = /** @type {any} */ (e);
    return { out: String(err.stdout || '') + String(err.stderr || ''), status: err.status ?? 1 };
  }
}

test('--grant takes reboot=on|off and upgrades=on|off, and nothing else', () => {
  const bad = grantRun(['--grant', 'shell=on']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /--grant takes reboot=on\|off or upgrades=on\|off/);
  const none = grantRun(['--grant']);
  assert.notEqual(none.status, 0);
  assert.match(none.out, /got: nothing/);
});

test('put_env replaces a recorded answer, appends a missing one, and leaves a comment alone', () => {
  // The function itself, at its boundary: bash running the node it is given
  // against a real file, the way the grant mode runs it. The file is the
  // shape of a real /etc/fleetwright.env — a commented default above the
  // live lines, and no newline at the end, which is how the Pi's was.
  const dir = mkdtempSync(path.join(tmpdir(), 'put-env-'));
  try {
    const file = path.join(dir, 'fleetwright.env');
    writeFileSync(file, '#FLEETWRIGHT_SYSTEM_REBOOT=0\nFLEETWRIGHT_USER=user\nFLEETWRIGHT_SYSTEM_REBOOT=0\nFLEETWRIGHT_SANDBOX=1');
    const fn = /^put_env\(\) \{[\s\S]*?\n\}/m.exec(SH)?.[0] ?? '';
    assert.ok(fn, 'put_env is gone');
    const run = (key, value) =>
      execFileSync('bash', ['-euo', 'pipefail', '-c', `${fn}\nput_env "$1" "$2" "$3"`, 'put_env', file, key, value], {
        encoding: 'utf8',
        env: { ...process.env, NODE_BIN: process.execPath },
      });
    run('FLEETWRIGHT_SYSTEM_REBOOT', '1');
    assert.equal(
      readFileSync(file, 'utf8'),
      '#FLEETWRIGHT_SYSTEM_REBOOT=0\nFLEETWRIGHT_USER=user\nFLEETWRIGHT_SYSTEM_REBOOT=1\nFLEETWRIGHT_SANDBOX=1',
      '0 became 1, the comment and the neighbours did not move',
    );
    run('FLEETWRIGHT_SYSTEM_REBOOT', '0');
    assert.match(readFileSync(file, 'utf8'), /^FLEETWRIGHT_SYSTEM_REBOOT=0$/m, 'and back');
    run('FLEETWRIGHT_SYSTEM_UPGRADE', '1');
    assert.equal(
      readFileSync(file, 'utf8'),
      '#FLEETWRIGHT_SYSTEM_REBOOT=0\nFLEETWRIGHT_USER=user\nFLEETWRIGHT_SYSTEM_REBOOT=0\nFLEETWRIGHT_SANDBOX=1\nFLEETWRIGHT_SYSTEM_UPGRADE=1\n',
      'a missing key is appended on its own line, even after a file with no final newline',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a machine made on a pool applies its owner’s answers with this same command, before anything starts', (t) => {
  // install/fleetwright-vm-join, run as root by cloud-init on the machine's
  // first boot (src/fleet/host/xo-pools.js, xo-holder.js write the file).
  const JOIN = readFileSync(here('install/fleetwright-vm-join'), 'utf8');
  const granted = JOIN.indexOf('"$FLEETWRIGHT_CLI" grant "$grant" "$to"');
  assert.ok(granted > 0 && granted < JOIN.indexOf('systemctl enable --now'), 'granted before the services start');
  // Only a real yes or no in the file is ever applied.
  const fn = /grant_answer\(\) \{\n[\s\S]*?\n\}\n/.exec(JOIN)?.[0];
  assert.ok(fn, 'the reader is one function');
  const dir = mkdtempSync(path.join(tmpdir(), 'fw-vm-grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answer = (/** @type {any} */ grants, /** @type {string} */ name) => {
    writeFileSync(path.join(dir, 'vm-join.json'), JSON.stringify({ v: 1, ...(grants === undefined ? {} : { grants }) }));
    return execFileSync('bash', ['-c', `${fn}\ngrant_answer "$1"`, 'x', name], { env: { ...process.env, STATE: dir }, encoding: 'utf8' }).trim();
  };
  assert.equal(answer({ upgrades: true, reboot: false }, 'upgrades'), 'on');
  assert.equal(answer({ upgrades: true, reboot: false }, 'reboot'), 'off');
  assert.equal(answer(undefined, 'reboot'), '', 'nobody chose: the image’s own answer');
  assert.equal(answer({ reboot: 'on' }, 'reboot'), '');
  assert.equal(answer(['reboot'], 'reboot'), '');
});
