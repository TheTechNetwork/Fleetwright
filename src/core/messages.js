// Messages typed into running sessions (`send`, protocol 34).
//
// The owner asked for it in these words: "Today there's no way to give a
// running session new instructions. … Add a fleet_send verb … that types a
// text message into a running session's prompt, as if a person typed it. …
// If the session is mid-turn, queue the message and deliver it when it next
// returns to its prompt. Don't interrupt a running tool call. Add an optional
// interrupt: true that sends Esc first. Return whether it was delivered
// immediately or queued, plus queue position."
//
// THIS FILE IS THE ONLY THING ON A BOX THAT TYPES WORDS INTO A SESSION. The
// hub owns it because the hub is the process that hears a session's hooks
// the moment they fire and the one that owns tmux; the sidecar's watcher
// looks every twenty seconds and would be a second process holding the
// words.
//
// THE RULES IT KEEPS, each of which a test holds (test/send-queue.test.js,
// test/send-pane.test.js) and a check runs against the Claude Code this
// repository pins (scripts/claude-send-check.mjs):
//
//  1. TYPED ONLY AT A RESTING PROMPT. Never into a question or a permission
//     dialog, where a digit is an answer; never while the session works,
//     where Claude Code's own queue would take the words and a dialog can
//     come up under them; never over words somebody is typing. Where the
//     session reports hooks, its own word that it is at its prompt and the
//     screen agreeing; where it does not, or the hook still says working
//     (an interrupted turn fires no Stop), the screen on two reads two
//     seconds apart.
//  2. THREE ANSWERS, NOT TWO. `delivered`: typed, and the session's own
//     UserPromptSubmit or its screen says it took it. `typed`: the keys went
//     in at a resting prompt, Enter was pressed, and nothing confirmed it in
//     ten seconds; said as that, and never retried. `queued`, with a place
//     in line. A screen may not report a state it does not know (C-5). And
//     a message not sent is said as that: keys that went in and never
//     showed are taken back out of the prompt first, and where that cannot
//     be seen to work, the answer says they may still be there (#takeBack).
//  3. ONE MESSAGE EACH TIME THE SESSION COMES BACK TO ITS PROMPT, first in
//     first typed, eight waiting at most. A ninth is refused, not swapped in.
//  4. AN INTERRUPT IS ESC ONLY WHILE WORKING. At rest Esc opens Claude
//     Code's rewind; at a dialog it answers the question no. After Esc the
//     CLI may put the interrupted message back in the input: the new one
//     goes under it, so the session is not left with the correction and none
//     of the task.
//  5. THE WORDS ARE KEPT IN MEMORY AND NOWHERE ELSE. Not on the session's
//     record, not in a journal, not in an event. A message typed and then a
//     crash before it was marked would be a message typed twice; so a hub
//     that restarts has forgotten what waited, and the record's metadata
//     (who, how many bytes, when: never what) is how it says so instead of
//     saying nothing. Dropped, and reported as dropped; never typed late.
//  6. EVERY SEND IS IN THE SESSION'S EVENTS WITH WHO SENT IT: queued,
//     delivered or dropped, numbered here and carried to the fleet by the
//     sidecar's watcher, which writes the sentence itself from these fields.
//
// What a message may be is two rules from two places. The characters that
// are keys in any pane are the protocol's (core/text.js messageProblem).
// What a first character means to ONE engine is here (notAMessage), because
// `/` and `!` mean something to Claude Code and nothing to Codex.
//
// SO THE ENGINE'S RULES ARE ASKED AGAIN AS A WAITING MESSAGE IS TYPED, of
// the engine its pane is on THEN. A session handed to its member's next
// engine keeps what waits (sessions.js, newPane), and a `!` sent while Codex
// worked, words to Codex, would otherwise be typed into Claude Code, whose
// shell runs it with nobody asked; lines sent while Claude Code worked would
// be cut by a runner that reads one. One that the new engine would not read
// as the words sent is dropped, and said to be (`handed-on`), and not typed.

import { messageProblem, MESSAGE_MAX } from './text.js';
import { DEFAULT_ENGINE, ENGINES } from '../fleet/protocol/engines.js';
import { promptState, inputBox } from './prompt-state.js';
import { WORKING_RE } from '../fleet/host/watcher.js';

/** How many messages may wait for one session. */
export const QUEUE_MAX = 8;
/** How long one waits before it is dropped: a session parked at a dialog for a week is not typed to the moment somebody answers it. */
export const MESSAGE_EXPIRES_MS = 24 * 3_600_000;
/** How long after Enter the session has to say, or show, that it took the message. */
export const CONFIRM_MS = 10_000;
/** How long after Esc the prompt has to come back. */
export const INTERRUPT_MS = 10_000;
/** How far apart the two reads of a screen are, where no hook says the session is at rest. */
export const SECOND_READ_MS = 2_000;
/** How often a waiting queue is looked at again where no hook will say when. */
export const DRAIN_EVERY_MS = 2_000;
/**
 * What an engine runner from before messages takes through its pane: one
 * line. Its prompt is a line reader on a terminal in cooked mode, which was
 * measured to cut a line at 4,095 bytes without an error and to read a line
 * break as the end of one message and the start of the next.
 */
export const ONE_LINE_MAX = 4_000;
/** How many events are kept for the watcher to read. */
const EVENTS_KEPT = 200;
/** How many answers are remembered by id, so a retried send is answered and not typed again. */
const ANSWERS_KEPT = 128;

/** @typedef {'working'|'asking'|'typing'|'starting'|'unseen'} WaitsFor */

/**
 * @typedef {object} Waiting
 * @property {string} id      the send's own id: the intent's, or one made here
 * @property {string} by      who sent it, as the hub was told (`fleet:<address>`)
 * @property {string} text    the words. In memory only
 * @property {number} bytes
 * @property {number} at      when it was sent
 * @property {boolean} interrupt  Esc is still owed for it
 * @property {boolean} [asked]   an interrupt was asked for with it, whatever came of that
 */

