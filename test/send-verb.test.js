// `send`, the verb, as the protocol holds it (protocol 34, intents.js).
//
//   node --test test/send-verb.test.js
//
// A message is typed into a terminal as a person's words. What this file
// protects is the door those words come through: what a box validates off the
// wire is letters and line breaks, bounded in bytes, never rewritten, and a
// box from before the verb is never handed one. Who may send is
// test/send-coordinator.test.js; what is typed, and when, is the hub's
// (test/send-queue.test.js, test/send-pane.test.js).

import test from 'node:test';
import assert from 'node:assert/strict';

import { VERBS, PROTOCOL_VERSION, SEND_PROTOCOL, buildIntent, checkParams, validateIntent } from '../src/fleet/protocol/intents.js';
import { MESSAGE_MAX, TASK_MAX, messageProblem } from '../src/core/text.js';

/** `send` with this text, as a box validates it off the wire. @param {unknown} text @param {Record<string, unknown>} [more] */
const sent = (text, more = {}) => checkParams('send', { name: 'build', text, ...more });

const KEY = 'send.text holds a character that is a key and not a letter: a tab, a carriage return or an escape. A message is words and line breaks.';

test('a message is words and line breaks: every character a terminal reads as a key is refused, in words, and nothing is rewritten', () => {
  // What stays exactly as written: line breaks, runs of spaces, quotes,
  // dollars, a leading dash, non-ASCII, a character outside the BMP.
  const kept = 'Rebase onto main,\n\n  then  run `make test` — "all" of it; $HOME stays.\n-v is not a flag here. ✓ 🧪';
  const ok = sent(kept);
  assert.equal(ok.ok, true, /** @type {any} */ (ok).error);
  assert.equal(/** @type {any} */ (ok).params.text, kept, 'the words a phone signed are not the words a box was handed');

  // Each of these is a key press in a pane, measured on a real one: ESC and
  // a CSI sequence are swallowed, a tab is dropped, U+0003 is Ctrl-C, CR is
  // Enter. C1 and the Unicode line separators are line breaks to some
  // terminals; the bidirectional overrides reorder what a person reads back.
  const keys = {
    tab: 'a\tb', 'carriage return': 'a\r\nb', escape: 'before\u001b[2Jafter', 'ctrl-c': 'stop\u0003', backspace: 'a\u0008b',
    delete: 'a\u007fb', 'c1 csi': 'a\u009bb', nel: 'a\u0085b', 'line separator': 'a\u2028b', 'paragraph separator': 'a\u2029b',
    'right-to-left override': 'a\u202eb', 'vertical tab': 'a\u000bb', 'form feed': 'a\u000cb',
  };
  for (const [what, text] of Object.entries(keys)) {
    const r = sent(text);
    assert.deepEqual([r.ok, /** @type {any} */ (r).code, /** @type {any} */ (r).error], [false, 'bad_params', KEY], what);
  }
  // A NUL is said as one, as it is for a task and a file.
  assert.equal(/** @type {any} */ (sent('a\0b')).error, 'send.text contains a null byte');
  // Nothing to type is not a message, and neither is only white space.
  assert.equal(/** @type {any} */ (sent('')).error, 'send.text is empty.');
  assert.equal(/** @type {any} */ (sent(' \n \n')).error, 'send.text is empty.');
  assert.equal(/** @type {any} */ (checkParams('send', { name: 'build' })).error, 'send requires "text"');
  assert.equal(/** @type {any} */ (sent(7)).error, 'send.text must be text');
});

test('a message is as long as a task may be, counted in bytes and not characters', () => {
  assert.equal(MESSAGE_MAX, TASK_MAX);
  assert.equal(VERBS.send.params.text.max, MESSAGE_MAX);
  assert.equal(sent('x'.repeat(MESSAGE_MAX)).ok, true);
  // Said in bytes, as it is counted and as both phones say it: "8KB" is
  // 8,192, which this is not.
  assert.equal(/** @type {any} */ (sent('x'.repeat(MESSAGE_MAX + 1))).error, 'send.text is larger than 8,000 bytes');
  // 2,667 characters of three bytes each are 8,001 bytes: under the limit as
  // JavaScript counts a string, over it as a terminal receives one.
  const wide = '\u2713'.repeat(2667);
  assert.ok(wide.length < MESSAGE_MAX);
  assert.equal(/** @type {any} */ (sent(wide)).error, 'send.text is larger than 8,000 bytes');
  assert.equal(sent('\u2713'.repeat(2666)).ok, true);
});

test('interrupt is yes or absent, and nothing else rides beside a message', () => {
  assert.equal(sent('stop that', { interrupt: 'yes' }).ok, true);
  for (const bad of [true, 'no', 'true', 1, '']) {
    assert.equal(/** @type {any} */ (sent('stop that', { interrupt: bad })).error, 'send.interrupt must be one of yes', String(bad));
  }
  // The words are one named field. A second one, whatever it is called, is
  // not a way to carry more of them.
  assert.match(/** @type {any} */ (sent('x', { message: 'y' })).error, /^send takes no parameter "message" — it takes: name, text, interrupt$/);
});

test('a box from before the verb is never handed a message, and one on it is handed it whole', () => {
  assert.equal(SEND_PROTOCOL, 34);
  assert.ok(PROTOCOL_VERSION >= SEND_PROTOCOL);
  const spec = { id: 'send-verb-0001', verb: 'send', params: { name: 'build', text: 'line one\nline two', interrupt: 'yes' }, actor: 'nina@example.test' };
  // Its name and its words are required and newer than the box: not dropped,
  // which would be a `send` with nothing to send, but refused to be built.
  assert.throws(() => buildIntent({ ...spec, speaks: SEND_PROTOCOL - 1 }), /this host speaks protocol 33 and send\.(name|text) needs 34/);
  const built = buildIntent({ ...spec, speaks: SEND_PROTOCOL });
  assert.deepEqual(built.params, spec.params);
  // And what arrives validates as what left.
  const atBox = validateIntent(JSON.parse(JSON.stringify(built)));
  assert.equal(atBox.ok, true);
  assert.deepEqual(/** @type {any} */ (atBox).intent.params, spec.params);
});

test('the one check is the one the hub’s own door runs: a label of the caller’s, and the same answers', () => {
  // src/adapters/http.js holds the field to this function too (the hub's
  // API takes it from anything with its token), so the two cannot disagree
  // about which characters are keys.
  assert.equal(messageProblem('fine\nwords'), null);
  assert.equal(messageProblem('a\tb'), 'message holds a character that is a key and not a letter: a tab, a carriage return or an escape. A message is words and line breaks.');
  assert.equal(messageProblem('', 'the message'), 'the message is empty.');
  assert.equal(messageProblem(undefined), 'message must be text');
});
