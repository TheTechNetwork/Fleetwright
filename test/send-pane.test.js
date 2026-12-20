// A message typed into a running session, on a REAL tmux pane.
//
//   node --test test/send-pane.test.js
//
// `send` (protocol 34) types a person's words into a terminal. Three things
// about that can only be proven on a terminal, and each has a way to go
// wrong that every test with a stand-in for tmux would pass:
//
//   1. WHAT ARRIVES IS WHAT WAS SENT. tmux reads its own arguments first: a
//      literal ending in `;` loses the semicolon, one beginning with `-` is
//      an unknown flag, `Enter` and `C-c` are key names. The words go in as
//      hex bytes so there is nothing to read; this sends the strings that
//      break the other ways and reads back what the pane received.
//   2. WHEN IT IS TYPED. Only at a resting prompt: not while the session
//      works, not into a permission dialog (where a digit is an answer),
//      not over words somebody is typing, not at a screen with no prompt.
//   3. WHAT THE HUB SAYS HAPPENED. `delivered` only when the session's
//      screen shows it took the message; `typed` when the keys went in and
//      nothing did; never typed twice.
//
// The session manager is the real one, tmux is real, and the session's
// `claude` is test/helpers/stand-in-prompt.mjs: a program that draws Claude
// Code's prompt in the pane and writes down every byte it is sent. What the
// real CLI does with the same keys is scripts/claude-send-check.mjs, on the
// release this repository pins; the hub's own rules, with the clock and the
// pane scripted, are test/send-queue.test.js.
//
// These sessions run outside the sandbox and report no hooks, which is every
// session on a runner (docs/ephemeral-hosts.md): the screen is the only
// witness, read twice two seconds apart. So this file is slow on purpose,
// and it is the runner's shape that it proves.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Registry } from '../src/core/registry.js';
import { SessionManager } from '../src/core/sessions.js';
import { killSession, sendKeys, captureScreen, typingPieces, TYPE_PIECE_BYTES } from '../src/core/tmux.js';
import { promptState } from '../src/core/prompt-state.js';
import { idleMachine } from './helpers/idle-machine.js';
import { HttpAdapter } from '../src/adapters/http.js';
import { ensureApiToken } from '../src/core/api-token.js';
import { toCommandLine, commandMeta } from '../src/fleet/host/sidecar.js';

const tmux = spawnSync('tmux', ['-V']).status === 0;
const STAND_IN = fileURLToPath(new URL('./helpers/stand-in-prompt.mjs', import.meta.url));
const SENDER = 'fleet:e@example.com';

/** @param {() => boolean} ok @param {number} ms */
const until = async (ok, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return true;
  return ok();
};

/**
 * A session manager on a tmux server of its own, and a way to start a
 * session whose `claude` is the stand-in, starting as `how` says.
 *
 * @param {import('node:test').TestContext} t
 */