/**
 * @typedef {object} SendResult
 * @property {boolean} ok
 * @property {string} message
 * @property {string} [code]  on a refusal
 * @property {'delivered'|'typed'|'queued'} [sent]
 * @property {number} [position]  0 typed now; 1 is next
 * @property {number} [queuedMessages]  how many wait once this was answered
 * @property {boolean} [interrupted]  Esc was pressed, when an interrupt was asked
 * @property {WaitsFor} [why]  what a queued message waits for
 * @property {string} [messageId]  which message this is (protocol 36): its id
 *   here, the one its events carry, so a reply can be matched to what later
 *   became of it. Opaque, and never its words
 */

/**
 * What the queue needs to know about a session, asked each time it is
 * needed and never kept.
 *
 * @typedef {object} Seen
 * @property {boolean} running
 * @property {string} engine         which engine its pane is on now
 * @property {string|null} phase     its last hook's phase, or null when it reports none
 * @property {number|null} submitAt  when its last UserPromptSubmit arrived, or null
 * @property {boolean} starting      being launched, or handed to its next engine
 * @property {boolean} choosing      parked at the resume choice
 */

/**
 * @typedef {object} Pane  the four things done to a pane, so a test can stand in for tmux
 * @property {(name: string) => string} screen   its visible text
 * @property {(name: string) => string} styled   the same with styling kept
 * @property {(name: string, text: string) => Promise<boolean>} type  exact, paced; false when tmux refused
 * @property {(name: string, key: 'Enter'|'Escape'|'C-u'|'BSpace') => void} key
 *   `C-u` and `BSpace` only to take back words that were never sent (#takeBack)
 */

/**
 * How typing a message ended: taken (`hook`, `screen`), Enter pressed and
 * not confirmed (`none`), or not sent. Not sent three ways: a question came
 * up or tmux refused the keys (`not-sent`); the words never showed in the
 * prompt and were taken back out (`not-shown`); they never showed and taking
 * them back could not be confirmed (`not-cleared`), so they may still be
 * where Enter would send them.
 *
 * @typedef {'hook'|'screen'|'none'|'not-sent'|'not-shown'|'not-cleared'} Typed
 */

const bytesOf = (/** @type {string} */ text) => new TextEncoder().encode(text).length;

/** The engine a session's pane is on, Claude Code for one this file does not know. @param {Seen} seen */
const engineOf = (seen) => (Object.hasOwn(ENGINES, seen.engine) ? seen.engine : DEFAULT_ENGINE);

/** "next in line", "number 3 in line". @param {number} position */
const place = (position) => (position === 1 ? 'next in line' : `number ${position} in line`);

/**
 * Why these words would not reach this engine as a message, or null. The
 * hub's half of what a message may be: what its FIRST and LAST characters
 * mean to the program that will read them.
 *
 * Claude Code, measured on a real pane: a message starting with `/` runs
 * one of the CLI's own commands (and `/status` leaves a full-screen page up
 * that nothing here can read or dismiss), a leading space does not prevent
 * it, and one starting with `!` is run by its shell AT ONCE, with no
 * permission prompt and no model, even in a session started safe. One
 * ending in a backslash is not submitted at all: the backslash becomes a
 * line break and the text sits in the prompt. No allowed list of commands
 * this round: every one is refused, in words that say why.
 *
 * The engines behind the runner read a message as words whatever it starts
 * with.
 *
 * @param {string} engine @param {string} text @param {string} name
 * @returns {string|null}
 */
export function notAMessage(engine, text, name) {
  if (engine !== DEFAULT_ENGINE) return null;
  const first = text.trimStart()[0];
  if (first === '/' || first === '!') {
    return `A message that starts with / is read by Claude Code as one of its own commands, and one that starts with ! is run by its shell with nobody asked. Neither would reach "${name}" as words. Start it with a word. Nothing was sent.`;
  }
  if (text.endsWith('\\')) {
    return 'A message that ends with a backslash is read by Claude Code as more to come, so it would sit in the prompt unsent. Nothing was sent.';
  }
  return null;
}

/**
 * Where an engine runner's own prompt stands, read off its pane: it draws
 * nothing but `> ` on a line of its own when it is waiting for one.
 *
 * @param {string} screen
 * @returns {'resting'|'unknown'}
 */
export function linePromptState(screen) {
  const rows = String(screen ?? '').replace(/\s+$/, '').split('\n');
  return (rows.at(-1) ?? '').trim() === '>' ? 'resting' : 'unknown';
}

export class Messages {
  /**
   * @param {{
   *   pane: Pane,
   *   look: (name: string) => Seen|null,
   *   keep?: (name: string, waiting: Array<{ id: string, by: string, bytes: number, at: number }>) => void,
   *   now?: () => number,
   *   sleep?: (ms: number) => Promise<void>,
   *   timers?: boolean,
   *   log?: { info: (...a: any[]) => void, warn: (...a: any[]) => void },
   * }} deps
   *   `look`, what the session manager knows of a session right now, or null
   *   for a name it has no record of; `keep`, where the metadata of what
   *   waits is written (the session's record); `timers` false for a test
   *   that calls `tick` itself.
   */
  constructor({ pane, look, keep = () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timers = true, log = { info() {}, warn() {} } }) {
    this.pane = pane;
    this.look = look;
    this.keep = keep;
    this.now = now;
    this.sleep = sleep;
    this.timers = timers;
    this.log = log;
    /** What waits, by session. @type {Map<string, Waiting[]>} */
    this.queues = new Map();
    /** Sessions a message is being typed into right now. @type {Set<string>} */
    this.delivering = new Set();
    /** What happened to each message, oldest first, for the watcher. @type {Array<Record<string, any>>} */
    this.log_ = [];
    /** Answers by id. @type {Map<string, SendResult>} */
    this.answers = new Map();
    /** Sessions whose engine runner collects its messages over its socket (D11). @type {Set<string>} */
    this.collects = new Set();
    /** A runner waiting at its prompt for its next message. @type {Map<string, (m: Waiting|null) => void>} */
    this.collectors = new Map();
    /** A runner mid-turn, waiting to be told to stop. @type {Map<string, (yes: boolean) => void>} */
    this.interruptible = new Map();
    /** Messages a runner was told to stop for, until it collects them. @type {Set<string>} */
    this.interrupted = new Set();
    /** @type {ReturnType<typeof setInterval>|null} */
    this.timer = null;
    // How long a typed message has to be confirmed, and an interrupted
    // session to come back: fields, so a test of what happens when neither
    // comes does not have to sit through ten seconds of each.
    this.confirmMs = CONFIRM_MS;
    this.interruptMs = INTERRUPT_MS;
    this.settleMs = SECOND_READ_MS;
    this.drainMs = DRAIN_EVERY_MS;
  }

