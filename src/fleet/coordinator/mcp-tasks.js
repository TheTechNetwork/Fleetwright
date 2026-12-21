// MCP TASKS: an MCP client told when something it asked for has finished
// (docs/mcp.md, "MCP tasks").
//
// Asked for as: "How to send a notification to the mcp caller when its
// requested action was completed?", and then "we should follow the mcp spec
// as much as possible ... everywhere". The spec's answer, from 2026-07-28, is
// the tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663): a tool
// call may answer with a handle instead of a result, the client polls
// `tasks/get` with it, and the result arrives when the work is done. Claude
// Code does the client half in an interactive terminal, and was measured
// doing it well: on 2.1.346 and 2.1.353 a completed MCP task started a new
// model turn with its result in it, with nobody typing anything.
//
// "MCP TASK", NEVER JUST "TASK", in every word a person or an agent reads.
// The fleet has tasks of its own (docs/tasks.md, fleet_task, fleet_delegate),
// and an MCP task is not one of them: it is one MCP client following one
// call it made. Ids say so too (`mcpt_`).
//
// WHAT BECOMES ONE. Three kinds, each a call whose answer is not known when
// it returns, and only for a client that declared the extension:
//
//   send      fleet_send, when the message has to wait in line. Done when
//             the box says it was typed (completed) or dropped (completed,
//             as an error). Needs a box at protocol 36, which says which
//             message it was (MESSAGE_ID_PROTOCOL).
//   run       fleet_start on work, and fleet_await on a session still going.
//             Done on the four things fleet_await returns on: back at its
//             prompt, waiting for a person, ended, failed.
//   delegate  fleet_delegate. Done when the fleet task it made has a result,
//             or cannot have one.
//
// WHY THE COORDINATOR HOLDS THEM, for both transports. The stdio server runs
// where its client launched it, usually somebody's laptop, and dies with it;
// Claude Code picks a task up again after `--resume` only if the server
// still knows it. Both transports already reach the same coordinator, so one
// store serves both: one implementation, one authorization check, one test.
// The cost is one coordinator round trip a poll, at a 5 to 30 second pace.
//
// HOW ONE ENDS. From the events the coordinator already receives (core.js
// #onHostEvent), not from the 200-entry ring, which a busy fleet can roll
// past between two polls. And, where no event came, from one `status` asked
// as the person on a poll, at most once a poll interval: the same evidence
// fleet_await reads, through the same words (runOutcome), so an MCP task can
// never report something fleet_await would not. That covers a host too old
// to send `readyAt`, and a coordinator or hub that restarted past an event.
//
// WHAT ONE MAY SAY. Never a message's words: a send's MCP task carries the
// sentence the feed writes, which has the size, the place in line, the wait
// and the reason, and nothing the sender did not already have. A run's says
// what fleet_await says, the box's reading of a question included, and never
// the pane, the log, a Remote Control link or a brief.
//
// WHO MAY ASK. The person the credential acts for, and nobody else, on every
// request (SEP-2663: every task request MUST be checked). Knowing an id is
// not enough: it is unguessable, and it is never treated as a bearer token.
// And whether the person can still see the session is asked again each
// time. An id that is not theirs, has expired, or names a session they can
// no longer see is one answer, the answer an unknown id gets, so the reply
// says nothing about which.
//
// AND WHO MAY BE TOLD. A name is not a claim: one is made only over a
// session the registry lists, on that box, that the person may act on
// (core.js mcpTaskCreate), and one is ended by a box's event only when the
// person it is for may act on the session that event is about, as the
// registry has it then (core.js #onMcpTaskEvent). Without both, a person
// could make one over a name nobody held yet and be handed, in its result,
// the question of whoever started a session by that name next. A name that
// is not listed and one that is somebody else's are refused in one sentence,
// so the refusal says nothing about which sessions a box holds.
//
// A SESSION THE REGISTRY NO LONGER LISTS is not somebody else's: whose it is
// was settled when its MCP task was made. A box that stopped listing it, and
// then says the session ended or failed, or that a message to it was typed
// or dropped, is believed for that end; a question, which is somebody's
// words, is not, and nobody is told one about a session nobody holds. And a
// run's poll that finds its box's own list without the session says it has
// ended, which is what that list says (core.js #reconcileMcpTask).
//
// A MESSAGE IS ITS SENDER'S. A send's MCP task is made only for the person
// the coordinator sent that message for (`noteSent`, from dispatch), and is
// ended only by a box's word that names that person as its sender, over a
// session they may send to: the rule `send` itself and a drop's push are
// held to (core.js #toldOfDrop). Managing a member opens its sessions to be
// read and stopped, and its messages are still their senders'.

