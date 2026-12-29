// The dialogs a Claude Code release draws, as a terminal shows them, held
// against the matchers that are supposed to notice them.
//
// THE CAPTURES IN test/fixtures ARE A CLI THAT HAS ALREADY MOVED ON. The trust
// dialog was reworded once and nothing here noticed until a session sat on it
// (prompt.js says what that cost). scripts/claude-dialog-check.mjs runs the
// release this repository pins in a terminal, gets it to draw each dialog
// below, and hands the screen to this file, which says whether the fleet would
// miss it, misread it, or claim to answer it when it cannot.
//
// THE SCREEN, AND NOT THE SOURCE. This used to read the dialogs out of the
// binary, where the JavaScript was plain text: find a component by its title,
// collect every string it could say, and test those. From 2.1.339 the binary
// carries bytecode and no source, so there is no component to find, and every
// bump failed with "the binary says it is an unknown version" (#2046). A
// screen is also the better evidence. It is what the watcher reads
// (src/core/tmux.js capturePane, through the hub's peek), wrapped at the width
// a session's pane has, with the numbers drawn or not, which is what a phone
// can answer with. A component's strings said what it COULD draw; a screen
// says what it did.
//
// IT FAILS CLOSED. A dialog this list names and the screen does not show is a
// failure, not a skip: either Claude Code removed or retitled it, and the entry
// changes, or the check never reached it, and a check that saw nothing has not
// passed. The same for a trust question in the binary that no screen and no
// entry accounts for.

import { answerActions, readPrompt } from './prompt.js';
import { AWAITING_RE } from './watcher.js';

/**
 * The dialogs the fleet has an opinion about, by the title each one draws.
 *
 * `anchor` is the line that says which dialog is on the screen. `exact` makes
 *   it the whole line, for a title as short as "Bash command", which other
 *   text could begin with.
 * `kind` is what readPrompt must make of it. null is "noticed, not described":
 *   AWAITING_RE still has to see it, and readPrompt must NOT read it as one of
 *   its questions, because then the phone is asked something else.
 * `answered` says whether the fleet claims to answer it from a notification.
 *   true and the screen offers no numbered choice for each of the fleet's
 *   buttons is a failure: every answer is a digit, and an option without one
 *   cannot be named.
 * `unanswered` is the honest sentence for the rest, printed by the check and
 *   repeated in docs/ci.md.
 * `since` is the first release that has it, for a dialog newer than a release
 *   the check may still be pinned to. On an older one it is not drawn and the
 *   check says so; from `since` on, a screen without it fails like any other.
 *
 * @typedef {{ name: string, anchor: string, exact?: boolean, kind: string|null, answered: boolean, unanswered?: string, since?: string }} Dialog
 * @type {Dialog[]}
 */
export const DIALOGS = [
  {
    name: 'the workspace trust dialog',
    // Its title until some release after 2.1.352 was "Accessing workspace:",
    // over "Quick safety check: Is this a project you created or one you
    // trust?". 2.1.358 asks in the title and drops that sentence.
    anchor: 'Trust this folder?',
    exact: true,
    kind: 'trust',
    // Answerable on 2.1.234, which numbered "1. Yes, I trust this folder".
    // Since then it draws "No, exit" first, with no numbers.
    answered: false,
    unanswered: 'its options are drawn without numbers, so the phone is told and has nothing to tap',
  },
  {
    name: 'the Remote Control trust question',
    anchor: 'Error: Workspace not trusted. Please run',
    kind: 'trust',
    answered: false,
    unanswered: 'it is a line that takes y or n, not a numbered choice',
  },
  {
    // /cd. The same question as the trust dialog in different words, about a
    // different thing: moving the session, not opening it. Read as trust, the
    // phone asked "Do you trust the files in this folder?" — which is why it
    // is noticed and not described (prompt.js, watcher.js).
    name: "/cd's move-directory dialog",
    anchor: 'Moving to a new directory:',
    kind: null,
    answered: false,
    unanswered: 'its options are drawn without numbers, and the fleet has no question of its own for it',
  },
  {
    // /cd's second form: already moved, through a parent that was trusted,
    // and asking whether this directory's own settings may apply.
    name: "/cd's project-settings dialog",
    anchor: 'Now in a new directory:',
    kind: null,
    answered: false,
    unanswered: 'its options are drawn without numbers, and the fleet has no question of its own for it',
  },
  {
    // /cd's sibling. Its title sits beside /cd's two in the binary, but the
    // model's EnterWorktree draws it, not /cd: a worktree of a repository
    // nested in the session's folder, which nobody trusted. (/cd into such a
    // worktree draws "Moving to a new directory:" with a line about the
    // repository.) It asks /cd's question, "Is this a directory you created
    // or one you trust?", which the watcher does not key on, so before its
    // title was in AWAITING_RE only the model reader, on a box that has one,
    // could notice a session held here. Its hook last said working, when the
    // tool call began.
    //
    // NOT ANSWERED, and not only for want of numbers. Yes trusts the whole
    // repository and is saved for later sessions, which is not a choice for
    // a lock screen even where it could be made from one.
    name: 'the worktree dialog',
    anchor: 'Claude Code wants to use a worktree of:',
    kind: null,
    answered: false,
    unanswered: 'its options are drawn without numbers, and the fleet has no question of its own for it',
    // Its strings are not in 2.1.340 and are in 2.1.341.
    since: '2.1.341',
  },
  {
    name: 'the Bash permission dialog',
    anchor: 'Bash command',
    exact: true,
    kind: 'permission',
    answered: true,
  },
  {
    // THE BEGINNING OF ITS SENTENCE, AND NO MORE OF IT. Up to 2.1.325 it read
    // "Resuming the full session will consume a substantial portion of your
    // usage limits. We recommend resuming from a summary."; 2.1.330 says
    // "Resuming the full session uses a lot of your usage limits. Resuming
    // from a summary uses less.", and dropped "Don't ask me again" from its
    // options. What a session answers by (the two options, which prompt.js and
    // core/claude.js match on) did not change, and what the two wordings share
    // is enough to name the dialog on either release.
    name: 'the resume dialog',
    anchor: 'Resuming the full session ',
    kind: 'resume',
    answered: true,
  },
];