  // --- what others read ---------------------------------------------------

  /** How many messages wait for this session. @param {string} name */
  waiting(name) {
    return this.queues.get(name)?.length ?? 0;
  }

  /**
   * Whether an interrupt sent with a message can stop what this session is
   * doing: always for Claude Code, whose own Esc does it, and for another
   * engine only once its runner has said it takes its messages over its
   * socket (`hello`), because that is also where it is told to stop. One
   * from an older image is a line reader that Esc means nothing to.
   *
   * @param {string} name @param {string} engine  the engine its pane is on now
   */
  canInterrupt(name, engine) {
    return engine === DEFAULT_ENGINE || this.collects.has(name);
  }

  /**
   * Whether this session may take its messages over its socket (hello,
   * collect, interruptAsked): only while its pane runs an engine runner,
   * which is the only thing that does. A Claude Code session is typed to
   * through its pane, always, and anything inside its sandbox that asked
   * its socket for the next message would take the person's words off the
   * line untyped and have them counted as delivered, confirmed. Nor for a
   * name with no record.
   *
   * @param {string} name
   */
  takesOverSocket(name) {
    const seen = this.look(name);
    return seen !== null && engineOf(seen) !== DEFAULT_ENGINE;
  }

  /** Every event still kept, oldest first: what the watcher reads off /api/state. */
  events() {
    return this.log_.map((e) => ({ ...e }));
  }

  // --- sending ------------------------------------------------------------

