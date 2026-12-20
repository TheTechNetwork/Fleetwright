// Where a Claude Code session's prompt stands, read off its screen.
//
// One question, asked by the one thing that types words into a session
// (core/messages.js, `send`, protocol 34): may a message go in NOW? The
// answer is one of five words, and only one of them means yes.
//
//   resting   an input box is drawn, it is empty, nothing is working and no
//             dialog is up: the only state anything is typed in
//   working   the CLI says it is mid-turn (its own interrupt hint)
//   asking    a question or a permission dialog is on the screen
//   typing    the input box holds words somebody typed and has not sent
//   unknown   none of those can be read: starting up, a full-screen page of
//             the CLI's own, an engine that draws no box
//
// WHY A SCREEN AND NOT ONLY THE HOOKS. A session's own lifecycle hooks are
// the better witness where there are any (core/activity.js), and there are
// none on a session that runs outside the sandbox, which is every session on
// a runner (core/direct-config.js). And where there are, they have a hole a
// message would fall into: a turn interrupted before it ran a tool fires no
// Stop, so the hook's last word is "working" about a session sitting at its
// prompt. So the screen is read every time, and the hook is a second
// opinion (sessions.js, #sendState).
//
// WHY THE VISIBLE SCREEN AND NONE OF THE SCROLLBACK. The watcher reads sixty
// rows with scrollback, which is right for noticing a dialog and wrong for
// this: a permission question answered a moment ago is still in those rows,
// and read here it would hold every message behind an answer already given.
// What matters is what is on the screen as the keys go in.
//
// WHAT THIS DOES NOT SAY. That a session at `resting` will still be there
// when the last key lands: a person at the machine, or on Remote Control,
// can type in the same instant. The caller reads again before it presses
// Enter, and never presses it into a dialog; the race is narrowed, and said
// (docs/security.md), not closed.
//
// The regexes are the watcher's, imported and not copied: when Claude Code
// rewords a dialog, scripts/claude-dialog-check.mjs fails on the pinned
// release's own pull request, the fix is made once in watcher.js or
// prompt.js, and this file reads it. scripts/claude-send-check.mjs holds
// every screen this file is asked about, on the same release.

import { AWAITING_RE, WORKING_RE } from '../fleet/host/watcher.js';
import { readPrompt } from '../fleet/host/prompt.js';

/** @typedef {'resting'|'working'|'asking'|'typing'|'unknown'} PromptState */

/**
 * A row that is one of the two rules Claude Code draws its input box
 * between. A box holding more rows than it shows says so IN the rule:
 * `─── ↑ 33 more ─────`, measured with forty lines typed, and the same with
 * `↓` when the view is scrolled up.
 */
const RULE_RE = /^\u2500{2,}(?: [\u2191\u2193] \d+ more )?\u2500{2,}\s*$/;
/** A rule that says rows of the box are out of sight above or below it. */
const MORE_RE = /[\u2191\u2193] \d+ more/;
/** The first row of the input box: the prompt character, then what was typed. */
const PROMPT_ROW_RE = /^\u276f(?: |$)/;
/**
 * The space Claude Code draws between the prompt character and typed words
 * is a NO-BREAK SPACE (U+00A0), measured: `❯` then U+00A0 then the words, in
 * the box and in the conversation above it. An empty box has no such
 * character to see. Every row is read with it made an ordinary space, so
 * nothing downstream has to know.
 */
const NBSP_RE = /\u00a0/g;

/**
 * The input box at the bottom of a screen: the rows between the last two
 * rules, when the first of them begins with the prompt character. Null when
 * there is no such thing on the screen.
 *
 * THE LAST TWO RULES AND NOTHING LOOSER. A row beginning `❯` is not enough:
 * a permission dialog draws ` ❯ 1. Yes` for the option under the cursor, and
 * every message already sent is in the transcript as `❯ words`. Neither is
 * between the two rules at the bottom.
 *
 * A LONG MESSAGE DOES NOT FIT ITS BOX, and the CLI shows the last few rows
 * of it with the first out of sight: the prompt character is then not on the
 * screen at all, and the top rule says how many rows are above. Such a box
 * is one that holds words, whatever its first visible row begins with
 * (`scrolled`).
 *
 * @param {string} screen  a pane's visible text, plain
 * @returns {{ text: string, top: number, bottom: number, rows: string[], scrolled: boolean }|null}
 *   `text`, what of the box is on the screen, lines joined; `top` and
 *   `bottom`, the rows of its two rules; `rows`, the whole screen as rows,
 *   trailing blanks dropped; `scrolled`, more of it is out of sight
 */