import { oneLine } from '../../core/text.js';
import { packetWords, RESULT_FILE } from '../protocol/tasks.js';

/** The key prefix of an MCP task's row in Durable Object storage: one row each. */
export const MCP_TASKS_PREFIX = 'mcptasks:';

/** An MCP task's id: `mcpt_` and 128 random bits in base 32, lower case. */
export const MCP_TASK_ID_RE = /^mcpt_[a-z2-7]{26}$/;

/** What a box says a message is called (protocol 36): its own id for it, opaque here. */
export const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The kinds an MCP task can be. */
export const MCP_TASK_KINDS = Object.freeze(['send', 'run', 'delegate']);

/** What the coordinator says of an MCP task that is unknown, past its time, or somebody else's: one sentence for the three. */
export const NO_SUCH_MCP_TASK = 'There is no such MCP task for you: it is unknown, it has expired, or it is not yours to follow.';

/** How long the work of one may take before it stops following it: a day, which a waiting message never outlives (MESSAGE_DROPPED_WHY.expired). */
export const MCP_TASK_WORK_MS = 24 * 3_600_000;
/** And how long its result is kept after that, so a resumed client can still collect it. */
export const MCP_TASK_KEEP_MS = 3_600_000;
/** The whole of it, as the spec's `ttlMs` says: from when it was made. */
export const MCP_TASK_TTL_MS = MCP_TASK_WORK_MS + MCP_TASK_KEEP_MS;

/** How much of what a call said first is kept to lead its MCP task's result. */
export const MCP_TASK_LEAD_MAX = 1000;

/** How many MCP tasks one person may have open at once. A start past that answers as before, and says why. */
export const MCP_TASKS_OPEN_EACH = 256;
/** How many are kept in all, finished ones first to go. */
export const MCP_TASKS_KEPT = 4096;

/**
 * How long what a box said of a message is kept for an MCP task not made
 * yet, and how many such reports at most. A box types a waiting message the
 * moment its session is back at its prompt, which can be before the MCP
 * server has asked for the message's MCP task: its event then found nothing
 * to tell, and the MCP task, made a moment later, waited a day for news that
 * had already come. Ten minutes is far longer than that moment, and short
 * enough that nothing here becomes a record of messages.
 */
export const MESSAGE_SAID_MS = 10 * 60_000;
export const MESSAGE_SAID_KEPT = 1024;

/**
 * How often a client is asked to poll: a send every five seconds, the pace
 * of the hub's own queue; a run every ten for its first ten minutes and
 * every thirty after. All inside Claude Code's clamp of 250 to 30,000.
 *
 * @param {{ kind: string, createdAt: number }} rec @param {number} now
 */
export function pollIntervalOf(rec, now) {
  if (rec.kind === 'send') return 5_000;
  return now - rec.createdAt < 10 * 60_000 ? 10_000 : 30_000;
}

// --- the words, shared with fleet_await ------------------------------------
//
// These were fleet_await's own, in src/mcp/server.js, and moved here so that
// an MCP task and fleet_await say the same thing about the same session:
// the server's await reads them from here, and so does the coordinator.

/**
 * Has this session come back to its own prompt after working, in this run?
 *
 * Both timestamps are the host's, so comparing them is sound; a host too old
 * to send `readyAt` answers null and this is false, which is the behaviour
 * before it existed. `atRest` is required as well: readyAt says it came back,
 * atRest says it is still there now, and a session that has since been given
 * more to do is not done.
 *
 * @param {any} session
 */
export function backAtPrompt(session) {
  if (!session || session.atRest !== true) return false;
  const readyAt = Number(session.readyAt);
  if (!Number.isFinite(readyAt) || readyAt <= 0) return false;
  const started = Number(session.createdAt ?? session.startedAt ?? 0);
  return readyAt > started;
}

/**
 * Since when this session has been blocked on a person, or null when it is not.
 *
 * THE FIELD THIS USED TO READ WAS NEVER SENT. Both the watcher and
 * fleet_await asked `session.awaiting`, and no layer of the fleet has ever
 * put that key on a reply: the host's watcher knew, raised an event, and
 * kept the answer to itself. So "returns when the session needs a person",
 * the second of the four things fleet_await promises, was a branch no live
 * fleet could reach — and the tests reached it only because their fake fleet
 * invented the key, which is the fourth way that fake has certified a bug
 * (scripts/check-mcp-client.mjs records the other three).
 *
 * `awaitingSince` is what the host sends now, on every reply that carries
 * sessions: a timestamp from its own clock, the earlier of the session's hook
 * reporting a dialog and the watcher first seeing one. A host older than that
 * sends nothing, and this answers null, which is what every host did before.
 *
 * A TIMESTAMP, AND ONLY ONE. This took whatever `Number()` made of the
 * field, a string included, and the box chooses it; a millisecond count a
 * Date can hold is the whole of what the host sends (eighth audit).
 *
 * @param {any} session
 * @returns {number|null}
 */
