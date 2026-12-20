#!/usr/bin/env node
// A stand-in for Claude Code's prompt, for a REAL tmux pane.
//
// Not a mock of tmux and not a model of Claude Code: a small program that
// draws, in a real terminal, the parts of Claude Code's screen the hub reads
// before it types a message into a session (src/core/prompt-state.js), and
// writes down every byte it is sent. A test starts it as a session's
// `claude`, sends through the session manager, and reads back what arrived
// (test/send-pane.test.js). What the real CLI does with the same keys is
// held on the release this repository pins by scripts/claude-send-check.mjs;
// this exists so the hub's own half (which state is which, what is typed and
// when, what is never typed) is proven on every run of the suite, on a real
// pane, without a 300 MB binary.
//
// THE SCREEN, row for row as Claude Code 2.1.346 to 2.1.353 draws it:
//
//   ❯ a message already sent            the conversation, above
//   ────────────────────────────────    a rule
//   ❯ what is typed                     the input box
//     its second line
//   ────────────────────────────────    a rule
//     ⏸ manual mode on · ? for shortcuts      at rest
//     ⏸ manual mode on · esc to interrupt     working
//
// and, in place of the box, the Bash permission dialog word for word
// (test/fixtures/claude-2.1.346-bash.txt).
//
// THE KEYS, as the real CLI reads them: a line feed is a line break in the
// input and a carriage return is Enter; Esc while working stops the turn,
// and puts the interrupted message back in the input when it is told to
// (the real CLI does when the turn had run no tool); Esc at a dialog
// dismisses it; Esc at rest is written down, because the real CLI opens its
// rewind there and the hub must never send it.
//
// WHAT A MESSAGE CAN ASK OF IT, by a word in square brackets anywhere in it:
//
//   [work:1500]   stay working that many milliseconds, then come back to rest
//   [restore]     if interrupted, put this message back in the input
//   [ask]         stop at the permission dialog instead of finishing
//   [deaf]        take Enter and do nothing: the message stays in the box
//
// and how it starts, by STANDIN_START: `rest` (the default), `work:<ms>`,
// `ask`, `typing:<words>` (somebody's half-typed line), `page` (a full
// screen with no box, as `/status` leaves), `dialog-after:<n>` (a dialog
// comes up once n bytes have been typed).
//
// Everything it receives goes to STANDIN_LOG as JSON lines, written whole.

import { appendFileSync } from 'node:fs';

const LOG = process.env.STANDIN_LOG || '/dev/null';
const START = process.env.STANDIN_START || 'rest';
const WIDTH = 80;
const RULE = '\u2500'.repeat(WIDTH);
const started = Date.now();

/** @param {Record<string, unknown>} entry */
const note = (entry) => appendFileSync(LOG, `${JSON.stringify({ at: Date.now() - started, ...entry })}\n`);

/** @type {'rest'|'work'|'ask'|'page'} */
let state = 'rest';
/** What is in the input box, as bytes not yet decoded. @type {number[]} */
let input = [];
/** The conversation above the box, a row each. @type {string[]} */
const said = [];
/** The message the turn in flight is about, when it asked to be put back. @type {string|null} */
let restorable = null;
/** @type {ReturnType<typeof setTimeout>|null} */
let working = null;
let dialogAfter = -1;
let typedBytes = 0;

const text = () => Buffer.from(input).toString('utf8');

/**
 * A message as rows: wrapped at the box's width, the prompt character on the
 * first and two spaces on the rest. The same in the box and in the
 * conversation above it, as the real CLI draws both.
 *
 * @param {string} message
 */
const wrapped = (message) => message.split('\n').flatMap((l) => {
  const chars = Array.from(l);
  const cut = [];
  for (let at = 0; at === 0 || at < chars.length; at += WIDTH - 2) cut.push(chars.slice(at, at + WIDTH - 2).join(''));
  return cut;
}).map((l, i) => (i === 0 ? `\u276f ${l}` : `  ${l}`));

