// A Mac whose only node is the box account's is offered Node's own package,
// for root to run.
//
//   node --test test/install-node-pkg.test.js
//
// SEEN ON A MAC MINI, from the phone's line, with no node beforehand:
//
//   ok   installed node v26.14.0
//   warn /opt/homebrew/bin/node is the only node 24+ here and elibrody can replace it — this run executes it as root
//   warn   a system node 24 or newer ends that; the heal after an update refuses to run without one
//
// The installer put that node there itself, through Homebrew, as the
// administrator, and then warned about it. Now, with somebody to ask, it
// offers the package from nodejs.org, checked against the version, digest and
// signer this release carries, and installs it where only root can change it.
// With nobody to ask, it warns as it did and names the line that asks.
//
// offer_node_pkg is extracted and run under bash with the tools it reaches by
// absolute path (Apple's curl, shasum, pkgutil and installer, and
// /usr/local/bin/node) swapped for stubs in the extracted text, as
// test/install-homebrew-offer.test.js does: the installer has no seam for a
// test, and should not grow one.
//
// THE REAL THING, ON A MAC: with FLEETWRIGHT_REAL_NODE_PKG=1, as root on
// macOS, the last test runs the same function with nothing stubbed: the real
// download, digest, pkgutil and installer, and the node it leaves. mac-host.yml
// runs it on a GitHub macOS runner; nothing else here can.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

/** One shell function, from its `name() {` line to its closing brace. @param {string} name */
function fn(name) {
  const at = SH.indexOf(`\n${name}() {`);
  assert.ok(at >= 0, `${name}() is gone`);
  const oneLine = SH.indexOf('\n', at + 1);
  if (SH.slice(at + 1, oneLine).trimEnd().endsWith('}')) return `${SH.slice(at + 1, oneLine)}\n`;
  return SH.slice(at + 1, SH.indexOf('\n}\n', at) + 2);
}

/** The pin lines at the top of install.sh, as the installer reads them. */
const PINS = SH.split('\n').filter((l) => /^NODE_(?:VERSION|PKG_SHA256|PKG_SIGNER)=/.test(l)).join('\n');
const VERSION = /^NODE_VERSION=(\S+)$/m.exec(SH)?.[1];

const FIXTURE = 'not really a package\n';
const SIGNED = (/** @type {string} */ signer) => `Package "node.pkg":
   Status: signed by a developer certificate issued by Apple for distribution
   Notarization: trusted by the Apple notary service
   Certificate Chain:
    1. ${signer}
       Expires: 2030-01-01 00:00:00 +0000
       ------------------------------------------------------------------------
    2. Developer ID Certification Authority
       Expires: 2031-09-17 00:00:00 +0000
       ------------------------------------------------------------------------
    3. Apple Root CA
       Expires: 2035-02-09 21:40:36 +0000
`;
const NODEJS = 'Developer ID Installer: Node.js Foundation (HX7739G8FX)';

/**
 * offer_node_pkg on a stubbed Mac, or the block that calls it.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ answer?: string, env?: Record<string, string>, sha?: string, block?: boolean }} o
 */