export function awaitingSince(session) {
  const since = session?.awaitingSince;
  return Number.isSafeInteger(since) && since > 0 && since <= 8.64e15 ? since : null;
}

/**
 * What it is asking, in the host's words — or '' when the host could not read
 * the question.
 *
 * Only `prompt.question`, which prompt.js writes from a fixed vocabulary. The
 * `detail` this used to fall back to is the registry's last lifecycle string,
 * so a session waiting on a trust dialog was announced as saying "resumed
 * (summary)" — the same bug watcher.js records fixing for the phone.
 *
 * AS THE BOX'S WORD, on one line and no longer than a question is. A box a
 * member enrolled writes this field however it likes, and it was printed
 * trimmed and nothing else, on a line of its own in fleet_await's reply and
 * after "It says:" in the watcher's notification, where its newlines laid
 * out lines of the server's own and an instruction read as this server's
 * (eighth audit). Both now quote it and say whose it is.
 *
 * @param {any} session
 */
export function askingFrom(session) {
  const q = session?.prompt?.question;
  return typeof q === 'string' ? oneLine(q, 300) : '';
}

/** @param {number} ms */
export function howLong(ms) {
  const mins = Math.max(0, Math.round(ms / 60_000));
  return mins < 1 ? 'less than a minute' : mins === 1 ? 'a minute' : mins < 90 ? `${mins} minutes` : `${Math.round(mins / 60)} hours`;
}

/**
 * What the watcher has OBSERVED about a pane, as evidence rather than a verdict.
 *
 * A beta tester's sharpest request: "await detects ended-or-errored only, a
 * finished session looks exactly like an idle one, and I peeked in a loop like
 * everyone will. The fleet already watches panes well enough to answer resume
 * dialogs — the same watcher could publish its OBSERVATION. Judgement stays
 * mine; today even the evidence is manual."
 *
 * That is the right shape and the data was already here: `idleSince` and
 * `atRest` have travelled on every reply since idle tracking shipped, and
 * nothing rendered them. This does not decide a session is finished — deciding
 * is the caller's, which is docs/mcp.md's whole argument — it says how long the
 * pane has looked the same and whether it is sitting at a prompt.
 *
 * @param {any} session
 */
export function describeStillness(session) {
  if (!session || typeof session !== 'object') return '';
  const since = Number(session.idleSince);
  if (!Number.isFinite(since) || since <= 0) return '';
  const how = howLong(Date.now() - since);
  return session.atRest
    ? `The pane has been unchanged for ${how}, sitting at a ready prompt — which usually means it finished, ` +
        'and can also mean it is wedged. Reading it is the only way to tell.'
    : `The pane has been unchanged for ${how}, and is not at a prompt.`;
}

/** What fleet_await, and a run's MCP task, say of a session back at its prompt after working. @param {string} name */
export function backAtPromptWords(name) {
  return (
    `${name} is back at its prompt after working. That is as much "done" as the fleet can see: it ` +
    'stopped working, not that it did what you asked. Read what it produced with fleet_read_log — ' +
    'before stopping it, because stopping discards the container output — and judge for yourself.'
  );
}

/**
 * The same, of a session waiting for somebody to answer.
 *
 * @param {string} name @param {number} waited  how long, at least @param {string} asking  the box's reading of the question, or ''
 */
export function awaitingWords(name, waited, asking) {
  return (
    (waited < 60_000 ? `${name} is waiting for an answer` : `${name} has been waiting for an answer for at least ${howLong(waited)}`) +
    `${asking ? `, and its box reports the question as “${asking}”.` : ', and the host could not read the question off its pane.'}\n\n` +
    'It will not go further until somebody answers. Read it with fleet_read_log if you need the whole story.'
  );
}

/** The same, of a session that ended or failed. @param {string} name @param {boolean} failed */
export function endedWords(name, failed) {
  return `${name} has ${failed ? 'failed' : 'ended'}. Its output is still readable with fleet_read_log — that survives the session, unlike the pane.`;
}

/**
 * The same, of a session its box's own list no longer has: what that list
 * says, and no more. Not how it ended, which nothing said, and its output
 * only perhaps, because a box that forgot a session may have its output
 * gone with it.
 *
 * @param {string} name @param {string} hostId
 */
export function goneWords(name, hostId) {
  return `${name} is no longer on ${hostId}: its box’s list of sessions does not have it, so it has ended. How, nothing has said. fleet_read_log may still have what it wrote.`;
}