async function world(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fw-send-'));
  /** @type {string[]} */
  const names = [];
  // A tmux server of this test's own (test/start-task.test.js says why).
  const env = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX };
  process.env.TMUX_TMPDIR = dir;
  delete process.env.TMUX;
  const cfg = /** @type {any} */ ({
    stateDir: path.join(dir, 'state'), profileDir: path.join(dir, 'profiles'), workdir: path.join(dir, 'work'),
    stateFile: path.join(dir, 'state.json'), spoolFile: path.join(dir, 'spool'),
    bind: '127.0.0.1', port: 0, token: '', hostname: 'testbox', sandbox: false, claudeBin: '', remoteControl: false,
    skipPermissions: true, maxSessions: 8, loginEnabled: true, sandboxCredentialsFile: '', binTtlMs: 0,
  });
  const { applyVault } = await import('../src/core/vault-store.js');
  applyVault(cfg, { accounts: [{ email: 'e@example.com', items: [{ name: 'claude', value: 'sk-ant-oat01-x' }] }] });
  const registry = new Registry({ stateFile: cfg.stateFile, spoolFile: cfg.spoolFile });
  /** @type {SessionManager[]} */
  const managers = [];
  const manager = () => {
    const m = new SessionManager(cfg, registry, null);
    m.machine = idleMachine();
    managers.push(m);
    return m;
  };
  const sessions = manager();
  // THE HUB'S OWN PACE IS TWO SECONDS between the two reads of a screen no
  // hook vouches for, and two between looks at what waits. Every test here
  // but one keeps both rules and shortens the waits, so the file is not a
  // minute of sleeping; the one that does not is the hub as it ships.
  /** @param {SessionManager} m */
  const quicken = (m) => {
    m.messages.settleMs = 300;
    m.messages.drainMs = 400;
  };
  t.after(() => {
    for (const m of managers) m.messages.close();
    for (const n of names) killSession(n);
    spawnSync('tmux', ['kill-server']);
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  });
  /**
   * Start `name` on the stand-in. Resolves once its prompt is drawn.
   * @param {string} name @param {string} [how]  STANDIN_START
   */
  const start = async (name, how = 'rest') => {
    const log = path.join(dir, `${name}.log`);
    const bin = path.join(dir, `claude-${name}`);
    writeFileSync(bin, `#!/bin/sh\nSTANDIN_LOG='${log}' STANDIN_START='${how}' exec '${process.execPath}' '${STAND_IN}'\n`);
    chmodSync(bin, 0o755);
    cfg.claudeBin = bin;
    names.push(name);
    const started = await sessions.start({ name, actor: SENDER });
    assert.equal(started.ok, true, started.message);
    assert.ok(await until(() => existsSync(log), 10_000), `${name} never drew its prompt`);
    /** Everything the stand-in wrote down, of one kind or of every kind. @param {string} [kind] */
    const seen = (kind) => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => !kind || e.kind === kind);
    return { name, seen, submitted: () => seen('submit').map((e) => e.text) };
  };
  /** @param {string} name @param {string} text @param {{ interrupt?: boolean, id?: string }} [how] */
  const send = (name, text, how = {}) => sessions.send({ name, text, actor: SENDER, ...how });
  return { sessions, registry, start, send, manager, cfg, dir, quicken };
}

test('the pieces a message is typed in never cut a character in half, and add up to the message', () => {
  // Pure, and here because it is what the pane test below depends on: a
  // piece that ended on half a character would hand the terminal bytes it
  // has to hold until the next piece, and one that gives up prints U+FFFD.
  const text = `${'\u2713'.repeat(100)}é🧪${'x'.repeat(250)}\n${'\u{1F9EA}'.repeat(40)}`;
  const bytes = new TextEncoder().encode(text);
  const pieces = typingPieces(bytes);
  assert.ok(pieces.length > 5);
  assert.ok(pieces.every((p) => p.length <= TYPE_PIECE_BYTES && p.length > 0));
  assert.deepEqual(Buffer.concat(pieces.map((p) => Buffer.from(p))), Buffer.from(bytes));
  for (const p of pieces) assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(p).length > 0, true, 'a piece is not whole characters');
});

test('what a session receives is what was sent, byte for byte, whatever tmux would have made of it', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  const s = await start('exact');
  // Each of these is a string one way of typing gets wrong, measured on
  // tmux 3.4: `-l` drops a trailing `;`, fails on a leading `-`, and a bare
  // word that is a key name is pressed as the key.
  const cases = [
    'ends with a semicolon;',
    '-starts with a dash, like a flag',
    'Enter',
    'C-c',
    'quotes \'single\' and "double" and `back`, $HOME, $(id), \\n is two characters',
    'naïve façade — “curly” ✓ 🧪 日本語',
    Array.from({ length: 40 }, (_, i) => `line ${i + 1} of forty`).join('\n'),
    `eight thousand bytes ${'word '.repeat(1595)}ENDS`,
  ];
  assert.equal(Buffer.byteLength(/** @type {string} */ (cases.at(-1))), 8000);
  for (const text of cases) {
    const r = await send(s.name, text);
    assert.equal(r.ok, true, r.message);
    // No hook to say so here: its screen showing the message taken is what
    // makes this `delivered` and not `typed`.
    assert.deepEqual([r.sent, r.position], ['delivered', 0], `${JSON.stringify(text.slice(0, 40))}: ${r.message}`);
    assert.equal(s.submitted().at(-1), text, 'the words the session received are not the words that were sent');
  }
  assert.equal(s.submitted().length, cases.length, 'a message was typed more than once, or not at all');
  // THE LONG ONE WENT IN AS TYPING: many reads of the terminal, none of them
  // the size of a paste. Claude Code reads a burst of 1,200 bytes or more as
  // a paste and hands the model `<pasted_content>`, not a person's words.
  const reads = s.seen('read').map((e) => e.bytes);
  assert.ok(Math.max(...reads) < 800, `a burst of ${Math.max(...reads)} bytes reached the terminal at once`);
  assert.ok(reads.length > 8000 / 800, 'eight thousand bytes arrived in too few reads to have been typed');
  // And nothing the hub did pressed Esc or Ctrl-C at a resting prompt.
  assert.deepEqual([s.seen('esc'), s.seen('ctrl-c')], [[], []]);
});

