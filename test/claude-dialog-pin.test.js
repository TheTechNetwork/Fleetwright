// The Claude Code release this repository pins, and the check that makes it
// draw its dialogs.
//
//   node --test test/claude-dialog-pin.test.js
//
// scripts/claude-dialog-check.mjs runs the real release in CI, which downloads
// it. What is tested here is which release that is, what
// src/fleet/host/claude-dialogs.js makes of a screen, and the check itself
// driving a CLI in tmux: a stand-in that draws screens captured from
// Claude Code 2.1.358 (test/fixtures/claude-2.1.358-*.txt) by this check.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DIALOGS, screenProblems, unlistedTrustQuestions } from '../src/fleet/host/claude-dialogs.js';
import { readPrompt } from '../src/fleet/host/prompt.js';
import { AWAITING_RE } from '../src/fleet/host/watcher.js';
import { claudeCodeVersion, PINNED_IN } from '../scripts/claude-dialog-check.mjs';

const tmux = spawnSync('tmux', ['-V']).status === 0;
const here = new URL('..', import.meta.url).pathname;
/** @param {string} name */
const fixture = (name) => readFileSync(path.join(here, 'test/fixtures', `claude-2.1.358-${name}.txt`), 'utf8');
/** @param {string} name */
const dialog = (name) => /** @type {import('../src/fleet/host/claude-dialogs.js').Dialog} */ (DIALOGS.find((d) => d.name === name));

/**
 * The trust dialog as 2.1.346 drew it: a title, and under it the question
 * that 2.1.358 dropped. A host that installed Claude Code itself may run it.
 */
const TRUST_346 = readFileSync(path.join(here, 'test/fixtures/claude-2.1.346-trust.txt'), 'utf8');
/** The entry that named it then. */
const TITLED_346 = { ...dialog('the workspace trust dialog'), anchor: 'Accessing workspace:', exact: false };

/** What 2.1.358 drew, by dialog. */
const DRAWN = {
  'the workspace trust dialog': fixture('trust'),
  "/cd's move-directory dialog": fixture('cd-move'),
  "/cd's project-settings dialog": fixture('cd-settings'),
  'the worktree dialog': fixture('worktree'),
  'the Bash permission dialog': fixture('bash'),
};

test('the release checked is the one the macOS hosts and the session image pin, read as Renovate reads it', () => {
  // One Renovate pull request bumps all three files, so a version that is
  // read the way Renovate reads it is current for as long as they are.
  assert.match(claudeCodeVersion(), /^\d+\.\d+\.\d+$/);
});

test('a pin that disagrees with the others is refused, by name', (t) => {
  // "The pinned release" stops meaning one thing when somebody bumps the
  // image by hand and not the hosts. Checking either would be checking
  // something one of them does not run.
  const root = mkdtempSync(path.join(tmpdir(), 'claude-pin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of ['renovate.json', ...PINNED_IN]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(here, file), path.join(root, file));
  }
  const image = path.join(root, 'sandbox/Containerfile');
  writeFileSync(image, readFileSync(image, 'utf8').replace(/ARG CLAUDE_VERSION=\S+/, 'ARG CLAUDE_VERSION=0.0.1'));
  assert.throws(() => claudeCodeVersion(root), /sandbox\/Containerfile 0\.0\.1/);
});

test('every dialog 2.1.358 drew is one the fleet notices and reads as what it is', () => {
  for (const [name, screen] of Object.entries(DRAWN)) {
    const { problems, notes } = screenProblems(dialog(name), screen);
    assert.deepEqual(problems, [], name);
    // And the ones it cannot answer are said out loud rather than passed over.
    assert.equal(notes.filter((n) => /cannot be answered/.test(n)).length, dialog(name).answered ? 0 : 1, name);
  }
});

test('a reworded trust question fails', () => {
  // The miss that started all of this: the question changed, the title did
  // not, and the watcher went blind to a dialog every new session opens on.
  const reworded = TRUST_346.replace(
    'Quick safety check: Is this a project you created or one you trust?',
    'Before you start: do you know and trust what is in this folder?',
  );
  const { problems } = screenProblems(TITLED_346, reworded);
  assert.ok(problems.some((p) => /^The workspace trust dialog is not read as a trust question/.test(p)), problems.join('\n'));
  // And where the title is the question, as on 2.1.358, by the title.
  const retitled = DRAWN['the workspace trust dialog'].replace('Trust this folder?', 'Do you know this folder?');
  assert.doesNotMatch(retitled, AWAITING_RE);
  assert.match(screenProblems(dialog('the workspace trust dialog'), retitled).problems.join('\n'), /“Trust this folder\?”\) is not on the screen[^]*Do you know this folder\?/);
});