/**
 * Has fleet_await something to say about this session yet, and what: the
 * four states it returns on, in the order it checks them, or null while it
 * is still going.
 *
 * @param {any} session  the session's record, as `status` answers it
 * @param {string} name
 * @param {number} now
 * @returns {{ text: string, isError: boolean }|null}
 */
export function runOutcome(session, name, now) {
  const status = String(session?.status ?? '');
  // NEEDS A PERSON. The one state where waiting longer changes nothing:
  // something is blocking on an answer, and nobody is going to give it.
  const since = awaitingSince(session);
  if (since !== null) return { text: awaitingWords(name, now - since, askingFrom(session)), isError: false };
  if (status === 'stopped' || status === 'error') return { text: endedWords(name, status === 'error'), isError: status === 'error' };
  // BACK AT ITS PROMPT, AFTER WORKING, SINCE IT STARTED (backAtPrompt).
  if (backAtPrompt(session)) return { text: backAtPromptWords(name), isError: false };
  return null;
}

/**
 * The same four, from the event a box sent when one happened, for a run's
 * MCP task: `session.ready`, `session.awaiting-input`, `session.ended` and
 * `session.error`. Null for any other event.
 *
 * @param {string} kind @param {string} name @param {string} asking  the box's reading of a question, held to one line
 * @returns {{ text: string, isError: boolean }|null}
 */
export function runEventOutcome(kind, name, asking) {
  if (kind === 'session.ready') return { text: backAtPromptWords(name), isError: false };
  if (kind === 'session.awaiting-input') return { text: awaitingWords(name, 0, asking), isError: false };
  if (kind === 'session.ended') return { text: endedWords(name, false), isError: false };
  if (kind === 'session.error') return { text: endedWords(name, true), isError: true };
  return null;
}

/**
 * What fleet_delegate says once the fleet task it handed over is settled,
 * or null while it is still being worked on.
 *
 * @param {any} task  the fleet task, as the coordinator holds it
 * @param {string} id @param {string} lead  what fleet_delegate says first, '' after the first call
 * @returns {{ text: string, isError: boolean }|null}
 */
export function delegateOutcome(task, id, lead) {
  if (task.result && (task.state === 'returned' || task.state === 'done')) {
    return {
      text:
        `${lead}${packetWords(task)}\n\n` +
        (task.state === 'done'
          ? `${id} has been accepted.`
          : `That is the session’s own account: it stopped and said this, and nothing checked the work. Accept it or reopen it with fleet_task.`) +
        (task.lock?.session ? ` ${task.lock.session} is still at its prompt: stop it with fleet_stop when you have what you need.` : ''),
      isError: task.result.outcome === 'failed',
    };
  }
  if (task.state === 'cancelled') return { text: `${lead}${id} was cancelled, so no result is coming.`, isError: true };
  if (!task.lock) {
    // Open with no lock: the session ended and wrote nothing, or the
    // lock was released by hand. The last handoff says which.
    const last = Array.isArray(task.handoffs) ? task.handoffs[task.handoffs.length - 1] : null;
    return {
      text:
        `${lead}${id} is ${task.state} and no session holds it${last?.note ? ` (${last.note})` : ''}, so no result is coming from the session that was started. ` +
        `Start it again with fleet_start and \`taskId\`, or cancel it with fleet_task.`,
      isError: true,
    };
  }
  if (task.lock.readyAt) {
    return {
      text:
        `${lead}${task.lock.session} is back at its prompt on ${task.lock.hostId} and wrote no ${RESULT_FILE}, so ${id} has no result. ` +
        'fleet_read_log shows what it did. Release the task with fleet_task to start it again, or stop the session.',
      isError: true,
    };
  }
  return null;
}

// --- the store -------------------------------------------------------------

/**
 * @typedef {object} McpTask
 * @property {string} id
 * @property {string} owner      the person it is for: an address, lower case
 * @property {'send'|'run'|'delegate'} kind
 * @property {string} session    the session's name, '' for a delegate not yet started
 * @property {string} hostId     the box it is on, '' for the same
 * @property {string|null} messageId  for a send: the box's id for the message (protocol 36)
 * @property {string|null} fleetTask  for a delegate: the fleet task's id
 * @property {string} lead       what the call that made it said first, put before
 *   its result: a start's "Started … On …", so the session's name and box arrive
 *   with the answer. Never more than the caller was already told.
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} checkedAt  the last time the fleet was asked about it, or 0
 * @property {'working'|'completed'|'failed'|'cancelled'} status
 * @property {string} statusMessage
 * @property {{ content: Array<{ type: 'text', text: string }>, isError?: boolean }|null} result
 */