function mac(t, { answer, env = {}, sha, block = false }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nodepkg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (/** @type {string} */ name, /** @type {string} */ body) => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}`);
    chmodSync(path.join(dir, name), 0o755);
    return path.join(dir, name);
  };
  const node = path.join(dir, 'usr-local-bin-node');
  const curl = stub('curl', 'printf "%s\\n" "$*" >> "$PKG_DIR/curl.log"\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && { printf "%s" "$PKG_FIXTURE" > "$2"; exit 0; }; shift; done\nexit 22\n');
  const shasum = stub('shasum', '[ "$1 $2" = "-a 256" ] || exit 2\nexec sha256sum "$3"\n');
  const pkgutil = stub('pkgutil', 'printf "%s\\n" "$*" >> "$PKG_DIR/pkgutil.log"\nprintf "%s" "$PKG_SIG"\nexit "${PKG_SIG_RC:-0}"\n');
  const installer = stub('installer', `printf "%s\\n" "$*" >> "$PKG_DIR/installer.log"\nprintf '#!/bin/sh\\necho v${VERSION}\\n' > ${node}\nchmod 755 ${node}\nexit "\${INSTALLER_RC:-0}"\n`);
  const askIn = path.join(dir, 'tty');
  if (answer !== undefined) writeFileSync(askIn, `${answer}\n`);
  const swap = (/** @type {string} */ text) => text
    .replaceAll('/usr/bin/curl', curl)
    .replaceAll('/usr/bin/shasum', shasum)
    .replaceAll('/usr/sbin/pkgutil', pkgutil)
    .replaceAll('/usr/sbin/installer', installer)
    .replaceAll('/usr/local/bin/node', node)
    .replaceAll('/tmp/fleetwright-node.XXXXXX', `${dir}/fleetwright-node.XXXXXX`);
  const body = swap(fn('offer_node_pkg'));
  assert.notEqual(body, fn('offer_node_pkg'), 'nothing was stubbed');
  // The block that calls it: from the check on the node found to the line
  // that reports the one chosen.
  const from = SH.indexOf('  if ! root_may_run "$NODE_BIN"; then\n    ROOT_NODE_FOUND=""');
  const to = SH.indexOf('\n  ok "node $(node_ask "$NODE_BIN" -v) at $NODE_BIN"', from);
  assert.ok(from > 0 && to > from, 'the block that chooses root\u2019s node is gone');
  const script = `
set -euo pipefail
ok()   { printf 'ok %s\\n' "$*"; }
warn() { printf 'warn %s\\n' "$*"; }
die()  { printf 'FAIL %s\\n' "$*"; exit 1; }
id() { [ "$1" = -u ] && { echo 0; return; }; command id "$@"; }
# Who may change what: every node here is the account's, but for the one
# the package leaves at /usr/local/bin/node, which is root's unless the
# test says /usr/local is the account's.
run_user_can_alter() { [ "$1" != "${node}" ] || [ "\${ACCOUNT_USR_LOCAL:-0}" = 1 ]; }
root_may_run() { ! run_user_can_alter "$1" && [ "$1" != "${node}" -o "\${NODE_ROOTS:-1}" = 1 ]; }
node_major() { echo "\${NODE_MAJOR:-${(VERSION ?? '0').split('.')[0]}}"; }
${fn('confirm')}
${PINS}
NODE_PKG_SHA256='${sha ?? createHash('sha256').update(FIXTURE).digest('hex')}'
${swap(fn('node_pkg_helps'))}
${fn('node_fix_line')}
${body}
PLATFORM=macos CHECK_ONLY="\${CHECK_ONLY:-0}" NODE_FLOOR=24 RUN_USER=elibrody MISSING=()
NODE_BIN=/opt/homebrew/bin/node
${block
    ? `${swap(SH.slice(from, to))}\nprintf 'NODE_BIN %s\\n' "$NODE_BIN"\nprintf 'MISSING %s\\n' "\${MISSING[@]:-}"`
    : 'if offer_node_pkg; then echo "RESULT installed"; else echo "RESULT not"; fi'}
`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      PKG_DIR: dir,
      PKG_FIXTURE: FIXTURE,
      PKG_SIG: SIGNED(NODEJS),
      ASK_IN: answer === undefined ? '' : askIn,
      ...env,
    },
  });
  const log = (/** @type {string} */ name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '');
  if (r.error) throw r.error;
  // A terminal echoes the answer and its Return; a file does not, so the
  // prompt's line is ended here as the person would see it.
  return { out: `${r.stdout}${r.stderr}`.replace(/\[(?:Y\/n|y\/N)\]: /g, '$&\n'), status: r.status, curl: log('curl.log'), pkgutil: log('pkgutil.log'), installer: log('installer.log'), node, dir };
}

test('with somebody there, a yes installs Node’s own package, checked three ways, and root runs it', (t) => {
  const r = mac(t, { answer: 'y' });
  assert.match(r.out, /^ {2}\/opt\/homebrew\/bin\/node is elibrody's to replace, and this installer runs node as root\.$/m, r.out);
  assert.match(r.out, new RegExp(`Install Node ${VERSION?.replaceAll('.', '\\.')} from nodejs\\.org for root to run\\? \\[Y/n\\]`), r.out);
  assert.equal(r.curl.trim(), `-q -fsSL --proto =https --tlsv1.2 https://nodejs.org/dist/v${VERSION}/node-v${VERSION}.pkg -o ${r.dir}/${r.curl.match(/fleetwright-node\.[^/]+/)?.[0]}/node.pkg`, r.curl);
  assert.match(r.pkgutil, /^--check-signature \S+\/node\.pkg$/m, r.pkgutil);
  assert.match(r.installer, /^-pkg \S+\/node\.pkg -target \/$/m, r.installer);
  assert.ok(r.out.includes(`\nok Node v${VERSION} from nodejs.org at ${r.node}, which only root can change\n`), r.out);
  assert.match(r.out, /^RESULT installed$/m, r.out);
  // Nothing left behind in the directory it fetched into.
  assert.deepEqual(spawnSync('sh', ['-c', `ls -d ${r.dir}/fleetwright-node.* 2>/dev/null`], { encoding: 'utf8' }).stdout, '');
});