  /**
   * Send one message. Resolves when it has been typed and confirmed, typed
   * and not confirmed, queued, or refused; never rejects.
   *
   * @param {{ name: string, text: string, by?: string|null, id?: string|null, interrupt?: boolean }} m
   * @returns {Promise<SendResult>}
   */
  async send({ name, text, by = null, id = null, interrupt = false }) {
    // The hub's own door, for anything holding its token: the same check
    // the protocol ran, and the same bound.
    const problem = messageProblem(text);
    if (problem) return { ok: false, code: 'bad_params', message: problem };
    const bytes = bytesOf(text);
    if (bytes > MESSAGE_MAX) return { ok: false, code: 'bad_params', message: `message is longer than ${MESSAGE_MAX} bytes` };
    const seen = this.look(name);
    if (!seen) return { ok: false, code: 'not_running', message: `No session called "${name}".` };
    if (!seen.running) return { ok: false, code: 'not_running', message: `"${name}" is not running, so there is no prompt to type into. Resume it, then send.` };

    // A RETRY IS ANSWERED, NOT TYPED AGAIN: by the answer it was given, or by
    // where it stands if it still waits.
    if (id) {
      const before = this.answers.get(id);
      if (before) return before;
      const at = (this.queues.get(name) ?? []).findIndex((w) => w.id === id);
      if (at >= 0) return { ...this.#queued(name, at + 1, 'working', false), messageId: id };
    }

    const engine = engineOf(seen);
    const refused = this.#refusal(name, engine, text, bytes);
    if (refused) return { ok: false, ...refused };
    const lines = engine !== DEFAULT_ENGINE;
    const queue = this.queues.get(name) ?? [];
    if (queue.length >= QUEUE_MAX) {
      return {
        ok: false,
        code: 'queue_full',
        message: `"${name}" already has ${QUEUE_MAX} messages waiting to be typed, and holds no more than that. Nothing was added: it takes them one at a time, each time it comes back to its prompt.`,
      };
    }
    /** @type {Waiting} */
    const msg = { id: id || `local-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, by: by || 'unknown', text, bytes, at: this.now(), interrupt, asked: interrupt };

    /** @type {SendResult} */
    let result;
    if (lines && this.collects.has(name)) result = await this.#sendToRunner(name, msg);
    else if (this.delivering.has(name) || (queue.length && !interrupt)) {
      // BEHIND WHAT IS ALREADY GOING IN, OR ALREADY WAITING: in order. An
      // interrupt that arrives while another message is being typed waits
      // its turn at the front, and no second Esc is sent under the first.
      result = this.#enqueue(name, msg, interrupt, 'working', interrupt ? { interrupted: false } : {});
    } else {
      this.delivering.add(name);
      try {
        result = lines ? await this.#sendToLinePane(name, msg) : await this.#sendToClaude(name, msg);
      } finally {
        this.delivering.delete(name);
      }
    }
    // WHICH MESSAGE IT WAS (protocol 36), on every answer that is about one:
    // the same id its queued, delivered and dropped events carry, so whoever
    // sent it can tell which of them is this one. A refusal is about no
    // message, and says none.
    if (result.ok && result.sent) result = { ...result, messageId: msg.id };
    if (id) this.#remember(id, result);
    return result;
  }

  /** @param {string} id @param {SendResult} result */
  #remember(id, result) {
    // What is still waiting is answered from the queue, where its place is
    // true now; only an ending is worth remembering.
    if (result.sent === 'queued') return;
    this.answers.set(id, result);
    while (this.answers.size > ANSWERS_KEPT) this.answers.delete(/** @type {string} */ (this.answers.keys().next().value));
  }

  /**
   * Why the pane this session is on now would not take these words as the
   * message that was sent, or null: what their first and last characters
   * mean to its engine (notAMessage), and, for a runner that reads its
   * prompt a line at a time, a line break or more than one line's bytes.
   * Asked as a message is sent, and again as a waiting one is typed (drain).
   *
   * @param {string} name @param {string} engine @param {string} text @param {number} bytes
   * @returns {{ code: 'not_a_message'|'one_line', message: string }|null}
   */
  #refusal(name, engine, text, bytes) {
    const not = notAMessage(engine, text, name);
    if (not) return { code: 'not_a_message', message: not };
    if (engine !== DEFAULT_ENGINE && !this.collects.has(name) && (text.includes('\n') || bytes > ONE_LINE_MAX)) {
      return {
        code: 'one_line',
        message: `"${name}" runs on ${ENGINES[/** @type {keyof typeof ENGINES} */ (engine)].says} in an image from before it could be sent more than one line: its prompt takes one line of at most 4,000 bytes. Update this machine’s session image, or send one line. Nothing was sent.`,
      };
    }
    return null;
  }

  /**
   * Put a message in line and say where. In front for an interrupt, with
   * what already waited keeping its order behind it.
   *
   * @param {string} name @param {Waiting} msg @param {boolean} front @param {WaitsFor} why
   * @param {{ interrupted?: boolean, note?: string }} [said]
   */
  #enqueue(name, msg, front, why, said = {}) {
    const queue = this.queues.get(name) ?? [];
    if (front) queue.unshift(msg);
    else queue.push(msg);
    this.queues.set(name, queue);
    this.#kept(name);
    const position = queue.indexOf(msg) + 1;
    this.#event('queued', name, msg, { position });
    this.#watch();
    return this.#queued(name, position, why, said.interrupted, said.note);
  }

  /** @param {string} name @param {number} position @param {WaitsFor} why @param {boolean} [interrupted] @param {string} [note] @returns {SendResult} */
  #queued(name, position, why, interrupted, note) {
    const ahead = position - 1;
    const where = `Your message is ${place(position)}`;
    const said = note ?? (ahead > 0
      ? `"${name}" has ${ahead === 1 ? '1 message' : `${ahead} messages`} waiting already. ${where}: they are typed one at a time, each time it comes back to its prompt.`
      : {
          working: `"${name}" is working, so nothing was typed. ${where} and is typed when it is back at its prompt.`,
          asking: `"${name}" is asking a question, so nothing was typed: a message is never typed into a question. ${where} and is typed once it is answered and back at its prompt.`,
          typing: `Somebody is typing at "${name}"’s prompt, so nothing was typed over them. ${where} and is typed when its prompt is empty.`,
          starting: `"${name}" is still starting, so nothing was typed. ${where} and is typed when it reaches its prompt.`,
          unseen: `"${name}"’s screen does not show a prompt this machine can read, so nothing was typed. ${where} and is typed when it shows one.`,
        }[why]);
    return { ok: true, sent: 'queued', position, queuedMessages: this.waiting(name), why, ...(interrupted === undefined ? {} : { interrupted }), message: said };
  }

  // --- Claude Code's own pane ---------------------------------------------

  /**
   * Where a Claude Code session stands for a message, or `gone`. With
   * `settle`, a screen at rest that no hook vouches for is read again two
   * seconds later before it is believed.
   *
   * @param {string} name @param {{ settle?: boolean }} [how]
   * @returns {Promise<'resting'|'gone'|WaitsFor>}
   */
  async #claudeState(name, { settle = true } = {}) {
    for (let read = 0; ; read++) {
      const seen = this.look(name);
      if (!seen || !seen.running) return 'gone';
      if (seen.starting) return 'starting';
      if (seen.choosing || seen.phase === 'awaiting') return 'asking';
      const state = promptState(this.pane.screen(name), this.pane.styled(name));
      if (state === 'unknown') return 'unseen';
      if (state !== 'resting') return state;
      // AT REST ON THE SCREEN. Its own hook agreeing is enough; without one,
      // or with one that still says working, the screen is asked twice.
      if (seen.phase === 'ready' || !settle || read === 1) return 'resting';
      await this.sleep(this.settleMs);
    }
  }

  /** @param {string} name @param {Waiting} msg @returns {Promise<SendResult>} */
  async #sendToClaude(name, msg) {
    if (!msg.interrupt) {
      const state = await this.#claudeState(name);
      if (state === 'gone') return { ok: false, code: 'not_running', message: `"${name}" is not running, so there is no prompt to type into. Resume it, then send.` };
      if (state !== 'resting') return this.#enqueue(name, msg, false, state);
      return this.#finish(name, msg, await this.#type(name, msg, false), false);
    }
    // AN INTERRUPT. What Esc does depends entirely on where the session is,
    // so that is read first, once, with no waiting: the point is now.
    const state = await this.#claudeState(name, { settle: false });
    if (state === 'gone') return { ok: false, code: 'not_running', message: `"${name}" is not running, so there is no prompt to type into. Resume it, then send.` };
    if (state === 'resting') {
      // Nothing to interrupt, and Esc at a resting prompt opens the CLI's
      // rewind. Typed as any message is, after the same second look.
      msg.interrupt = false;
      const settled = await this.#claudeState(name);
      if (settled !== 'resting') return this.#enqueue(name, msg, true, settled === 'gone' ? 'unseen' : settled, { interrupted: false });
      return this.#finish(name, msg, await this.#type(name, msg, false), false, `"${name}" was at its prompt, so there was nothing to interrupt.`);
    }
    if (state !== 'working') {
      msg.interrupt = false;
      const note = state === 'asking'
        ? `"${name}" is asking a question, and Esc there would answer it for you, so nothing was interrupted. The message waits behind the answer, first in line.`
        : undefined;
      return this.#enqueue(name, msg, true, state, { interrupted: false, note });
    }
    // WORKING: Esc, once.
    msg.interrupt = false;
    this.pane.key(name, 'Escape');
    this.log.info(`send: ${name} was sent Esc for a message from ${msg.by}`);
    /** @type {'resting'|'typing'|null} */
    let back = null;
    for (let waited = 0; waited < this.interruptMs; waited += 250) {
      await this.sleep(250);
      const seen = this.look(name);
      if (!seen || !seen.running) return { ok: false, code: 'not_running', message: `"${name}" ended as it was interrupted. Nothing was typed.` };
      const now = promptState(this.pane.screen(name), this.pane.styled(name));
      if (now === 'resting' || now === 'typing') {
        back = now;
        break;
      }
    }
    if (!back) {
      return this.#enqueue(name, msg, true, 'working', {
        interrupted: true,
        note: `Esc was sent, and "${name}" is not back at its prompt after ten seconds, so nothing was typed. The message is first in line and is typed when it is. Esc is not sent again.`,
      });
    }
    // THE CLI PUT THE INTERRUPTED MESSAGE BACK IN ITS INPUT (it does, when the
    // turn had run no tool yet): the new one goes under it, two lines down.
    // Cleared instead, the session would have the correction and none of
    // what it was correcting.
    return this.#finish(name, msg, await this.#type(name, msg, back === 'typing'), true);
  }

  /**
   * Type a message at a resting prompt, press Enter, and wait to be told it
   * was taken.
   *
   * @param {string} name @param {Waiting} msg @param {boolean} under  the input already holds the interrupted message
   * @returns {Promise<Typed>}
   */
  async #type(name, msg, under) {
    const t0 = this.now();
    // What stands above the box now, to know afterwards that the
    // conversation moved (below).
    const first = inputBox(this.pane.screen(name));
    const above = (/** @type {ReturnType<typeof inputBox>} */ b) => (b ? b.rows.slice(0, b.top).join('\n') : null);
    const before = above(first);
    if (!(await this.pane.type(name, under ? `\n\n${msg.text}` : msg.text))) return 'not-sent';
    // What is in the box now, once the CLI has drawn it. A dialog that came
    // up while the words went in, or a box that never showed them, and Enter
    // is not pressed.
    /** @type {ReturnType<typeof inputBox>} */
    let box = null;
    for (let waited = 0; waited <= 2_000; waited += 100) {
      await this.sleep(100);
      const screen = this.pane.screen(name);
      const state = promptState(screen);
      if (state === 'asking') return 'not-sent';
      box = inputBox(screen);
      if (box && box.text !== '') break;
    }
    // THE WORDS NEVER SHOWED, AND ENTER IS NOT PRESSED; BUT THE KEYS WENT IN.
    // Left where they are, the CLI draws them late, the prompt reads as
    // somebody typing, and every later message waits behind them until its
    // day runs out, while anybody pressing Enter there sends a message this
    // reported as not sent. So they are taken back out first, and the answer
    // says whether that could be seen to work. Not under an interrupted
    // message the CLI put back: clearing would take that too.
    if (!box || box.text === '') return !under && (await this.#takeBack(name, msg)) ? 'not-shown' : 'not-cleared';
    this.pane.key(name, 'Enter');
    for (let waited = 0; waited < this.confirmMs; waited += 250) {
      await this.sleep(250);
      const seen = this.look(name);
      if (!seen || !seen.running) break;
      // ITS OWN WORD. Evidence only because the keys went in at rest:
      // mid-turn the hook fires as Claude Code queues the words, long before
      // a model receives them.
      if (seen.submitAt !== null && seen.submitAt >= t0) return 'hook';
      const screen = this.pane.screen(name);
      const state = promptState(screen);
      const now = inputBox(screen);
      // ITS SCREEN: the box emptied, and either the CLI says it is working
      // or what stands above the box is no longer what stood there before
      // the words went in, which is the conversation having moved. NOT the
      // message found in the conversation: Claude Code draws what was sent
      // as Markdown and wraps it at another width, so the words on the
      // screen are not, character for character, the words that were typed
      // (measured: backticks gone, a line broken elsewhere). A dialog now
      // means a turn began and reached a question of its own.
      if (state === 'asking') return 'screen';
      if (now && now.text === '' && (WORKING_RE.test(now.rows.slice(now.bottom + 1).join('\n')) || (before !== null && above(now) !== before))) return 'screen';
    }
    return 'none';
  }

  /**
   * Take words that went in and were never sent back out of the prompt:
   * Ctrl-U a line at a time and Backspace up to the line above, which is
   * how scripts/claude-send-check.mjs empties a box on the Claude Code this
   * repository pins. True only once the box is read empty twice, `settleMs`
   * apart, because words the CLI had not drawn after two seconds may still
   * be drawn. No key goes into a question or a screen it cannot read: false,
   * and the answer says the words may still be there.
   *
   * @param {string} name @param {Waiting} msg
   * @returns {Promise<boolean>}
   */
  async #takeBack(name, msg) {
    let empty = false;
    for (let tries = msg.text.split('\n').length + 4; tries > 0; tries--) {
      const state = promptState(this.pane.screen(name), this.pane.styled(name));
      if (state === 'resting') {
        if (empty) return true;
        empty = true;
        await this.sleep(this.settleMs);
        continue;
      }
      if (state !== 'typing') return false;
      empty = false;
      this.pane.key(name, 'C-u');
      this.pane.key(name, 'BSpace');
      await this.sleep(300);
    }
    return false;
  }

  /**
   * The answer for a message that was typed, or was not.
   *
   * @param {string} name @param {Waiting} msg @param {Typed} how @param {boolean} interrupted
   * @param {string} [note]  said first, when an interrupt found nothing to interrupt
   * @returns {SendResult}
   */
  #finish(name, msg, how, interrupted, note) {
    const waitedMs = this.now() - msg.at;
    const flag = msg.asked ? { interrupted } : {};
    if (how === 'not-sent' || how === 'not-shown' || how === 'not-cleared') {
      this.#event('dropped', name, msg, { why: how === 'not-cleared' ? 'not-cleared' : 'not-sent' });
      return {
        ok: false,
        code: 'not_sent',
        ...flag,
        message: {
          'not-sent': `"${name}" left its prompt as the message was going in, so Enter was not pressed and it was not sent. Look at it before sending again.`,
          'not-shown': `"${name}" did not show the message in its prompt as it went in, so Enter was not pressed and it was not sent. What was typed was cleared from its prompt again.`,
          'not-cleared': `"${name}" did not show the message in its prompt as it went in, so Enter was not pressed and it was not sent, and what was typed could not be cleared from its prompt. It may still be there, where Enter would send it: look at "${name}" before pressing Enter there or sending again.`,
        }[how],
      };
    }
    this.#event('delivered', name, msg, { waitedMs, interrupted, confirmed: how });
    const lead = note ? `${note} ` : interrupted ? `"${name}" was interrupted. ` : '';
    if (how === 'none') {
      return {
        ok: true, sent: 'typed', position: 0, queuedMessages: this.waiting(name), ...flag,
        message: `${lead}Typed into "${name}" at its prompt and pressed Enter. Nothing has confirmed yet that it took the message; it is not typed again, so look before sending it a second time.`,
      };
    }
    return { ok: true, sent: 'delivered', position: 0, queuedMessages: this.waiting(name), ...flag, message: `${lead}Typed into "${name}" at its prompt, and it took it.` };
  }

  // --- an engine runner's pane, from before it collected its own ----------

  /** @param {string} name @param {Waiting} msg @returns {Promise<SendResult>} */
  async #sendToLinePane(name, msg) {
    const asked = msg.interrupt;
    msg.interrupt = false;
    const seen = this.look(name);
    if (!seen || !seen.running) return { ok: false, code: 'not_running', message: `"${name}" is not running, so there is no prompt to type into. Resume it, then send.` };
    /** @type {WaitsFor|null} */
    const waits = seen.starting ? 'starting' : seen.phase === 'working' ? 'working' : seen.phase === 'ready' || linePromptState(this.pane.screen(name)) === 'resting' ? null : 'unseen';
    const cannot = asked ? `"${name}" runs in an image from before its engine could be interrupted from here, so nothing was interrupted.` : undefined;
    if (waits) return this.#enqueue(name, msg, false, waits, asked ? { interrupted: false, note: `${cannot} The message waits until it is back at its prompt.` } : {});
    return this.#finish(name, msg, await this.#typeLine(name, msg), false, cannot);
  }

  /** @param {string} name @param {Waiting} msg @returns {Promise<Typed>} */
  async #typeLine(name, msg) {
    const t0 = this.now();
    if (!(await this.pane.type(name, msg.text))) return 'not-sent';
    this.pane.key(name, 'Enter');
    for (let waited = 0; waited < this.confirmMs; waited += 250) {
      await this.sleep(250);
      const seen = this.look(name);
      if (!seen || !seen.running) break;
      if (seen.submitAt !== null && seen.submitAt >= t0) return 'hook';
    }
    return 'none';
  }

  // --- an engine runner that collects its messages over its socket (D11) --

  /**
   * The runner said it takes its messages over its socket: from here this
   * session is never typed to through its pane, and takes a message whole
   * whatever its length or its lines.
   *
   * @param {string} name
   */
  hello(name) {
    this.collects.add(name);
  }

  /**
   * The runner, at its prompt, asking for its next message: the head of the
   * line now, or the next one to arrive within `waitMs`, or null.
   *
   * Handing it over IS the delivery, confirmed by the session itself: the
   * runner is the thing that reads it, and it asked.
   *
   * A RUNNER ASKING THIS IS NOT IN A TURN, so whatever was waiting to stop
   * its last one is answered no. And an ask whose asker went away (`gone`,
   * its request closed unanswered) gives up its place at once: a message
   * handed to it would be written to nobody and counted as taken.
   *
   * @param {string} name @param {number} waitMs
   * @param {(left: () => void) => void} [gone]  called with what to run if the asker goes away
   * @returns {Promise<{ id: string, text: string }|null>}
   */
  async collect(name, waitMs, gone) {
    this.collects.add(name);
    this.interruptible.get(name)?.(false);
    this.interruptible.delete(name);
    const head = this.queues.get(name)?.shift();
    if (head) return this.#handed(name, head);
    if (!(waitMs > 0)) return null;
    // One collector a session: a second ask ends the first with nothing.
    this.collectors.get(name)?.(null);
    /** @type {((m: Waiting|null) => void)|undefined} */
    let mine;
    const got = await new Promise((/** @type {(m: Waiting|null) => void} */ resolve) => {
      const timer = setTimeout(() => resolve(null), Math.min(waitMs, 60_000));
      timer.unref?.();
      mine = (m) => {
        clearTimeout(timer);
        resolve(m);
      };
      this.collectors.set(name, mine);
      gone?.(() => {
        if (this.collectors.get(name) === mine) this.collectors.delete(name);
        mine?.(null);
      });
    });
    // Its own place only: by now a later ask may be the session's collector.
    if (this.collectors.get(name) === mine) this.collectors.delete(name);
    return got ? { id: got.id, text: got.text } : null;
  }

  /** @param {string} name @param {Waiting} msg */
  #handed(name, msg) {
    this.#kept(name);
    this.#event('delivered', name, msg, { waitedMs: this.now() - msg.at, interrupted: msg.asked === true && msg.interrupt === false && this.interrupted.delete(msg.id), confirmed: 'hook' });
    return { id: msg.id, text: msg.text };
  }

  /**
   * The runner, mid-turn, asking whether to stop: true as soon as a message
   * that asked for an interrupt is first in line, false when `waitMs` passes
   * with none.
   *
   * @param {string} name @param {number} waitMs
   * @param {(left: () => void) => void} [gone]  as `collect`'s: its turn ended and it stopped asking
   * @returns {Promise<boolean>}
   */
  async interruptAsked(name, waitMs, gone) {
    this.collects.add(name);
    const head = this.queues.get(name)?.[0];
    if (head?.interrupt) {
      head.interrupt = false;
      this.interrupted.add(head.id);
      return true;
    }
    if (!(waitMs > 0)) return false;
    this.interruptible.get(name)?.(false);
    /** @type {((yes: boolean) => void)|undefined} */
    let mine;
    const yes = await new Promise((/** @type {(yes: boolean) => void} */ resolve) => {
      const timer = setTimeout(() => resolve(false), Math.min(waitMs, 60_000));
      timer.unref?.();
      mine = (y) => {
        clearTimeout(timer);
        resolve(y);
      };
      this.interruptible.set(name, mine);
      gone?.(() => {
        if (this.interruptible.get(name) === mine) this.interruptible.delete(name);
        mine?.(false);
      });
    });
    if (this.interruptible.get(name) === mine) this.interruptible.delete(name);
    return yes;
  }

  /** @param {string} name @param {Waiting} msg @returns {Promise<SendResult>} */
  async #sendToRunner(name, msg) {
    const asked = msg.interrupt;
    const queue = this.queues.get(name) ?? [];
    const collector = this.collectors.get(name);
    if (collector && !queue.length) {
      // It is at its prompt, asking: handed over now.
      this.collectors.delete(name);
      msg.interrupt = false;
      const handed = this.#handed(name, msg);
      collector(msg);
      void handed;
      return { ok: true, sent: 'delivered', position: 0, queuedMessages: 0, ...(asked ? { interrupted: false } : {}), message: `${asked ? `"${name}" was at its prompt, so there was nothing to interrupt. ` : ''}Handed to "${name}" at its prompt, and it took it.` };
    }
    const stop = asked ? this.interruptible.get(name) : undefined;
    if (stop) {
      this.interruptible.delete(name);
      msg.interrupt = false;
      this.interrupted.add(msg.id);
    }
    const queued = this.#enqueue(name, msg, asked, 'working', asked
      ? { interrupted: Boolean(stop), note: stop ? undefined : `"${name}" is not in a turn its engine can be asked to stop right now, so nothing was interrupted. The message is first in line.` }
      : {});
    if (!stop) return queued;
    stop(true);
    // Its turn is ending as cancelled; the runner comes back for the message.
    for (let waited = 0; waited < this.interruptMs; waited += 250) {
      await this.sleep(250);
      if (!(this.queues.get(name) ?? []).includes(msg)) {
        return { ok: true, sent: 'delivered', position: 0, queuedMessages: this.waiting(name), interrupted: true, message: `"${name}" was interrupted, and took the message at its prompt.` };
      }
    }
    return { ...queued, interrupted: true, message: `"${name}" was asked to stop what it is doing and is not back at its prompt after ten seconds. The message is first in line and is handed to it when it is.` };
  }

  // --- the line moving ----------------------------------------------------

  /**
   * The session said it is back at its prompt (its Stop, its idle
   * notification, a runner's TurnEnded): the next message, if one waits.
   *
   * @param {string} name
   */
  onReady(name) {
    if (this.waiting(name)) void this.drain(name);
  }

  /**
   * Type the first message in line, if the session is at a resting prompt
   * now. One message: each is its own turn, and the next waits for the
   * session to come back from this one.
   *
   * THE LINE IS READ AFTER THE WAIT, NEVER BEFORE IT. Reading a prompt that
   * no hook vouches for takes two seconds, and the line moves meanwhile:
   * `tick` drops what has waited a day, a send puts an interrupt in front.
   * Taken from the line as it stood before the wait, the message typed was
   * one that had expired (typed a day late), or the right one shifted off a
   * line that was no longer the session's, so it was typed and still
   * waited, to be typed again (#next).
   *
   * @param {string} name
   * @returns {Promise<void>}
   */
  async drain(name) {
    if (!this.queues.get(name)?.length || this.delivering.has(name)) return;
    const seen = this.look(name);
    if (!seen || !seen.running) {
      this.drop(name, 'ended');
      return;
    }
    const engine = engineOf(seen);
    // A runner that collects takes the head itself when it next asks.
    if (engine !== DEFAULT_ENGINE && this.collects.has(name)) return;
    this.delivering.add(name);
    try {
      if (engine === DEFAULT_ENGINE) {
        if ((await this.#claudeState(name)) !== 'resting') return;
      } else {
        const ready = !seen.starting && seen.phase !== 'working' && (seen.phase === 'ready' || linePromptState(this.pane.screen(name)) === 'resting');
        if (!ready) return;
      }
      // Still the pane whose prompt was just read: a hand-off finished in
      // the wait is a new prompt, and a new engine's rules.
      const now = this.look(name);
      if (!now || !now.running || now.starting || engineOf(now) !== engine) return;
      const msg = this.#next(name, engine);
      if (!msg) return;
      this.#settle(name, msg, engine === DEFAULT_ENGINE ? await this.#type(name, msg, false) : await this.#typeLine(name, msg));
    } catch (e) {
      this.log.warn(`send: ${name}'s waiting message could not be typed`, e);
    } finally {
      this.delivering.delete(name);
      if (!this.queues.get(name)?.length) this.queues.delete(name);
      this.#watch();
    }
  }

  /**
   * The message to type now, taken off the line as it is NOW: what has
   * expired goes first, and then any at the head that this engine would not
   * read as the words that were sent, each dropped and said to be. Null when
   * nothing is left.
   *
   * @param {string} name @param {string} engine
   * @returns {Waiting|null}
   */
  #next(name, engine) {
    this.#expire(name);
    const queue = this.queues.get(name);
    while (queue?.length) {
      const msg = /** @type {Waiting} */ (queue.shift());
      const refused = this.#refusal(name, engine, msg.text, msg.bytes);
      if (!refused) {
        this.#kept(name);
        return msg;
      }
      this.#event('dropped', name, msg, { why: 'handed-on' });
      this.interrupted.delete(msg.id);
      this.log.info(`send: ${name} was not typed a message of ${msg.bytes} bytes from ${msg.by} that its engine now would not read as words (${refused.code})`);
    }
    this.#kept(name);
    return null;
  }