function draw() {
  /** @type {string[]} */
  const rows = [];
  rows.push(...said.slice(-6));
  if (state === 'page') {
    rows.push('', ' Status   Config   Usage', '', ' Version: stand-in', ' Esc to exit');
  } else if (state === 'ask') {
    rows.push(RULE, ' Bash command', ' Create an empty file', ' touch fleetwright-dialog-check', ' Do you want to proceed?', ' \u276f 1. Yes', '   2. Yes, and don\u2019t ask again', '   3. No', '', ' tab to amend \u00b7 esc to cancel');
  } else {
    // Wrapped at the box's width, and no more than seven rows of it shown:
    // a longer message scrolls inside its box, and the rule above says how
    // many rows are out of sight, as the real CLI's does (`─── ↑ 33 more ──`).
    const boxed = wrapped(text());
    const above = Math.max(0, boxed.length - 7);
    const top = above ? `\u2500\u2500\u2500 \u2191 ${above} more ${'\u2500'.repeat(WIDTH - 14 - String(above).length)}` : RULE;
    // As the real CLI draws it: a NO-BREAK SPACE after the prompt character
    // in the box, and an ordinary one in the conversation above.
    rows.push('', top, ...boxed.slice(above).map((r) => r.replace(/^\u276f /, '\u276f\u00a0')), RULE);
    rows.push(state === 'work' ? '  \u23f8 manual mode on \u00b7 esc to interrupt' : '  \u23f8 manual mode on \u00b7 ? for shortcuts');
  }
  // Clear, home, and the rows cut to the width: nothing wraps into a rule.
  process.stdout.write(`\u001b[2J\u001b[H${rows.map((r) => Array.from(r).slice(0, WIDTH).join('')).join('\r\n')}`);
}

/** @param {number} ms */
function work(ms) {
  state = 'work';
  working = setTimeout(() => {
    working = null;
    restorable = null;
    state = 'rest';
    said.push('\u25cf Done.');
    note({ kind: 'rested' });
    draw();
  }, ms);
}

function submit() {
  const message = text();
  if (/\[deaf\]/.test(message)) {
    note({ kind: 'enter-ignored', text: message });
    return;
  }
  input = [];
  note({ kind: 'submit', text: message, bytes: Buffer.byteLength(message), while: state });
  said.push(...wrapped(message));
  restorable = /\[restore\]/.test(message) ? message : null;
  const ms = Number(/\[work:(\d+)\]/.exec(message)?.[1] ?? 0);
  if (/\[ask\]/.test(message)) {
    state = 'ask';
    note({ kind: 'dialog-up' });
  } else if (ms > 0) work(ms);
  else {
    said.push('\u25cf Done.');
    state = 'rest';
  }
}

function escape() {
  note({ kind: 'esc', while: state });
  if (state === 'work') {
    if (working) clearTimeout(working);
    working = null;
    state = 'rest';
    if (restorable !== null) {
      // As the real CLI does: the interrupted message is taken back out of
      // the conversation and put in the input.
      const rows = wrapped(restorable).length;
      said.splice(-rows, rows);
      input = [...Buffer.from(restorable)];
      restorable = null;
    }
  } else if (state === 'ask' || state === 'page') {
    state = 'rest';
  }
}

if (START.startsWith('work:')) work(Number(START.slice(5)) || 1000);
else if (START === 'ask') state = 'ask';
else if (START === 'page') state = 'page';
else if (START.startsWith('typing:')) input = [...Buffer.from(START.slice(7))];
else if (START.startsWith('dialog-after:')) dialogAfter = Number(START.slice(13)) || 0;

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on('data', (chunk) => {
  // How the keys arrived: one read of the terminal, its size, and when. A
  // test that wants to know they came in pieces counts these.
  note({ kind: 'read', bytes: chunk.length });
  for (const byte of chunk) {
    if (state === 'ask' && byte !== 0x1b) {
      // A KEY AT THE DIALOG. To the real CLI a digit here is an answer and
      // anything else lands in a message box under the question. The hub
      // must never send one, so every one is written down.
      note({ kind: 'key-at-dialog', byte });
      continue;
    }
    if (byte === 0x1b) escape();
    else if (byte === 0x0d) submit();
    else if (byte === 0x03) {
      note({ kind: 'ctrl-c' });
      process.exit(130);
    } else if (byte === 0x7f) input.pop();
    else {
      input.push(byte);
      typedBytes++;
      if (dialogAfter >= 0 && typedBytes >= dialogAfter && state === 'rest') {
        dialogAfter = -1;
        state = 'ask';
        note({ kind: 'dialog-up' });
      }
    }
  }
  draw();
});
process.on('SIGTERM', () => process.exit(0));
note({ kind: 'up', start: START });
draw();
