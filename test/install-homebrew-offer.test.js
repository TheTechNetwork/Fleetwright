// A Mac with no Homebrew is offered it, with a person there to say yes.
//
//   node --test test/install-homebrew-offer.test.js
//
// install.sh stopped on a Mac with no Homebrew and printed Homebrew's line,
// which the person pasted in another window before pasting ours again. It now
// asks, and on a yes runs Homebrew's own installer as the administrator who
// ran the line: fetched by root at a pinned commit, checked against a digest
// this release carries, and run from the text root checked. With nobody to
// ask, or for a run that installs nothing, it stops exactly as it did.
//
// offer_homebrew is extracted and run under bash. The tools it reaches by
// absolute path (Apple's curl and shasum, Homebrew's two homes) are swapped
// for stubs in the extracted text, because the installer has no seam for a
// test and should not grow one: those paths are the rule (the top of
// install.sh), and a stub on PATH would never be reached.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const SH = readFileSync(new URL('../install/install.sh', import.meta.url), 'utf8');

/** One shell function, from its `name() {` line to its closing brace. @param {string} name */
function fn(name) {
  const at = SH.indexOf(`\n${name}() {`);
  assert.ok(at >= 0, `${name}() is gone`);
  return SH.slice(at + 1, SH.indexOf('\n}\n', at) + 2);
}

// The stop a Mac with no Homebrew always got, byte for byte.
const TODAY = 'this Mac has no Homebrew, which is where node and tmux come from. Nothing was changed.\n       Install it, then run this again:\n           /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';
const PROMPT = 'This Mac has no Homebrew, which is where node and tmux come from.';
const FIXTURE = '#!/bin/bash\necho "the pinned installer"\n';
const DIGEST = createHash('sha256').update(FIXTURE).digest('hex');
const BREWS = 'for c in /opt/homebrew/bin/brew /usr/local/bin/brew; do';

/**
 * offer_homebrew on a stubbed Mac. ANSWER is what the person types (absent:
 * nobody there). RUN_RC is what Homebrew's installer exits with, and MAKES_BREW
 * whether it leaves a brew behind.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ answer?: string, env?: Record<string, string>, sha?: string }} o
 */
function offer(t, { answer, env = {}, sha = DIGEST }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'brewoffer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = (/** @type {string} */ name, /** @type {string} */ body) => {
    writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}`);
    chmodSync(path.join(dir, name), 0o755);
    return path.join(dir, name);
  };
  // curl … URL -o FILE: logs its argv, and lays down the fixture where asked.
  const curl = stub('curl', 'printf "%s\\n" "$*" >> "$OFFER_DIR/curl.log"\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && { printf "%s" "$OFFER_FIXTURE" > "$2"; exit 0; }; shift; done\nexit 22\n');
  const shasum = stub('shasum', '[ "$1 $2" = "-a 256" ] || exit 2\nexec sha256sum "$3"\n');
  const askIn = path.join(dir, 'tty');
  if (answer !== undefined) writeFileSync(askIn, `${answer}\n`);
  const body = fn('offer_homebrew')
    .replaceAll('/usr/bin/curl', curl)
    .replaceAll('/usr/bin/shasum', shasum)
    .replaceAll('/tmp/fleetwright-brew.XXXXXX', `${dir}/fleetwright-brew.XXXXXX`)
    .replace(BREWS, `for c in ${dir}/opt-brew ${dir}/local-brew; do`);
  assert.notEqual(body, fn('offer_homebrew'), 'nothing was stubbed');
  const script = `
set -euo pipefail
ok()  { printf 'ok %s\\n' "$*"; }
die() { printf '%s' "$*" >&2; exit 1; }
id() { [ "$1" = -u ] && shift; case "$1" in toor) echo 0 ;; *) echo 501 ;; esac; }
run_as() {
  { printf '%s\\n' "$1" "$2" "$3"; readlink /proc/self/fd/0; } > "$OFFER_DIR/run_as.log"
  printf '%s' "$4" > "$OFFER_DIR/ran.sh"
  [ "\${MAKES_BREW:-0}" = 1 ] && { : > "$OFFER_DIR/opt-brew"; chmod +x "$OFFER_DIR/opt-brew"; }
  return "\${RUN_RC:-0}"
}
${fn('confirm')}
${body}
BREW=""
offer_homebrew
printf 'BREW=%s\\n' "$BREW"
`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      OFFER_DIR: dir,
      OFFER_FIXTURE: FIXTURE,
      ASK_IN: answer === undefined ? '' : askIn,
      CHECK_ONLY: '0',
      UPGRADE: '0',
      SUDO_USER: 'alice',
      HOMEBREW_INSTALL_COMMIT: 'e'.repeat(40),
      HOMEBREW_INSTALL_SHA256: sha,
      ...env,
    },
  });
  const log = (/** @type {string} */ name) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '');
  return {
    status: r.status, out: r.stdout, err: r.stderr, curl: log('curl.log'), runAs: log('run_as.log'), ran: log('ran.sh'), dir, askIn,
    leftover: readdirSync(dir).filter((f) => f.startsWith('fleetwright-brew.')),
  };
}

test('with nobody to ask, a no, or a run that installs nothing, the stop is the one it always was', (t) => {
  /** @type {Array<[string, { answer?: string, env?: Record<string, string> }, boolean]>} */
  const stops = [
    // [what, how, whether the person is asked first]
    ['nobody at the keyboard', {}, false],
    ['the person says no', { answer: 'n' }, true],
    // As the administrator, never root: a root shell has no SUDO_USER, and
    // Homebrew refuses root anyway.
    ['no SUDO_USER: a root shell', { answer: 'y', env: { SUDO_USER: '' } }, false],
    ['SUDO_USER is root', { answer: 'y', env: { SUDO_USER: 'root' } }, false],
    ['SUDO_USER is uid 0 under another name', { answer: 'y', env: { SUDO_USER: 'toor' } }, false],
    // --check changes nothing; --upgrade asks nothing.
    ['--check', { answer: 'y', env: { CHECK_ONLY: '1' } }, false],
    ['--upgrade', { answer: 'y', env: { UPGRADE: '1' } }, false],
  ];
  for (const [what, how, asked] of stops) {
    const r = offer(t, how);
    assert.equal(r.status, 1, `${what}: ${r.out}`);
    assert.equal(r.err, TODAY, what);
    assert.equal(r.out.includes(PROMPT), asked, `${what}: ${asked ? 'not asked' : 'asked'}`);
    assert.equal(r.curl, '', `${what}: Homebrew's installer was fetched`);
    assert.equal(r.runAs, '', `${what}: something was run`);
  }
});