  /** What became of a message typed from the line. @param {string} name @param {Waiting} msg @param {Typed} how */
  #settle(name, msg, how) {
    if (how === 'not-cleared') this.#event('dropped', name, msg, { why: 'not-cleared' });
    else if (how === 'not-sent' || how === 'not-shown') this.#event('dropped', name, msg, { why: 'not-sent' });
    else this.#event('delivered', name, msg, { waitedMs: this.now() - msg.at, interrupted: false, confirmed: how });
    this.log.info(`send: ${name} was typed a message of ${msg.bytes} bytes from ${msg.by} that had waited (${how})`);
  }

  /**
   * One look at everything that waits: what is too old goes, what belongs to
   * a session that is gone goes, and the rest is tried.
   */
  async tick() {
    for (const name of [...this.queues.keys()]) {
      this.#expire(name);
      await this.drain(name);
    }
    this.#watch();
  }

  /**
   * What has waited a day leaves the line, each said to be dropped. IN
   * PLACE: the line is one array for as long as it has anything in it, so a
   * drain that is in the middle of a two-second read and this see the same
   * line (drain).
   *
   * @param {string} name
   */
  #expire(name) {
    const queue = this.queues.get(name);
    if (!queue) return;
    const now = this.now();
    const old = queue.filter((m) => now - m.at >= MESSAGE_EXPIRES_MS);
    if (!old.length) return;
    for (const m of old) {
      queue.splice(queue.indexOf(m), 1);
      this.interrupted.delete(m.id);
      this.#event('dropped', name, m, { why: 'expired' });
    }
    this.#kept(name);
  }

  /** The timer runs only while something waits. */
  #watch() {
    const any = [...this.queues.values()].some((q) => q.length);
    if (any && !this.timer && this.timers) {
      this.timer = setInterval(() => void this.tick().catch((e) => this.log.warn('send: a look at the waiting messages failed', e)), this.drainMs);
      this.timer.unref?.();
    } else if (!any && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // --- endings ------------------------------------------------------------

  /**
   * Everything waiting for a session is dropped, one event each: it was
   * stopped, it ended, it was forgotten. Returns how many.
   *
   * @param {string} name
   * @param {'stopped'|'ended'|'restart'|'expired'|'not-sent'|'not-cleared'|'handed-on'} why
   */
  drop(name, why) {
    const queue = this.queues.get(name) ?? [];
    this.queues.delete(name);
    for (const m of queue) this.#event('dropped', name, m, { why });
    if (queue.length) this.#kept(name);
    // Whoever was waiting on this session's socket has nothing to wait for.
    this.collectors.get(name)?.(null);
    this.collectors.delete(name);
    this.interruptible.get(name)?.(false);
    this.interruptible.delete(name);
    this.collects.delete(name);
    for (const m of queue) this.interrupted.delete(m.id);
    this.#watch();
    return queue.length;
  }

  /**
   * What the last life of this process left waiting, from the records: the
   * words went with it, so each is reported as dropped and the record is
   * cleared. Called once, as the session manager comes up.
   *
   * @param {Array<{ name: string, queued?: unknown }>} records
   */
  recover(records) {
    let lost = 0;
    for (const rec of records) {
      const queued = Array.isArray(rec.queued) ? rec.queued : [];
      if (!queued.length) continue;
      for (const q of queued.slice(0, QUEUE_MAX)) {
        if (!q || typeof q !== 'object') continue;
        const m = /** @type {any} */ (q);
        const bytes = Number.isSafeInteger(m.bytes) && m.bytes > 0 && m.bytes <= MESSAGE_MAX ? m.bytes : 1;
        this.#event('dropped', rec.name, { id: String(m.id ?? '').slice(0, 128) || `lost-${lost}`, by: String(m.by ?? 'unknown').slice(0, 260), text: '', bytes, at: Number(m.at) || this.now(), interrupt: false }, { why: 'restart' });
        lost++;
      }
      this.keep(rec.name, []);
    }
    if (lost) this.log.warn(`send: ${lost} waiting ${lost === 1 ? 'message was' : 'messages were'} lost when this process restarted. Each is reported as dropped; none is typed.`);
    return lost;
  }

  /**
   * The session's pane has a new process in it (it was handed to its next
   * engine): whether that one collects its own messages is for it to say.
   * What waits, waits for the new prompt, and is typed there only if the
   * new engine would read it as the words that were sent (drain, #next).
   *
   * @param {string} name
   */
  newPane(name) {
    this.collects.delete(name);
    this.collectors.get(name)?.(null);
    this.collectors.delete(name);
    this.interruptible.get(name)?.(false);
    this.interruptible.delete(name);
  }

  /**
   * Answer every ask a runner has open on its socket, with nothing: for one
   * session whose socket is closing, or for all of them (null) as the hub
   * stops. The line itself is not touched. A socket does not close while a
   * request on it is unanswered, so without this a hub being stopped waits
   * out every runner's ask.
   *
   * @param {string|null} name
   */
  letGo(name) {
    for (const [session, answer] of [...this.collectors]) {
      if (name !== null && session !== name) continue;
      this.collectors.delete(session);
      answer(null);
    }
    for (const [session, answer] of [...this.interruptible]) {
      if (name !== null && session !== name) continue;
      this.interruptible.delete(session);
      answer(false);
    }
  }

  /** Stop the timer: for a process that is ending, and a test. */
  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // --- the record of it ---------------------------------------------------

  /** The metadata of what waits, on the session's record. Never the words. @param {string} name */
  #kept(name) {
    try {
      this.keep(name, (this.queues.get(name) ?? []).map(({ id, by, bytes, at }) => ({ id, by, bytes, at })));
    } catch (e) {
      this.log.warn(`send: ${name}'s record could not be told what waits`, e);
    }
  }

  /**
   * One line in the session's events: what happened to one message, who sent
   * it and how big it was. NEVER ITS WORDS.
   *
   * @param {'queued'|'delivered'|'dropped'} kind @param {string} name @param {Waiting} msg @param {Record<string, any>} more
   */
  #event(kind, name, msg, more) {
    this.log_.push({ key: `${msg.id}:${kind}`, kind, name, messageId: msg.id, by: msg.by, bytes: msg.bytes, at: this.now(), ...more });
    if (this.log_.length > EVENTS_KEPT) this.log_.splice(0, this.log_.length - EVENTS_KEPT);
  }
}