/** 128 random bits, as an MCP task's id. */
function newTaskId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return `mcpt_${out}`;
}

/** @param {string} text @param {boolean} [isError] */
const toolResult = (text, isError = false) => ({ content: [{ type: /** @type {const} */ ('text'), text }], ...(isError ? { isError: true } : {}) });

/** One row as it is read back from storage, or null for anything that does not read as one. @param {any} row @returns {McpTask|null} */
function readRow(row) {
  if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !MCP_TASK_ID_RE.test(row.id)) return null;
  if (typeof row.owner !== 'string' || !row.owner || !MCP_TASK_KINDS.includes(row.kind)) return null;
  if (!['working', 'completed', 'failed', 'cancelled'].includes(row.status)) return null;
  const when = (/** @type {unknown} */ v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 ? /** @type {number} */ (v) : 0);
  const result = row.result && typeof row.result === 'object' && Array.isArray(row.result.content)
    ? toolResult(String(row.result.content[0]?.text ?? ''), row.result.isError === true)
    : null;
  return {
    id: row.id,
    owner: row.owner,
    kind: row.kind,
    session: typeof row.session === 'string' ? row.session : '',
    hostId: typeof row.hostId === 'string' ? row.hostId : '',
    messageId: typeof row.messageId === 'string' && MESSAGE_ID_RE.test(row.messageId) ? row.messageId : null,
    fleetTask: typeof row.fleetTask === 'string' ? row.fleetTask : null,
    lead: typeof row.lead === 'string' ? row.lead.slice(0, MCP_TASK_LEAD_MAX) : '',
    createdAt: when(row.createdAt),
    updatedAt: when(row.updatedAt),
    checkedAt: when(row.checkedAt),
    status: row.status,
    statusMessage: typeof row.statusMessage === 'string' ? row.statusMessage.slice(0, 2000) : '',
    result,
  };
}

/**
 * The MCP tasks this coordinator follows, and what became of each.
 *
 * Kept as the fleet's tasks are (org-tasks.js): a Map in memory, the rows
 * that changed taken for storage (`takeChanges`), one row each in a Durable
 * Object and one value in the Node coordinator's state file (`serialise`).
 * Written before a handle is given out: the spec says an MCP task exists
 * before its id does.
 */
