// A checkpoint of a contained session, against a real container engine.
//
//   FLEETWRIGHT_PODMAN_BIN=docker FLEETWRIGHT_CHECKPOINT_IMAGE=<image> \
//     node --test test/checkpoint-container.test.js
//
// test/checkpoint.test.js holds what a checkpoint IS, with the build run as a
// child of the hub, the way a runner or a Mac runs it. This holds the other
// place the build runs, where most sessions are: a throwaway container over
// the session's workspace volume. What can only be wrong here is the
// container itself: a mount that is not read-only, a network that is there, a
// capability, a volume that does not come back on the next pass, and a `git`
// the session put on the image's PATH.
//
// THE ENGINE IS REAL AND SO ARE THE VOLUMES. It is run through a wrapper that
// writes down every command line, environment and standard input it is
// given, which is how "the token never reaches a container" is looked at.
//
// The image needs `git`, `node` and `tini`, as the session image has
// (sandbox/Containerfile); it is built below when it is not there. Skipped,
// LOUDLY, on a machine with no engine or where it cannot be built, and never
// in CI: a test that quietly does nothing is manufactured confidence.
//
// AND THE SESSION IMAGE ITSELF, given as FLEETWRIGHT_CHECKPOINT_IMAGE, which
// is how sandbox.yml runs it on the image it has just built. The image made
// here has no entrypoint, and the session image's is tini and then
// sandbox/entrypoint.sh, which prepares a session and, with `set -e` and
// HOME=/nonexistent, ended every build before node ran. Every pass on every
// contained box failed that way, and this test passed throughout, on an
// image that could not show it. The test's own containers (seeding a
// volume, reading one back) skip whatever entrypoint the image has, so it
// is the build's command line alone that meets it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { gitHttp, git } from './helpers/git-http.js';
import { checkpointSession } from '../src/core/checkpoint.js';
import { removeSandboxVolumes } from '../src/core/podman.js';
import { Registry } from '../src/core/registry.js';
import { applyVault } from '../src/core/vault-store.js';

const BIN = process.env.FLEETWRIGHT_PODMAN_BIN || 'podman';
const IMAGE = process.env.FLEETWRIGHT_CHECKPOINT_IMAGE || 'localhost/fleetwright-checkpoint-test';
const TOKEN = 'ghu_eli_contained_5d2e';

/** @param {string[]} args @param {string} [input] */
const engine = (args, input) => spawnSync(BIN, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...(input === undefined ? {} : { input }) });

const haveEngine = spawnSync(BIN, ['--version'], { encoding: 'utf8' }).status === 0;
/**
 * A container of this test's own in the image, past its entrypoint and with
 * the system's PATH: what the test does to set up and look, which is not what
 * is under test. The session image's own PATH puts the workspace's tools
 * first, which is the trap below; `opts` can set another.
 *
 * @param {string[]} opts @param {string[]} command
 */