test('a message waits while the session works, and is typed once when it is back at its prompt', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions } = await world(t);
  const s = await start('busy', 'work:3000');
  const first = await send(s.name, 'first, while it works');
  assert.deepEqual([first.ok, first.sent, first.position, first.queuedMessages, first.why], [true, 'queued', 1, 1, 'working'], first.message);
  assert.match(first.message, /^"busy" is working, so nothing was typed\. Your message is next in line and is typed when it is back at its prompt\.$/);
  const second = await send(s.name, 'second, behind it');
  assert.deepEqual([second.sent, second.position, second.queuedMessages], ['queued', 2, 2]);
  assert.deepEqual(s.seen('submit'), [], 'something was typed into a session that was working');
  // The session's row says how many wait.
  assert.equal(sessions.list().find((r) => r.name === 'busy')?.queuedMessages, 2);

  // ONE EACH TIME IT COMES BACK TO ITS PROMPT, in the order they were sent,
  // and never the same one twice.
  assert.ok(await until(() => s.submitted().length === 2, 25_000), `typed ${JSON.stringify(s.submitted())}`);
  assert.deepEqual(s.submitted(), ['first, while it works', 'second, behind it']);
  await new Promise((r) => setTimeout(r, 2_500));
  assert.deepEqual(s.submitted(), ['first, while it works', 'second, behind it'], 'a message that had been typed was typed again');
  assert.equal(sessions.list().find((r) => r.name === 'busy')?.queuedMessages, 0);
  // Each is in the session's events, queued and then delivered, with who
  // sent it and how many bytes, and none of its words.
  const events = sessions.messages.events().filter((e) => e.name === 'busy');
  assert.deepEqual(events.map((e) => [e.kind, e.by, e.bytes]), [
    ['queued', SENDER, 21], ['queued', SENDER, 17], ['delivered', SENDER, 21], ['delivered', SENDER, 17],
  ]);
  assert.deepEqual(events.filter((e) => e.kind === 'delivered').map((e) => e.confirmed), ['screen', 'screen']);
  assert.doesNotMatch(JSON.stringify(events), /while it works|behind it/);
});

test('nothing is ever typed into a permission dialog: the message waits behind the answer', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  const s = await start('asking', 'ask');
  assert.equal(promptState(captureScreen(s.name)), 'asking');
  // `2` first, because at a real dialog a digit is an answer: this message
  // typed there would pick "Yes, and don't ask again".
  const r = await send(s.name, '2 is the option I do not want');
  assert.deepEqual([r.ok, r.sent, r.position, r.why], [true, 'queued', 1, 'asking'], r.message);
  assert.match(r.message, /is asking a question, so nothing was typed: a message is never typed into a question\./);
  // AN INTERRUPT DOES NOT PRESS ESC THERE EITHER: Esc at a dialog answers it.
  const urgent = await send(s.name, 'stop and do this instead', { interrupt: true });
  assert.deepEqual([urgent.sent, urgent.position, urgent.interrupted, urgent.why], ['queued', 1, false, 'asking']);
  assert.match(urgent.message, /^"asking" is asking a question, and Esc there would answer it for you, so nothing was interrupted\. The message waits behind the answer, first in line\.$/);
  await new Promise((r) => setTimeout(r, 2_500));
  assert.deepEqual([s.seen('key-at-dialog'), s.seen('esc'), s.seen('submit')], [[], [], []], 'the hub sent keys to a session that was asking a question');

  // SOMEBODY ANSWERS IT (here, by dismissing it at the machine), and the two
  // are typed at the prompt that comes back: the interrupt's first, as it
  // went to the front, and the other behind it.
  sendKeys(s.name, ['Escape']);
  assert.ok(await until(() => s.submitted().length === 2, 25_000), `typed ${JSON.stringify(s.submitted())}`);
  assert.deepEqual(s.submitted(), ['stop and do this instead', '2 is the option I do not want']);
  assert.deepEqual(s.seen('esc').map((e) => e.while), ['ask'], 'the only Esc was the person’s own');
});