export class McpTasks {
  /** @param {{ now?: () => number }} [opts] */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    /** @type {Map<string, McpTask>} */
    this.byId = new Map();
    /** Rows changed since storage last took them. @type {Set<string>} */
    this.dirty = new Set();
    /**
     * What boxes said of messages lately, by box, message id and the sender
     * the box named, for an MCP task made after it was said
     * (MESSAGE_SAID_MS). Memory only: a coordinator that restarts inside
     * that window has lost it, and the MCP task says, a day on, that it
     * cannot tell.
     * @type {Map<string, { session: string, kind: string, said: string, at: number }>}
     */
    this.messageSaid = new Map();
    /**
     * Whom the coordinator sent each message for lately, by box, message id
     * and session: the intent's actor, which is what the box records as its
     * sender. A send's MCP task is made only for that person (`sentBy`).
     * Memory only and as short-lived as the above: the MCP server asks for
     * the MCP task the moment the send is answered, and a coordinator that
     * restarted in between answers that send as it always was.
     * @type {Map<string, { by: string, at: number }>}
     */
    this.messagesSent = new Map();
  }

  /**
   * The coordinator sent a message for `by`, and the box called it
   * `messageId` (core.js dispatch).
   *
   * @param {string} hostId @param {string} messageId @param {string} session @param {string} by  an address, lower case
   */
  noteSent(hostId, messageId, session, by) {
    const now = this.now();
    for (const [key, was] of this.messagesSent) if (now - was.at >= MESSAGE_SAID_MS) this.messagesSent.delete(key);
    const key = `${hostId}\n${messageId}\n${session}`;
    this.messagesSent.delete(key);
    this.messagesSent.set(key, { by, at: now });
    while (this.messagesSent.size > MESSAGE_SAID_KEPT) this.messagesSent.delete(/** @type {string} */ (this.messagesSent.keys().next().value));
  }

  /**
   * Whom that message was sent for, or null when this coordinator did not
   * send it lately.
   *
   * @param {string} hostId @param {string} messageId @param {string} session
   */
  sentBy(hostId, messageId, session) {
    const was = this.messagesSent.get(`${hostId}\n${messageId}\n${session}`);
    return was && this.now() - was.at < MESSAGE_SAID_MS ? was.by : null;
  }

  /** @param {McpTask} rec */
  #keep(rec) {
    rec.updatedAt = this.now();
    this.byId.set(rec.id, rec);
    this.dirty.add(rec.id);
  }

  /**
   * Make one for `owner`, or refuse with the sentence the caller is told
   * instead of a handle.
   *
   * @param {string} owner
   * @param {{ kind: 'send'|'run'|'delegate', session?: string, hostId?: string, messageId?: string|null, fleetTask?: string|null, lead?: string, statusMessage?: string }} what
   * @returns {{ ok: true, task: McpTask } | { ok: false, text: string }}
   */
  create(owner, what) {
    this.sweep();
    const open = [...this.byId.values()].filter((t) => t.owner === owner && t.status === 'working').length;
    if (open >= MCP_TASKS_OPEN_EACH) {
      return { ok: false, text: `You already have ${MCP_TASKS_OPEN_EACH} MCP tasks being followed, which is as many as this fleet keeps for one person, so this one is answered now instead.` };
    }
    const now = this.now();
    /** @type {McpTask} */
    const rec = {
      id: newTaskId(),
      owner,
      kind: what.kind,
      session: what.session ?? '',
      hostId: what.hostId ?? '',
      messageId: what.messageId ?? null,
      fleetTask: what.fleetTask ?? null,
      lead: (what.lead ?? '').slice(0, MCP_TASK_LEAD_MAX),
      createdAt: now,
      updatedAt: now,
      checkedAt: 0,
      status: 'working',
      statusMessage: what.statusMessage ?? '',
      result: null,
    };
    this.#keep(rec);
    // Bounded: finished first, oldest first, and only past the bound.
    if (this.byId.size > MCP_TASKS_KEPT) {
      const done = [...this.byId.values()].filter((t) => t.status !== 'working').sort((a, b) => a.updatedAt - b.updatedAt);
      for (const t of done.slice(0, this.byId.size - MCP_TASKS_KEPT)) this.#drop(t.id);
    }
    return { ok: true, task: rec };
  }

  /** @param {string} id */
  #drop(id) {
    this.byId.delete(id);
    this.dirty.add(id);
  }

  /**
   * One of the person's, or null for an id that is not theirs, not known, or
   * past its time: one answer for all three.
   *
   * @param {string} owner @param {string} id
   */
  ownedBy(owner, id) {
    if (typeof id !== 'string' || !MCP_TASK_ID_RE.test(id)) return null;
    this.sweep();
    const rec = this.byId.get(id);
    return rec && rec.owner === owner ? rec : null;
  }

  /**
   * The person's MCP task already following this session, for fleet_await,
   * which follows the same record as the start that made it rather than a
   * second one.
   *
   * @param {string} owner @param {string} hostId @param {string} session
   */
  openRun(owner, hostId, session) {
    this.sweep();
    return [...this.byId.values()].find((t) => t.owner === owner && t.kind === 'run' && t.status === 'working' && t.session === session && (!hostId || t.hostId === hostId)) ?? null;
  }

  /**
   * Finish one with a tool result. `completed` whatever the result says,
   * because `failed` is for a JSON-RPC error and nothing else (SEP-2663): a
   * session that failed is a tool result with `isError`, as fleet_await's is.
   *
   * @param {McpTask} rec @param {string} text @param {boolean} isError
   */
  complete(rec, text, isError) {
    if (rec.status !== 'working') return false;
    rec.status = 'completed';
    rec.statusMessage = '';
    rec.result = toolResult(rec.lead ? `${rec.lead}\n\n${text}` : text, isError);
    this.#keep(rec);
    return true;
  }

  /** @param {McpTask} rec @param {string} statusMessage */
  progress(rec, statusMessage) {
    if (rec.status !== 'working' || rec.statusMessage === statusMessage) return false;
    rec.statusMessage = statusMessage;
    this.#keep(rec);
    return true;
  }

  /** @param {McpTask} rec */
  checked(rec) {
    rec.checkedAt = this.now();
    this.#keep(rec);
  }

  /**
   * Stop following one. The work it followed is untouched, and that is the
   * whole of what `tasks/cancel` does here (docs/mcp.md, "Cancelling"): an
   * MCP task is the caller's wait, and cancelling in the spec is
   * cooperative. Ending a session is fleet_stop, with its own rule about
   * whose and its own warning about the output. The client is told nothing
   * but that it was heard (an empty result, sandbox/mcp-wire.mjs); a
   * `tasks/get` after it says `cancelled`, and keeps saying it, whatever
   * the work does next. One already finished keeps its result.
   *
   * @param {McpTask} rec
   */
  cancel(rec) {
    if (rec.status !== 'working') return false;
    rec.status = 'cancelled';
    rec.statusMessage =
      rec.kind === 'send'
        ? 'This MCP task stopped following the message. It is still in line, and is typed when the session is next back at its prompt.'
        : 'This MCP task stopped following it. The session is untouched: fleet_await or fleet_status still say how it is going.';
    this.#keep(rec);
    return true;
  }

  /**
   * Tell one send's MCP task what a box said of its message.
   *
   * @param {McpTask} rec @param {string} kind @param {string} said
   */
  #toldOfMessage(rec, kind, said) {
    if (kind === 'session.message-queued') return this.progress(rec, said);
    if (kind === 'session.message-delivered') return this.complete(rec, said, false);
    if (kind === 'session.message-dropped') return this.complete(rec, said, true);
    return false;
  }

  /**
   * What a box said became of a message (protocol 36): the open send whose
   * message it was is told, in the feed's own sentence, when the box's word
   * is one its person may be told (`mayFollow`: their own message, on a
   * session they may send to, core.js). And it is kept a while, under the
   * sender the box named, for an MCP task the MCP server has not asked for
   * yet (MESSAGE_SAID_MS).
   *
   * @param {string} hostId @param {string} session @param {string} kind  `session.message-queued`, `-delivered` or `-dropped`
   * @param {string} messageId @param {string} said  messageEventText's sentence
   * @param {string|null} by  who the box says sent it (core.js senderAddress), or null
   * @param {(owner: string) => boolean} mayFollow
   * @returns {boolean} whether anything changed
   */
  onMessage(hostId, session, kind, messageId, said, by, mayFollow) {
    const now = this.now();
    for (const [key, was] of this.messageSaid) if (now - was.at >= MESSAGE_SAID_MS) this.messageSaid.delete(key);
    const key = `${hostId}\n${messageId}\n${by ?? ''}`;
    // A later word replaces an earlier one, and a queued never replaces the
    // word that it was typed or dropped, whichever order they arrive in.
    const was = this.messageSaid.get(key);
    if (!was || was.kind === 'session.message-queued') {
      this.messageSaid.delete(key);
      this.messageSaid.set(key, { session, kind, said, at: now });
      while (this.messageSaid.size > MESSAGE_SAID_KEPT) this.messageSaid.delete(/** @type {string} */ (this.messageSaid.keys().next().value));
    }
    let changed = false;
    for (const rec of this.byId.values()) {
      if (rec.kind !== 'send' || rec.status !== 'working' || rec.hostId !== hostId || rec.messageId !== messageId || rec.session !== session) continue;
      if (!mayFollow(rec.owner)) continue;
      changed = this.#toldOfMessage(rec, kind, said) || changed;
    }
    return changed;
  }

  /**
   * What a box said of a send's message before its MCP task was made, told
   * to it now: the MCP task was made for its sender over that session on
   * that box (core.js mcpTaskCreate), the box's id is the message's, and the
   * box named the same sender. Of another session, nothing.
   *
   * @param {McpTask} rec
   */
  catchUp(rec) {
    if (rec.kind !== 'send' || !rec.messageId) return false;
    const was = this.messageSaid.get(`${rec.hostId}\n${rec.messageId}\n${rec.owner}`);
    if (!was || was.session !== rec.session || this.now() - was.at >= MESSAGE_SAID_MS) return false;
    return this.#toldOfMessage(rec, was.kind, was.said);
  }

  /**
   * What a box said became of a session: every open run following it ends
   * on the four things fleet_await ends on, when the person it is for may
   * be told of the session the box said it of (`mayFollow`, core.js).
   *
   * @param {string} hostId @param {string} session @param {string} kind @param {string} asking
   * @param {(owner: string) => boolean} mayFollow
   */
  onSession(hostId, session, kind, asking, mayFollow) {
    const outcome = runEventOutcome(kind, session, asking);
    if (!outcome) return false;
    let changed = false;
    for (const rec of this.byId.values()) {
      if (rec.kind !== 'run' || rec.status !== 'working' || rec.hostId !== hostId || rec.session !== session) continue;
      if (!mayFollow(rec.owner)) continue;
      changed = this.complete(rec, outcome.text, outcome.isError) || changed;
    }
    return changed;
  }

  /**
   * The day is up for work still going, and the hour after it for the
   * record. Work that outlived the day is finished with the words that say
   * so, rather than left to go silent; a record past its time is dropped.
   *
   * WHAT A DAY OF SILENCE IS: nothing said. It said the message was "still
   * waiting" and the session "still running", which no box had said, about
   * a message that may have been typed while the coordinator was not
   * listening. Null is cannot tell, never nothing (C-5), so the words say
   * what was heard, which is nothing, and where to look.
   */
  sweep() {
    const now = this.now();
    for (const rec of [...this.byId.values()]) {
      if (now - rec.createdAt >= MCP_TASK_TTL_MS) {
        this.#drop(rec.id);
        continue;
      }
      if (rec.status === 'working' && now - rec.createdAt >= MCP_TASK_WORK_MS) {
        this.complete(
          rec,
          rec.kind === 'send'
            ? `The fleet has had no word in a day of what became of the message to ${rec.session}: no box said it was typed or dropped, so this cannot say which. ` +
                'This MCP task has stopped following it; fleet_events has what the fleet heard.'
            : rec.kind === 'delegate'
              ? `${String(rec.fleetTask)} has no result after a day, and this MCP task has stopped following it; fleet_tasks says how it is going.`
              : `The fleet has had no word in a day that ${rec.session} came back to its prompt, ended or needs a person. ` +
                'This MCP task has stopped following it; fleet_await or fleet_status say how it is going.',
          false,
        );
      }
    }
  }

  /**
   * One as the spec writes it, for `tasks/get` and `tasks/cancel`.
   *
   * @param {McpTask} rec
   */
  view(rec) {
    return {
      taskId: rec.id,
      status: rec.status,
      ...(rec.statusMessage ? { statusMessage: rec.statusMessage } : {}),
      createdAt: new Date(rec.createdAt).toISOString(),
      lastUpdatedAt: new Date(rec.updatedAt).toISOString(),
      // From when it was made, as the spec counts it, so the same on every poll.
      ttlMs: MCP_TASK_TTL_MS,
      pollIntervalMs: pollIntervalOf(rec, this.now()),
      ...(rec.status === 'completed' && rec.result ? { result: rec.result } : {}),
    };
  }

  /**
   * What changed since this was last asked, as Durable Object rows.
   * @returns {{ put: Record<string, McpTask>, del: string[] }}
   */
  takeChanges() {
    /** @type {Record<string, McpTask>} */
    const put = {};
    /** @type {string[]} */
    const del = [];
    for (const id of this.dirty) {
      const rec = this.byId.get(id);
      if (rec) put[`${MCP_TASKS_PREFIX}${id}`] = rec;
      else del.push(`${MCP_TASKS_PREFIX}${id}`);
    }
    this.dirty.clear();
    return { put, del };
  }

  /** Every one, for a store that keeps one value (the Node coordinator's state file). */
  serialise() {
    return [...this.byId.values()];
  }

  /**
   * What storage held, read back; anything that does not read as one is left out.
   * @param {unknown} rows  an array, or what `storage.list({ prefix })` gives
   */
  restore(rows) {
    const list = rows instanceof Map ? [...rows.values()] : Array.isArray(rows) ? rows : [];
    this.byId.clear();
    for (const row of list) {
      const rec = readRow(row);
      if (rec) this.byId.set(rec.id, rec);
    }
  }
}