test('the trust dialog is read on the pinned release and on the one before it was retitled', () => {
  for (const [version, screen] of [['2.1.346', TRUST_346], ['2.1.358', DRAWN['the workspace trust dialog']]]) {
    assert.match(screen, AWAITING_RE, version);
    const read = readPrompt(screen);
    assert.equal(read?.kind, 'trust', version);
    assert.equal(read?.question, 'Do you trust the files in this folder?', version);
  }
  // The option every release has drawn is not the question: a screen left
  // with only that is not a session waiting to be told about a folder.
  assert.doesNotMatch('   Yes, I trust this folder', AWAITING_RE);
});

test('a dialog that is not on the screen fails, and says what is', () => {
  const retitled = DRAWN["/cd's move-directory dialog"].replace('Moving to a new directory:', 'Change directory?');
  const { problems } = screenProblems(dialog("/cd's move-directory dialog"), retitled);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /“Moving to a new directory:”\) is not on the screen/);
  assert.match(problems[0], /Change directory\?/);
});

test('a retitled worktree dialog fails, because its title is the only thing the watcher knows it by', () => {
  // Its question is /cd's, which AWAITING_RE does not key on, and the hook
  // last said working when EnterWorktree began. Retitled, a session held on
  // it would read as working with a person needed, and nothing would say so.
  const retitled = DRAWN['the worktree dialog'].replace('Claude Code wants to use a worktree of:', 'Use a worktree of this repository?');
  assert.doesNotMatch(retitled, AWAITING_RE);
  const { problems } = screenProblems(dialog('the worktree dialog'), retitled);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /“Claude Code wants to use a worktree of:”\) is not on the screen[^]*Use a worktree of this repository\?/);
});

test('a dialog the fleet answers with a digit, drawn without digits, fails', () => {
  const hidden = DRAWN['the Bash permission dialog'].replace(/^(\s*❯?\s*)\d\. /gm, '$1');
  assert.notEqual(hidden, DRAWN['the Bash permission dialog']);
  const { problems } = screenProblems(dialog('the Bash permission dialog'), hidden);
  assert.ok(problems.some((p) => /Bash permission dialog offers no numbered choice/.test(p)), problems.join('\n'));
});

test('a trust question in the binary that no screen and no listed dialog says fails', () => {
  // Bytecode keeps its strings pooled end to end, as here. The workspace
  // trust question is on its screen, /cd's is on its own wrapped across two
  // rows, and a worktree's is on none.
  const pool = Buffer.from(
    '\0\x07pull request #Quick safety check: Is this a project you created or one you trust? (Like your own code' +
      "\0t worked here before. Is this a directory you created or one you trust?session keeps" +
      '\0Opening a worktree:Is this a worktree you created or one you trust?Yes, open it',
    'latin1',
  );
  const seen = [TRUST_346, DRAWN["/cd's move-directory dialog"]];
  assert.deepEqual(unlistedTrustQuestions(pool, seen), ['Is this a worktree you created or one you trust?']);
});

/**
 * A `claude` that draws what 2.1.358 drew, from the fixtures beside it, the
 * way the real one gets there: the trust dialog in a folder its config does
 * not trust, and from its prompt, the /cd dialogs, the worktree one and the
 * Bash one.
 *
 * @param {string} dir
 * @param {{ move?: string, quitAt?: string, words?: string[] }} [how]
 */