test('a yes fetches the pinned commit and runs nothing that does not match its digest', (t) => {
  const r = offer(t, { answer: 'y', sha: 'f'.repeat(64) });
  assert.equal(r.status, 1);
  assert.equal(r.err, `Homebrew's installer did not match the copy this release was checked against (expected ${'f'.repeat(64)}, got ${DIGEST}). Nothing was changed. Install Homebrew from brew.sh, then run this again.`);
  assert.equal(r.runAs, '', 'run after the digest did not match');
  assert.match(r.out, /Install Homebrew now, as alice\? \[Y\/n\]/);
  // Fetched once, by the commit, never HEAD.
  assert.equal(r.curl.trim().split('\n').length, 1);
  assert.match(r.curl, new RegExp(`https://raw\\.githubusercontent\\.com/Homebrew/install/${'e'.repeat(40)}/install\\.sh -o `));
  assert.deepEqual(r.leftover, [], 'the fetched installer was left behind');
});

test('a yes that matches runs the checked text as the administrator, on the person’s terminal, and says where brew is', (t) => {
  const r = offer(t, { answer: 'y', env: { MAKES_BREW: '1' } });
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, new RegExp(`ok Homebrew's own installer runs next, as alice\\. It may ask for alice's password and to press Return, and takes a few minutes\\.\n`));
  assert.match(r.out, new RegExp(`ok Homebrew installed at ${r.dir}/opt-brew\nBREW=${r.dir}/opt-brew\n$`));
  const [who, shell, flag, stdin] = r.runAs.trim().split('\n');
  assert.deepEqual([who, shell, flag], ['alice', '/bin/bash', '-c'], 'not run as SUDO_USER, with the text as an argument');
  assert.equal(stdin, r.askIn, 'its questions do not reach the person');
  assert.equal(`${r.ran}\n`, FIXTURE, 'what ran is not the text that was checked');
  assert.deepEqual(r.leftover, []);
  // The person's own answer is the default: Return is a yes.
  assert.equal(offer(t, { answer: '', env: { MAKES_BREW: '1' } }).status, 0, 'Return is not a yes');
});

test('Homebrew’s installer failing, or leaving no brew, stops here and says which', (t) => {
  const stopped = offer(t, { answer: 'y', env: { RUN_RC: '3' } });
  assert.equal(stopped.status, 1);
  assert.equal(stopped.err, "Homebrew's installer stopped (exit 3), so this stops too. Nothing of Fleetwright's was changed. Finish Homebrew from brew.sh, then run this again.");
  assert.deepEqual(stopped.leftover, []);

  const none = offer(t, { answer: 'y' });
  assert.equal(none.status, 1);
  assert.equal(none.err, "Homebrew's installer finished, and no brew is at /opt/homebrew/bin/brew or /usr/local/bin/brew. Nothing of Fleetwright's was changed.");
});

test('the fetch is root’s own curl, https only, at the pinned commit, after the developer tools are checked', () => {
  // The extracted runs above swap the curl for a stub, so the flags that keep
  // a caller's .curlrc and a plain-http redirect out are held here.
  const body = fn('offer_homebrew');
  const fetches = body.split('\n').filter((l) => /^\s*(?:\S*\/)?curl /.test(l));
  assert.equal(fetches.length, 1, 'Homebrew’s installer is fetched other than once');
  assert.match(fetches[0], /^\s*\/usr\/bin\/curl -q -fsSL --proto '=https' --tlsv1\.2 "https:\/\/raw\.githubusercontent\.com\/Homebrew\/install\/\$HOMEBREW_INSTALL_COMMIT\/install\.sh" -o /);
  // HEAD is named once, in the line today's stop prints for a person to run
  // themselves, and nowhere this runs.
  const heads = body.split('\n').filter((l) => l.includes('HEAD'));
  assert.equal(heads.length, 1, 'HEAD is named somewhere this runs');
  assert.match(heads[0], /^\s+\/bin\/bash -c \\"\\\$\(curl -fsSL https:\/\/raw\.githubusercontent\.com\/Homebrew\/install\/HEAD\/install\.sh\)\\""$/);
  // Checked by Apple's shasum, against the pin, before run_as.
  assert.ok(body.indexOf('/usr/bin/shasum -a 256') < body.indexOf('run_as "$SUDO_USER"'));
  // The Command Line Tools are still asked first, and still stop with
  // Apple's line: an offer of Homebrew reorders nothing a Mac is asked.
  const clt = SH.indexOf('if ! xcode-select -p >/dev/null 2>&1; then');
  const call = SH.search(/^\s+offer_homebrew$/m);
  assert.ok(clt > 0 && call > clt, 'Homebrew is offered before the developer tools are checked');
  // And asked only where a question can be: confirm exists by then.
  assert.ok(SH.indexOf('\nconfirm() {') < call, 'offer_homebrew is called before confirm() is defined');
});