/**
 * Whether release `version` has `dialog`: always, for one with no `since`.
 *
 * @param {Dialog} dialog
 * @param {string} version  as "2.1.346"
 */
export function hasDialog(dialog, version) {
  if (!dialog.since) return true;
  const [a, b] = [version, dialog.since].map((v) => v.split('.').map(Number));
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) >= 0;
}

/** What every trust question this CLI has asked ends with. */
const TRUST_QUESTION = 'or one you trust?';

/**
 * Whether one row of a screen is `dialog`'s title.
 *
 * @param {Dialog} dialog
 * @param {string} row
 */
export function isTitle(dialog, row) {
  return dialog.exact ? row.trim() === dialog.anchor : row.includes(dialog.anchor);
}

/**
 * What the fleet would get wrong about `dialog`, drawn as `screen`, and what
 * it cannot answer from a phone.
 *
 * @param {Dialog} dialog
 * @param {string} screen  the pane as capture-pane returns it
 * @returns {{ problems: string[], notes: string[] }}
 */
export function screenProblems(dialog, screen) {
  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const notes = [];
  if (!screen.split('\n').some((row) => isTitle(dialog, row))) {
    problems.push(
      `${cap(dialog.name)} (“${dialog.anchor}”) is not on the screen. If Claude Code removed or retitled it, change DIALOGS in src/fleet/host/claude-dialogs.js; if not, the check did not get it drawn. The screen: ${quoted(screen)}`,
    );
    return { problems, notes };
  }
  const read = readPrompt(screen);
  const kind = read?.kind ?? null;
  if (kind !== dialog.kind) {
    problems.push(
      dialog.kind === null
        ? `${cap(dialog.name)} is read as a ${kind} question (“${read?.question}”), and it is not one.`
        : `${cap(dialog.name)} is not read as a ${dialog.kind} question${kind ? ` (it reads as ${kind})` : ''}. What it asks: ${questionsIn(screen)}`,
    );
  }
  if (!AWAITING_RE.test(screen)) {
    problems.push(`A session waiting on ${dialog.name} would not be noticed. What it asks: ${questionsIn(screen)}`);
  }
  const answers = read && kind === dialog.kind ? answerActions(read) : [];
  if (dialog.answered && !answers.length) {
    problems.push(`${cap(dialog.name)} offers no numbered choice for each of the fleet's answers, and prompt.js claims to answer it with one. The screen: ${quoted(screen)}`);
  }
  if (!dialog.answered) {
    notes.push(
      answers.length
        ? `${cap(dialog.name)} now draws a numbered choice for each of the fleet's answers, so the app offers to answer it; DIALOGS still says it cannot.`
        : `${cap(dialog.name)} is noticed${read ? ` and asked as “${read.question}”` : ''}, and cannot be answered from the app: ${dialog.unanswered}.`,
    );
  }
  return { problems, notes };
}

/**
 * The trust questions a binary carries that none of `accounted` says, so a
 * dialog asking for trust that nobody listed fails rather than passing unseen.
 * The family that already drifted once.
 *
 * Read from the strings the binary holds, which bytecode keeps: the question
 * is cut back from "or one you trust?" to the "Is this" that starts it. A
 * question cut wrong is unaccounted, and fails, which is the safe way to be
 * wrong.
 *
 * @param {Buffer} binary
 * @param {string[]} accounted  screens drawn, and the words of dialogs not drawn
 * @returns {string[]}
 */
export function unlistedTrustQuestions(binary, accounted) {
  const said = accounted.map(flat);
  /** @type {Set<string>} */
  const out = new Set();
  for (let at = binary.indexOf(TRUST_QUESTION); at >= 0; at = binary.indexOf(TRUST_QUESTION, at + 1)) {
    const end = at + TRUST_QUESTION.length;
    const before = binary.toString('latin1', Math.max(0, at - 120), end);
    const question = /^.*([Ii]s this [ -~]*)$/s.exec(before)?.[1] ?? /[ -~]{0,60}$/.exec(before)?.[0] ?? TRUST_QUESTION;
    if (!said.some((s) => s.includes(question))) out.add(question);
  }
  return [...out];
}

/** Lines joined, runs of space collapsed: a sentence as a narrow pane wraps it, made whole. @param {string} s */
const flat = (s) => s.replace(/\s+/g, ' ');

/** @param {string} s */
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** The screen, trimmed of the rows nothing was drawn on, for a message a person reads. @param {string} screen */
function quoted(screen) {
  const rows = screen.split('\n').map((r) => r.trimEnd()).filter(Boolean);
  return rows.length ? `\n    ${rows.join('\n    ')}` : '(nothing drawn)';
}

/**
 * The sentences ending in a question mark, so a failure shows what the dialog
 * asks now and the fix starts from its words.
 *
 * @param {string} text
 */
function questionsIn(text) {
  const asked = flat(text).match(/[^.?!:]*\?/g)?.slice(0, 3) ?? [];
  return asked.length ? asked.map((q) => `“${q.trim()}”`).join(' ') : `(no question found) ${quoted(text)}`;
}