test('an interrupt presses Esc only while the session works, and types under a message the CLI put back', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  // AT REST: nothing to interrupt, and Esc there opens Claude Code's rewind.
  const rested = await start('rested');
  const calm = await send(rested.name, 'no need for Esc', { interrupt: true });
  assert.deepEqual([calm.sent, calm.interrupted], ['delivered', false], calm.message);
  assert.match(calm.message, /^"rested" was at its prompt, so there was nothing to interrupt\. Typed into "rested" at its prompt, and it took it\.$/);
  assert.deepEqual(rested.seen('esc'), []);

  // WORKING: Esc once, then the message. This turn is one the CLI puts back
  // in its input when it is interrupted, as the real one does when no tool
  // had run: the correction goes under it, two lines down, so the session
  // has both and not the correction alone.
  const s = await start('turning');
  const task = await send(s.name, 'build everything [work:30000] [restore]');
  assert.equal(task.sent, 'delivered', task.message);
  assert.ok(await until(() => promptState(captureScreen(s.name)) === 'working', 5_000));
  const r = await send(s.name, 'stop: build only the tests', { interrupt: true });
  assert.deepEqual([r.ok, r.sent, r.interrupted, r.position], [true, 'delivered', true, 0], r.message);
  assert.deepEqual(s.seen('esc').map((e) => e.while), ['work'], 'Esc was pressed more than once, or not while it was working');
  assert.deepEqual(s.submitted(), ['build everything [work:30000] [restore]', 'build everything [work:30000] [restore]\n\nstop: build only the tests']);
});

test('a message is not typed over words somebody is typing, or at a screen with no prompt on it', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  const s = await start('theirs', 'typing:half a thought');
  assert.equal(promptState(captureScreen(s.name)), 'typing');
  const r = await send(s.name, 'mine');
  assert.deepEqual([r.sent, r.why], ['queued', 'typing'], r.message);
  assert.match(r.message, /^Somebody is typing at "theirs"’s prompt, so nothing was typed over them\./);
  // A full-screen page of the CLI's own (`/status` leaves one up): no box.
  const page = await start('paged', 'page');
  assert.equal(promptState(captureScreen(page.name)), 'unknown');
  const unseen = await send(page.name, 'hello');
  assert.deepEqual([unseen.sent, unseen.why], ['queued', 'unseen'], unseen.message);
  await new Promise((res) => setTimeout(res, 2_500));
  assert.deepEqual([s.seen('read'), page.seen('read')], [[], []], 'keys were sent to a prompt that was not at rest');
  // The person sends their own line; the prompt is empty again, and the
  // message that waited is typed after it.
  sendKeys(s.name, ['Enter']);
  assert.ok(await until(() => s.submitted().length === 2, 20_000), `typed ${JSON.stringify(s.submitted())}`);
  assert.deepEqual(s.submitted(), ['half a thought', 'mine']);
});