test('nothing is fetched with nobody to ask, after a no, for --check, or where /usr/local is the account’s', (t) => {
  for (const [what, o] of /** @type {const} */ ([
    ['nobody there', {}],
    ['a no', { answer: 'n' }],
    ['--check', { answer: 'y', env: { CHECK_ONLY: '1' } }],
    ['an Intel Mac whose Homebrew is the account’s', { answer: 'y', env: { ACCOUNT_USR_LOCAL: '1' } }],
  ])) {
    const r = mac(t, o);
    assert.match(r.out, /^RESULT not$/m, `${what}: ${r.out}`);
    assert.equal(r.curl, '', `${what}: fetched`);
    assert.equal(r.installer, '', `${what}: installed`);
    if (what !== 'a no') assert.doesNotMatch(r.out, /Install Node/, `${what}: asked`);
  }
});

test('a package that is not the one this release names is never installed', (t) => {
  const cases = /** @type {const} */ ([
    ['another digest', { sha: '0'.repeat(64) }, /did not match the copy this release was checked against \(expected 0{64}, got [0-9a-f]{64}\); nothing was installed/],
    ['another signer', { env: { PKG_SIG: SIGNED('Developer ID Installer: Somebody Else (ABCDE12345)') } }, /is not signed by Developer ID Installer: Node\.js Foundation \(HX7739G8FX\) through Apple's Developer ID chain \(pkgutil: Developer ID Installer: Somebody Else \(ABCDE12345\)\); nothing was installed/],
    ['no signature', { env: { PKG_SIG: 'Package "node.pkg":\n   Status: no signature\n', PKG_SIG_RC: '1' } }, /is not signed by .* \(pkgutil: no such signature\); nothing was installed/],
    ['the right name, not through Apple', { env: { PKG_SIG: SIGNED(NODEJS).replace('signed by a developer certificate issued by Apple for distribution', 'signed by a certificate trusted by this machine') } }, /\(pkgutil: no such signature\); nothing was installed/],
  ]);
  for (const [what, o, said] of cases) {
    const r = mac(t, { answer: 'y', ...o });
    assert.match(r.out, said, `${what}: ${r.out}`);
    assert.equal(r.installer, '', `${what}: installed anyway`);
    assert.match(r.out, /^RESULT not$/m, what);
  }
});

test('what counts is the node it leaves, not that the installer finished', (t) => {
  const stopped = mac(t, { answer: 'y', env: { INSTALLER_RC: '1' } });
  assert.match(stopped.out, /^warn Apple's installer stopped on node-v\S+\.pkg; see \/var\/log\/install\.log$/m, stopped.out);
  assert.match(stopped.out, /^RESULT not$/m);
  for (const env of [{ NODE_ROOTS: '0' }, { NODE_MAJOR: '22' }]) {
    const r = mac(t, { answer: 'y', env });
    assert.match(r.out, /^warn Node's package finished, and \S+ is not a node 24\+ that only root can change$/m, r.out);
    assert.match(r.out, /^RESULT not$/m, r.out);
  }
});

test('the run that cannot ask warns as before and names the line that heals, and --repair from a Terminal is that line', (t) => {
  const env = { FLEETWRIGHT_COORDINATOR_URL: 'https://fleet.example' };
  const fix = 'curl -fsSL https://fleet.example/install | sudo /bin/sh -s -- --repair';
  const nobody = mac(t, { block: true, env });
  assert.match(nobody.out, /^warn \/opt\/homebrew\/bin\/node is the only node 24\+ here and elibrody can replace it — this run executes it as root$/m, nobody.out);
  assert.match(nobody.out, /^warn {3}run from an administrator's Terminal, this line offers Node \S+ from nodejs\.org and heals the box:$/m, nobody.out);
  assert.ok(nobody.out.includes(`\nwarn       ${fix}\n`), nobody.out);
  assert.ok(nobody.out.includes(`From a Terminal: ${fix}`), `the summary at the end does not name it:\n${nobody.out}`);
  assert.match(nobody.out, /^NODE_BIN \/opt\/homebrew\/bin\/node$/m);

  // An Intel Mac whose /usr/local is the account's: the package would not end
  // it, so no line is promised.
  const intel = mac(t, { block: true, env: { ...env, ACCOUNT_USR_LOCAL: '1' } });
  assert.doesNotMatch(intel.out, /--repair/, intel.out);

  // THE LINE AGAIN, WITH --repair, FROM A TERMINAL: the same block, now with
  // somebody to answer, installs it, and root runs that node from here on.
  const repair = mac(t, { block: true, answer: 'y', env: { ...env, REPAIR: '1', UPGRADE: '1', WIZARD: 'no' } });
  assert.ok(repair.out.includes(`\nok Node v${VERSION} from nodejs.org at ${repair.node}, which only root can change\n`), repair.out);
  assert.match(repair.out, new RegExp(`^NODE_BIN ${repair.node}$`, 'm'), repair.out);
  assert.doesNotMatch(repair.out, /this run executes it as root/, repair.out);

  // The heal an update runs (a payload, nobody watching) still refuses, and
  // on a Mac it names the line, not prereq.sh, which is Linux's.
  const heal = mac(t, { block: true, answer: 'y', env: { ...env, FLEETWRIGHT_PAYLOAD: '/opt/fleetwright/current' } });
  assert.equal(heal.status, 1, heal.out);
  assert.match(heal.out, /FAIL every node 24\+ on this box is one elibrody can replace/, heal.out);
  assert.ok(heal.out.includes(fix), heal.out);
  assert.doesNotMatch(heal.out, /prereq/, heal.out);
  assert.equal(heal.curl, '', 'the heal fetched a package');
});

test('on a real Mac, as root: Node’s package from nodejs.org, checked and installed', {
  skip: (process.env.FLEETWRIGHT_REAL_NODE_PKG !== '1' || process.platform !== 'darwin' || process.getuid?.() !== 0)
    && 'only on macOS as root with FLEETWRIGHT_REAL_NODE_PKG=1 (mac-host.yml)',
}, (t) => {
  // Everything the installer would run, unstubbed, for the account the runner is.
  const user = process.env.SUDO_USER;
  assert.ok(user && user !== 'root', 'run with sudo from the runner account');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nodepkg-real-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'tty'), 'y\n');
  const real = ['file_ugmk', 'run_as', 'as_user', 'run_user_can_alter', '_rua_bits', '_rua_walk', 'root_may_run', 'node_ask', 'node_major', 'confirm', 'node_pkg_helps', 'node_fix_line', 'offer_node_pkg'];
  const script = `
set -euo pipefail
ok()   { printf 'ok %s\\n' "$*"; }
warn() { printf 'warn %s\\n' "$*"; }
${PINS}
${real.map(fn).join('\n')}
PLATFORM=macos CHECK_ONLY=0 NODE_FLOOR=24 RUN_USER='${user}' ASK_IN='${path.join(dir, 'tty')}'
NODE_BIN="$(command -v node)"
offer_node_pkg
`;
  const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', timeout: 600_000 });
  console.log(r.stdout, r.stderr);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  // The answer came from a file, so the prompt's line is not ended (as in mac(), above).
  assert.ok(r.stdout.includes(`: ok Node v${VERSION} from nodejs.org at /usr/local/bin/node, which only root can change\n`), r.stdout);
  const st = statSync('/usr/local/bin/node');
  assert.equal(st.uid, 0, '/usr/local/bin/node is not root\u2019s');
  assert.equal(execFileSync('/usr/local/bin/node', ['-v'], { encoding: 'utf8' }).trim(), `v${VERSION}`);
});