export function inputBox(screen) {
  const rows = String(screen ?? '').replace(/\s+$/, '').split('\n').map((r) => r.replace(NBSP_RE, ' ').replace(/\s+$/, ''));
  let bottom = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (RULE_RE.test(rows[i])) {
      bottom = i;
      break;
    }
  }
  if (bottom < 2) return null;
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) {
    if (RULE_RE.test(rows[i])) {
      top = i;
      break;
    }
  }
  if (top < 0 || bottom - top < 2) return null;
  const scrolled = MORE_RE.test(rows[top]) || MORE_RE.test(rows[bottom]);
  if (!scrolled && !PROMPT_ROW_RE.test(rows[top + 1])) return null;
  const held = rows.slice(top + 1, bottom).map((r, i) => (i === 0 ? r.replace(/^\u276f ?/, '') : r).replace(/^ {1,2}/, ''));
  return { text: held.join('\n').trim(), top, bottom, rows, scrolled };
}

/**
 * Whether everything in the input box of a STYLED screen (`capture-pane -e`)
 * is a hint the CLI drew there itself rather than words somebody typed.
 *
 * Claude Code draws what a person types in the terminal's default colour,
 * and what it suggests (a placeholder, a predicted next prompt) dimmed or in
 * grey. The plain text of a pane cannot tell the two apart, and read as
 * typing, a hint would hold every message behind words nobody wrote. So a
 * box counts as holding only a hint when every character in it that is not
 * a space is drawn dim (SGR 2) or in a colour that is not the default.
 *
 * ONE DIRECTION OF THIS IS MEASURED AND THE OTHER IS NOT, and the difference
 * is said rather than hidden. Typed words in the default colour: measured,
 * on the release this was written against and held on the pinned one
 * (scripts/claude-send-check.mjs). A hint in the box: the check's model is a
 * stub and its sessions were never offered one, so this is written from how
 * the CLI draws its other dim text. Wrong the safe way round (a hint in a
 * colour this does not expect), a message waits and says somebody is
 * typing; it is never typed over a person's own words, because those are in
 * the default colour.
 *
 * @param {string} styled  the screen with escape sequences kept
 */
export function inputIsHint(styled) {
  const lines = String(styled ?? '').replace(/\s+$/, '').split('\n');
  // The same two rules, found with the styling taken off each row.
  const strip = (/** @type {string} */ l) => l.replace(/\u001b\[[0-9;]*m/g, '').replace(/\s+$/, '');
  const plain = lines.map(strip);
  const box = inputBox(plain.join('\n'));
  // A box with rows out of sight is a long message, never a hint.
  if (!box || box.text === '' || box.scrolled) return false;
  // The styling carries from row to row, so it is walked from the top.
  let dim = false;
  let coloured = false;
  let typed = false;
  for (let row = 0; row < box.bottom; row++) {
    const inside = row > box.top;
    let seenPrompt = !inside || row > box.top + 1;
    for (const part of lines[row].split(/(\u001b\[[0-9;]*m)/)) {
      const sgr = /^\u001b\[([0-9;]*)m$/.exec(part);
      if (sgr) {
        const codes = sgr[1] === '' ? [0] : sgr[1].split(';').map(Number);
        for (let i = 0; i < codes.length; i++) {
          const c = codes[i];
          if (c === 0) [dim, coloured] = [false, false];
          else if (c === 2) dim = true;
          else if (c === 22) dim = false;
          else if (c === 39) coloured = false;
          else if (c === 38) {
            coloured = true;
            // Skip the colour's own numbers: 38;5;n or 38;2;r;g;b.
            i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
          } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) coloured = true;
        }
        continue;
      }
      if (!inside) continue;
      for (const ch of part) {
        if (!seenPrompt) {
          if (ch === '\u276f') seenPrompt = true;
          continue;
        }
        if (/\s/.test(ch) || ch === '\u00a0') continue;
        if (!dim && !coloured) typed = true;
      }
    }
  }
  return !typed;
}

/**
 * Where the prompt stands on this screen.
 *
 * A dialog first: a session mid-turn that stops to ask keeps its working
 * footer, and what a person needs to know is that it is asking. Then
 * working, read from the footer under the box where there is a box, so the
 * words "esc to interrupt" in something the session printed are not the
 * CLI's own. Then the box.
 *
 * @param {string} screen  the pane's visible text, plain (tmux.js captureScreen)
 * @param {string|null} [styled]  the same screen with styling kept, to tell a
 *   hint from typing; without it a box that holds anything is `typing`
 * @returns {PromptState}
 */
export function promptState(screen, styled = null) {
  const text = String(screen ?? '');
  if (!text.trim()) return 'unknown';
  if (readPrompt(text) !== null || AWAITING_RE.test(text)) return 'asking';
  const box = inputBox(text);
  if (!box) return WORKING_RE.test(text) ? 'working' : 'unknown';
  if (WORKING_RE.test(box.rows.slice(box.bottom + 1).join('\n'))) return 'working';
  if (box.text === '') return 'resting';
  return styled !== null && inputIsHint(styled) ? 'resting' : 'typing';
}