test('“delivered” needs the session to have taken it: keys that went in and were not taken are “typed”, and not sent again', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  // Three seconds to be confirmed in, where the hub gives ten: what this
  // test waits out is that nothing confirms it.
  sessions.messages.confirmMs = 3_000;
  const s = await start('deaf');
  // The stand-in takes Enter and does nothing with this one, as Claude Code
  // does with a line it reads as unfinished: the words stay in the box.
  const r = await send(s.name, 'are you there [deaf]', { id: 'send-pane-deaf-0001' });
  assert.deepEqual([r.ok, r.sent, r.position], [true, 'typed', 0], r.message);
  assert.match(r.message, /Nothing has confirmed yet that it took the message; it is not typed again/);
  assert.equal(s.seen('enter-ignored').length, 1);
  // THE SAME SEND, RETRIED, is answered with what happened and types nothing.
  const reads = s.seen('read').length;
  const again = await send(s.name, 'are you there [deaf]', { id: 'send-pane-deaf-0001' });
  assert.deepEqual([again.sent, again.message], [r.sent, r.message]);
  assert.equal(s.seen('read').length, reads, 'a retried send typed its message a second time');
});

test('a dialog that comes up as the words go in is not answered with Enter, and the message is said to be not sent', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, quicken } = await world(t);
  quicken(sessions);
  const s = await start('raced', 'dialog-after:10');
  const r = await send(s.name, 'a long enough message that a dialog arrives in the middle of it');
  assert.deepEqual([r.ok, r.code], [false, 'not_sent'], r.message);
  assert.match(r.message, /left its prompt as the message was going in, so Enter was not pressed and it was not sent\./);
  // What reached the dialog is what was already on its way. Enter is not
  // among it: a dialog's default option was not chosen by a message.
  assert.ok(s.seen('key-at-dialog').length > 0);
  assert.equal(s.seen('key-at-dialog').some((e) => e.byte === 0x0d), false, 'Enter was pressed at a dialog');
  assert.deepEqual(sessions.messages.events().filter((e) => e.name === 'raced').map((e) => [e.kind, e.why]), [['dropped', 'not-sent']]);
});

test('stopping a session drops what waited and says how many; a hub that restarts reports what it lost and types none of it', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, send, sessions, registry, manager, quicken } = await world(t);
  quicken(sessions);
  const s = await start('stopped', 'work:60000');
  await send(s.name, 'one');
  await send(s.name, 'two');
  const stop = await sessions.stop({ name: s.name, actor: SENDER });
  assert.equal(stop.ok, true, stop.message);
  assert.match(stop.message, /2 messages that were waiting to be typed into it were dropped, and will not be typed\./);
  assert.deepEqual(sessions.messages.events().filter((e) => e.name === 'stopped' && e.kind === 'dropped').map((e) => e.why), ['stopped', 'stopped']);
  assert.deepEqual(registry.get('stopped')?.queued, []);
  assert.equal((await send(s.name, 'three')).code, 'not_running');

  // A HUB RESTART. The session goes on working in tmux; the process that
  // held the words is gone. What the record keeps is who and how much.
  const kept = await start('kept', 'work:3500');
  const waiting = await send(kept.name, 'typed after the restart, if this is wrong', { id: 'send-pane-kept-0001' });
  assert.equal(waiting.sent, 'queued');
  assert.deepEqual(registry.get('kept')?.queued?.map((q) => [q.id, q.by, q.bytes]), [['send-pane-kept-0001', SENDER, 41]]);
  assert.doesNotMatch(JSON.stringify(registry.get('kept')), /if this is wrong/, 'a message’s words are on the session’s record');
  sessions.messages.close();
  const after = manager();
  quicken(after);
  assert.deepEqual(after.messages.events().map((e) => [e.name, e.kind, e.why, e.by, e.bytes, e.key]), [['kept', 'dropped', 'restart', SENDER, 41, 'send-pane-kept-0001:dropped']]);
  assert.deepEqual(registry.get('kept')?.queued, []);
  assert.equal(after.list().find((r) => r.name === 'kept')?.queuedMessages, 0);
  // It comes back to its prompt, and nothing is typed into it: not late,
  // and not by either process.
  assert.ok(await until(() => kept.seen('rested').length === 1, 15_000));
  await after.messages.tick();
  await new Promise((r) => setTimeout(r, 2_500));
  assert.deepEqual(kept.seen('read'), [], 'a message that waited through a restart was typed afterwards');
});