// --- the route ------------------------------------------------------------

/**
 * `/api/mcp/tasks`, `/api/mcp/tasks/:id` and `/api/mcp/tasks/:id/cancel`,
 * for both coordinators. The MCP server is their only caller: the stdio one
 * over HTTPS with its credential, the hosted one in-process (localFetch),
 * each as the person the credential acts for. The rules are the core's
 * (core.js mcpTask*); this only reads the path.
 *
 * @param {any} core
 * @param {string} method @param {string} pathname
 * @param {{ email?: string|null, admin?: boolean }|null} requester
 * @param {() => Promise<any>} readBody
 * @returns {Promise<{ status: number, body: any }|null>}
 */
export async function mcpTasksRoute(core, method, pathname, requester, readBody) {
  // A REFUSAL TO MAKE ONE IS 400, never 404: 404 is what a coordinator from
  // before MCP tasks answers, and the MCP server reads it as that. An MCP
  // task that is not there to read is 404, for all the reasons it may not be.
  /** @param {any} r @param {boolean} [lookup] */
  const said = (r, lookup = true) => ({ status: r.ok ? 200 : r.error?.code === 'not_signed_in' ? 403 : lookup && r.error?.code === 'not_found' ? 404 : 400, body: r });
  if (pathname === '/api/mcp/tasks') {
    if (method !== 'POST') return null;
    return said(core.mcpTaskCreate(requester, await readBody()), false);
  }
  const rest = pathname.slice('/api/mcp/tasks/'.length).split('/');
  const id = rest[0] ?? '';
  if (rest.length === 1 && method === 'GET') return said(await core.mcpTaskGet(requester, id));
  if (rest.length === 2 && rest[1] === 'cancel' && method === 'POST') return said(core.mcpTaskCancel(requester, id));
  return null;
}