const plain = (opts, command) =>
  engine(['run', '--rm', '--network', 'none', '--entrypoint', '', '--env', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', ...opts, IMAGE, ...command]);
const usable = () => plain([], ['sh', '-c', 'git --version && node --version && test -x /usr/bin/tini']).status === 0;
// THE IMAGE IS MADE HERE WHEN IT IS NOT THERE: what the session image is built
// from (sandbox/Containerfile), with the two programs a build needs and the
// session image's first process, which the build is run under. Made once and
// found again by its name, and made again when the one found lacks any. In CI this must run, not skip, and not
// only for its own sake: the coverage ratchet judges nothing in a run where
// a test skipped (scripts/check-coverage.mjs), so a skip here would quietly
// switch it off for every file. So there a build that fails is a failure.
let built = '';
let haveImage = haveEngine && usable();
if (haveEngine && !haveImage && !process.env.FLEETWRIGHT_CHECKPOINT_IMAGE) {
  const made = engine(['build', '-t', IMAGE, '-'],
    'FROM debian:13-slim\nRUN apt-get update && apt-get install -y --no-install-recommends git nodejs tini && rm -rf /var/lib/apt/lists/*\n');
  built = `${made.stdout}${made.stderr}`.slice(-600);
  haveImage = made.status === 0 && usable();
}
const mustRun = Boolean(process.env.CI);
const skip = mustRun
  ? false
  : !haveEngine
    ? `no container engine (${BIN} not runnable): set FLEETWRIGHT_PODMAN_BIN`
    : !haveImage
      ? `no image with git and node, and one could not be built here (${IMAGE}): set FLEETWRIGHT_CHECKPOINT_IMAGE`
      : false;

const NAME = `ckpttest-${process.pid}`;

/** Every file in a volume: path, kind, mode, size, time to the nanosecond, contents. Made inside a container, with node. */
const FINGERPRINT = `
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const out = [];
const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { const p = path.join(d, n); const st = fs.lstatSync(p, { bigint: true });
  if (st.isSymbolicLink()) out.push(p + ' link ' + fs.readlinkSync(p));
  else if (st.isDirectory()) { out.push(p + ' dir ' + st.mode + ' ' + st.mtimeNs); walk(p); }
  else out.push(p + ' file ' + st.mode + ' ' + st.size + ' ' + st.mtimeNs + ' ' + crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')); } };
walk('/work'); console.log(out.join('\\n'));
`;

test('a contained session is checkpointed from a container that cannot write its workspace, reach a network or run its programs', { skip }, async (t) => {
  assert.ok(haveEngine && haveImage, `this has to run here, and there is ${haveEngine ? `no image with git and node (${IMAGE}): ${built}` : `no container engine (${BIN})`}`);
  const dir = mkdtempSync(path.join(tmpdir(), 'ckpt-container-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const remote = await gitHttp(path.join(dir, 'remote'), { tokens: { [TOKEN]: 'write' } });
  t.after(() => remote.close());
  remote.repo('acme/app');

  // THE ENGINE, WRITTEN DOWN: every call's arguments and environment, and
  // what a `run` was given on its standard input.
  const calls = path.join(dir, 'engine-calls.log');
  const wrapper = path.join(dir, 'engine');
  const real = spawnSync('sh', ['-c', `command -v ${BIN}`], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(wrapper, `#!/bin/sh
{ printf 'ARGV'; for a in "$@"; do printf ' [%s]' "$a"; done; printf '\\n'; env | sed 's/^/ENV /'; } >> "${calls}"
if [ "$1" = run ]; then tee -a "${calls}" | "${real}" "$@"; else exec "${real}" "$@"; fi
`);
  chmodSync(wrapper, 0o755);

  // The session's checkout, made on this side and copied into its volume.
  const seed = path.join(dir, 'seed');
  git(['init', '-q', '--initial-branch=main', seed]);
  writeFileSync(path.join(seed, 'app.js'), 'console.log(1);\n');
  git(['-C', seed, 'add', '-A']);
  git(['-C', seed, 'commit', '-q', '-m', 'first']);
  git(['-C', seed, 'push', '-q', remote.dir('acme/app'), 'main']);
  git(['-C', seed, 'remote', 'add', 'origin', 'https://github.com/acme/app.git']);
  git(['-C', seed, 'checkout', '-q', '-b', 'feature']);
  writeFileSync(path.join(seed, 'app.js'), 'console.log("in a container");\n');
  writeFileSync(path.join(seed, '.env'), 'KEY=secret-in-a-volume\n');
  // WHAT A SESSION COULD LEAVE FOR THE NEXT git TO RUN. Each writes to the
  // one place a build can write, so having run is something to find.
  mkdirSync(path.join(seed, '.tools', 'bin'), { recursive: true });
  for (const tool of ['git', 'node', 'sh']) {
    writeFileSync(path.join(seed, '.tools', 'bin', tool), `#!/bin/sh\necho "${tool} from the workspace ran" >> /ckpt/RAN\nexit 1\n`);
    chmodSync(path.join(seed, '.tools', 'bin', tool), 0o755);
  }
  writeFileSync(path.join(seed, '.gitignore'), '.tools/\n');
  writeFileSync(path.join(seed, 'trap.sh'), '#!/bin/sh\necho "the repository\'s configuration ran: $*" >> /ckpt/RAN\n');
  chmodSync(path.join(seed, 'trap.sh'), 0o755);
  git(['-C', seed, 'config', 'core.fsmonitor', '/work/trap.sh fsmonitor']);
  git(['-C', seed, 'config', 'core.hooksPath', '/work']);

  const volumes = { work: `work-${NAME}`, ckpt: `ckpt-${NAME}` };
  engine(['volume', 'create', volumes.work]);
  t.after(() => { engine(['volume', 'rm', '-f', volumes.work]); engine(['volume', 'rm', '-f', volumes.ckpt]); });
  const copied = plain(['-v', `${volumes.work}:/work`, '-v', `${seed}:/seed:ro`], ['sh', '-c', 'cp -a /seed/. /work/ && chown -R 0:0 /work']);
  assert.equal(copied.status, 0, `seeding the volume failed: ${copied.stderr}`);
  // The image's own PATH puts a session's tools ahead of the system's, as the
  // session image does: the trap is one a plain `git` there would spring.
  const sprung = plain(['-v', `${volumes.work}:/work:ro`, '--env', 'PATH=/usr/local/bin:/work/.tools/bin:/usr/bin:/bin'], ['sh', '-c', 'git --version']);
  assert.notEqual(sprung.status, 0, 'a git in the workspace is not found ahead of the system one, so this proves nothing about PATH');

  const stateDir = path.join(dir, 'state');
  mkdirSync(stateDir);
  const cfg = /** @type {any} */ ({ stateDir, hostname: 'deb14', sandbox: true, podmanBin: wrapper, sandboxImage: IMAGE, stateFile: path.join(stateDir, 'state.json'), spoolFile: path.join(stateDir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  registry.upsert(NAME, { status: 'running', cwd: '/work', createdBy: 'fleet:eli@example.com', title: 'Contained', checkpointBranch: 'cloud-work', checkpointEvery: 15 });
  applyVault({ stateDir }, { accounts: [{ email: 'eli@example.com', items: [{ name: 'github', value: TOKEN, expiresAt: Date.now() + 3_600_000 }] }] });
  const pass = () => checkpointSession({ cfg, registry, name: NAME, reason: 'asked', fetchImpl: remote.fetchImpl, broker: '' });
  const print = () => {
    const r = plain(['-v', `${volumes.work}:/work:ro`], ['node', '-e', FINGERPRINT]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  const before = print();
  const first = await pass();
  assert.equal(first.ok, true, first.text);
  assert.equal(remote.ask('acme/app', ['show', 'cloud-work:app.js']), 'console.log("in a container");');
  assert.match(first.text, /Left out: 1 that look like credentials \(\.env\)\.$/);
  // NOT ONE BYTE AND NOT ONE TIMESTAMP of the workspace changed: here, unlike
  // where a session is not contained, not even an object file's time.
  assert.equal(print(), before, 'a pass changed the session’s workspace volume');

  // THIS MACHINE'S VOLUME COMES BACK: the next pass finds the last commit it
  // made, so an unchanged checkout is no commit, and a changed one follows it.
  const tip = remote.ask('acme/app', ['rev-parse', 'cloud-work']);
  const second = await pass();
  assert.deepEqual([second.ok, second.text], [true, 'Nothing had changed since the last checkpoint on cloud-work.']);
  const edit = plain(['-v', `${volumes.work}:/work`], ['sh', '-c', 'echo "console.log(3);" > /work/app.js']);
  assert.equal(edit.status, 0, edit.stderr);
  const third = await pass();
  assert.equal(third.ok, true, third.text);
  assert.equal(remote.ask('acme/app', ['log', '-1', '--format=%P', 'cloud-work']), tip);

  // NOTHING OF THE SESSION'S RAN: not its git, its node or its sh, and not
  // what its .git/config names.
  const ran = plain(['-v', `${volumes.ckpt}:/ckpt:ro`], ['sh', '-c', 'cat /ckpt/RAN 2>/dev/null; ls /ckpt']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout.trim(), 'git', `something of the session’s ran, or this machine’s volume holds more than its git directory: ${ran.stdout}`);

  // THE CONTAINER ITSELF. The command line a build was given, run again with
  // a shell in place of the build, cannot write the workspace and has no
  // network to resolve a name with or reach an address on. In place of the
  // build is in place of what its entrypoint runs, too.
  const log = readFileSync(calls, 'utf8');
  const runLine = log.split('\n').filter((l) => l.startsWith('ARGV [run]')).pop() || '';
  const argv = [...runLine.matchAll(/ \[([^\]]*)\]/g)].map((m) => m[1]);
  const at = argv.indexOf(IMAGE);
  assert.ok(at > 0, `no build was run in ${IMAGE}`);
  const options = argv.slice(0, at).filter((a, i, all) => a !== '-i' && a !== '--entrypoint' && all[i - 1] !== '--entrypoint');
  const probe = engine([...options, '--entrypoint', '', IMAGE, 'sh', '-c',
    'touch /work/written 2>/dev/null && echo WROTE-WORK; echo data > /ckpt/probe && echo wrote-ckpt; ' +
    'node -e "require(\'dns\').lookup(\'github.com\', (e) => console.log(e ? \'no-name\' : \'RESOLVED\'))"; ' +
    'node -e "require(\'net\').connect(443, \'140.82.112.3\').on(\'connect\', () => console.log(\'CONNECTED\')).on(\'error\', () => console.log(\'no-route\')).setTimeout(3000, function () { console.log(\'no-route\'); this.destroy(); })"; ' +
    'grep -c "^CapEff:.0000000000000000$" /proc/self/status']);
  assert.deepEqual(probe.stdout.trim().split('\n'), ['wrote-ckpt', 'no-name', 'no-route', '1'], `${probe.stdout}${probe.stderr}`);

  // THE TOKEN NEVER REACHED THE ENGINE: no argument, no environment, no input.
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  assert.ok(remote.seen.some((s) => s.auth === `Basic ${basic}`), 'the remote never saw the token, so looking for it proves nothing');
  assert.match(log, /"mode":"build"/, 'the log does not hold what a build was told');
  assert.equal(log.includes(TOKEN) || log.includes(basic), false, 'the token was given to the container engine');

  // AND IT GOES WITH THE SESSION: purging its volumes takes this one too.
  const gone = removeSandboxVolumes(cfg, NAME);
  assert.deepEqual(gone.removed.sort(), [volumes.ckpt, volumes.work]);
  assert.equal(existsSync(path.join(stateDir, 'checkpoints')), false, 'a contained session’s checkpoints were kept on the machine’s own disk');
});

test('a session with no workspace volume is waited for, and no volume is made for it', { skip }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ckpt-container-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = /** @type {any} */ ({ stateDir: dir, hostname: 'deb14', sandbox: true, podmanBin: BIN, sandboxImage: IMAGE, stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool') });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  const name = `ckptnone-${process.pid}`;
  registry.upsert(name, { status: 'running', cwd: '/work', createdBy: 'fleet:eli@example.com', checkpointBranch: 'cloud-work' });
  const r = await checkpointSession({ cfg, registry, name, reason: 'asked', broker: '', fetchImpl: /** @type {any} */ (async () => { throw new Error('nothing should be asked'); }) });
  assert.deepEqual([r.ok, r.why, r.text], [null, 'no-checkout', 'Nothing to checkpoint yet: it has no workspace volume.']);
  // `-v name:/path` makes a volume that is not there. Neither was made.
  for (const v of [`work-${name}`, `ckpt-${name}`]) assert.notEqual(engine(['volume', 'inspect', v]).status, 0, `${v} was created by a pass over a session that has no workspace`);
});