// THE WHOLE WAY ACROSS ONE BOX, as a send from the fleet travels it: the
// sidecar's line and the fields beside it, through the hub's own HTTP door
// and its command table, into the session manager and the pane. Each hop has
// a way to lose the words or to read them: the line is split on spaces and
// logged, a field can be dropped, a retry can be typed again.
test('a send crosses the box as a line that names the session and a field that is the words, and a retry of it is not typed twice', { skip: !tmux && 'needs tmux' }, async (t) => {
  const { start, sessions, quicken, cfg } = await world(t);
  quicken(sessions);
  const login = /** @type {any} */ ({ status: () => ({ loggedIn: false }), isPending: () => false, pending: null });
  const token = ensureApiToken(cfg);
  const adapter = new HttpAdapter(cfg, { sessions, login, token });
  await adapter.start();
  t.after(() => adapter.server?.close());
  const port = /** @type {any} */ (adapter.server).address().port;
  /** @param {Record<string, unknown>} body */
  const command = async (body) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/command`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: r.status, body: /** @type {any} */ (await r.json()) };
  };
  const s = await start('door');

  // Words laid out to be read as anything but words: a flag, a second
  // command, a quote, a shell substitution.
  const WORDS = 'Use --force here; then\n/stop door\n"$(reboot)" xyzzy --interrupt';
  const intent = { verb: 'send', params: { name: 'door', text: WORDS }, actor: 'e@example.com', id: 'send-door-0001' };
  const line = toCommandLine(intent);
  assert.equal(line, '/send door', 'something of the message reached the command line');
  const beside = { ...commandMeta('send', intent.params, SENDER), messageId: intent.id };
  assert.equal(beside.message, WORDS);

  const first = await command({ command: line, ...beside });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.ok, first.body.sent, first.body.position, first.body.queuedMessages], [true, 'delivered', 0, 0], first.body.text);
  // Which message it was (protocol 36): the id its events carry too.
  assert.equal(first.body.messageId, 'send-door-0001');
  assert.deepEqual(s.submitted(), [WORDS]);
  // No interrupt was asked for by the words saying `--interrupt`.
  assert.deepEqual(s.seen('esc'), []);

  // THE SAME SEND AGAIN (the fleet retrying an intent whose answer it lost):
  // answered as before, and not one more key.
  const again = await command({ command: line, ...beside });
  assert.deepEqual(again.body, first.body);
  assert.deepEqual(s.submitted(), [WORDS]);

  // Words ON the line are refused, not read as the message or as flags.
  const onLine = await command({ command: '/send door please stop --interrupt', actor: SENDER, message: 'x' });
  assert.equal(onLine.body.ok, false);
  assert.match(onLine.body.text, /The message is sent beside the command, not on it/);
  const none = await command({ command: '/send door', actor: SENDER });
  assert.equal(none.body.ok, false);
  assert.match(none.body.text, /No message was sent/);
  // The door holds the protocol's own bounds, for anything with the token.
  assert.equal((await command({ command: '/send door', actor: SENDER, message: 'a\tb' })).status, 400);
  assert.equal((await command({ command: '/send door', actor: SENDER, message: 'x'.repeat(8001) })).status, 400);
  assert.equal((await command({ command: '/send door', actor: SENDER, message: ['x'] })).status, 400);
  assert.equal((await command({ command: '/send door', actor: SENDER, message: 'x', messageId: 'a b' })).status, 400);
  assert.deepEqual(s.submitted(), [WORDS], 'a refused send reached the session');

  // WHAT THE BOX SAYS HAPPENED, for its watcher: who and how big, and the
  // session's row counts what waits. Not a word of the message anywhere.
  const state = /** @type {any} */ (await (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json());
  assert.deepEqual(state.messageEvents.map((/** @type {any} */ e) => [e.key, e.kind, e.name, e.messageId, e.by, e.bytes, e.confirmed]), [['send-door-0001:delivered', 'delivered', 'door', 'send-door-0001', SENDER, Buffer.byteLength(WORDS), 'screen']]);
  const row = state.sessions.find((/** @type {any} */ r) => r.name === 'door');
  assert.deepEqual([row.queuedMessages, row.interruptible], [0, true]);
  assert.ok(!JSON.stringify(state).includes('xyzzy'), 'the words of a message are in what the hub publishes');
});