function standIn(dir, how = {}) {
  const words = how.words ?? ['Error: Workspace not trusted. Please run `claude` in ', 'Quick safety check: is this a project you created or one you trust?', 'Resuming the full session ', 'Resume from summary', 'Resume full session'];
  writeFileSync(path.join(dir, 'trust.txt'), DRAWN['the workspace trust dialog']);
  writeFileSync(path.join(dir, 'cd-move.txt'), how.move ?? DRAWN["/cd's move-directory dialog"]);
  writeFileSync(path.join(dir, 'cd-settings.txt'), DRAWN["/cd's project-settings dialog"]);
  writeFileSync(path.join(dir, 'worktree.txt'), DRAWN['the worktree dialog']);
  writeFileSync(path.join(dir, 'bash.txt'), DRAWN['the Bash permission dialog']);
  writeFileSync(path.join(dir, 'prompt.txt'), ' Claude Code, a stand-in\n\n' + '─'.repeat(80) + '\n❯ \n' + '─'.repeat(80) + '\n');
  const bin = path.join(dir, 'claude');
  writeFileSync(
    bin,
    `#!/bin/bash
# The strings a binary carries for the dialogs the check cannot draw:
${words.map((w) => `# ${w}`).join('\n')}
here="$(dirname "$0")"
[ "$1" = --version ] && { echo '2.1.358 (Claude Code)'; exit 0; }
draw() { printf '\\033[2J\\033[H'; cat "$here/$1.txt"; }
grep -qF "\\"$PWD\\"" "$CLAUDE_CONFIG_DIR/.claude.json" || { draw trust; exec sleep 600; }
draw prompt
line=
while IFS= read -rsn1 c; do
  case "$c" in
    $'\\e') draw prompt; line= ;;
    '') case "$line" in
          "/cd "*) t="\${line#/cd }"
                   if [ -f "$t/.claude/settings.json" ]; then ${how.quitAt === 'cd-settings' ? 'exit 3' : 'draw cd-settings'}; else draw cd-move; fi ;;
          "Use the worktree at "*) draw worktree ;;
          *) draw bash ;;
        esac
        line= ;;
    *) line+="$c" ;;
  esac
done
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** @param {string} bin */
function runCheck(bin) {
  return spawnSync(process.execPath, [path.join(here, 'scripts/claude-dialog-check.mjs')], {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, CLAUDE_BIN: bin, GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '' },
  });
}

test('the check drives the CLI it is given in a terminal, and passes what draws every dialog right', { skip: !tmux && 'needs tmux' }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-stand-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runCheck(standIn(dir));
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  // Each one drawn, from the session the fleet would see it in.
  for (const name of Object.keys(DRAWN)) assert.match(r.stdout, new RegExp(`^--- ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, as drawn by `, 'm'));
  // And what it could not draw is said, every time.
  assert.match(r.stdout, /NOT CHECKED: the Remote Control trust question/);
  assert.match(r.stdout, /NOT CHECKED: the resume dialog/);
});

test('the check fails a CLI that misdraws one dialog, never draws another, and has lost the words of a third', { skip: !tmux && 'needs tmux' }, (t) => {
  // A check that saw nothing has not passed: a CLI that quits before the
  // project-settings dialog fails here rather than leaving it out.
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-stand-in-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Its title is there and its words are the permission dialog's. A title that
  // is gone is the test above: the check waits two minutes for it.
  const move = DRAWN["/cd's move-directory dialog"].replace("This session hasn't worked here before.", 'Do you want to proceed?');
  const words = ['Error: Workspace not trusted. Please run `claude` in ', 'Quick safety check: is this a project you created or one you trust?', 'Resuming the full session '];
  const r = runCheck(standIn(dir, { move, quitAt: 'cd-settings', words }));
  assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /\/cd's move-directory dialog is read as a permission question/);
  assert.match(r.stderr, /\/cd's project-settings dialog \(“Now in a new directory:”\) is not on the screen[^]*Claude Code exited with 3/);
  assert.match(r.stderr, /The Bash permission dialog \(“Bash command”\) is not on the screen/);
  assert.match(r.stderr, /The resume dialog is not drawn by this check, and the words its matchers key on are gone from the binary: “Resume from summary”, “Resume full session”/);
});
