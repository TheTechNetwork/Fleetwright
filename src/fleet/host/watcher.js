// Noticing that a session needs a person, and saying so.
//
// design.md §3's third meaning of "wake": push when a session needs you. The
// other two — resume a stopped session, wake a sleeping box — are things
// somebody already decided to do. This one is the only one where the machine
// knows something the person does not, which is exactly why it is the one that
// makes a phone app worth carrying.
//
// It works by polling the session manager, not by being told. fleetwright has no
// event stream, and adding one would be a change to a tree we are trying to
// keep contributable — whereas /api/state is cheap (two tmux calls) and the
// resume dialog it detects has been sitting in a pane for minutes by the time
// anyone notices. A 20-second poll is not the bottleneck.
//
// WHAT IT WILL NOT DO IS SPAM. An event fires on a TRANSITION, never on a
// state. A session sitting at a prompt for an hour is one notification, not
// 180 — because the second one tells you nothing the first did not, and a phone
// that cries wolf gets its notifications turned off, which costs you the one
// that mattered.

import { maskPane } from '../../core/mask-pane.js';
import { CHECKPOINT_WHY } from '../protocol/checkpoint.js';
import { DECIDE_P_AWAITING } from '../../core/decide-questions.js';
import { isRemoteControlOnline, extractRcUrl } from './pane.js';
import { readPrompt, promptId, describePrompt, answerActions } from './prompt.js';
import { RESULT_FILE, MAX_RESULT, TASK_ID_RE, firstBytes } from '../protocol/tasks.js';
import { ENGINES, SIGNIN_ENGINES, SIGNIN_OUTCOMES, cleanTurn } from '../protocol/engines.js';
import { MEMBER_ID_RE } from '../protocol/members.js';

const DEFAULT_INTERVAL_MS = 20_000;

/** Text in a pane that means a person is needed.
 *
 *  Still here, and still the backstop: prompt.js recognises the shapes it can
 *  describe, and this catches the case where a person is plainly needed and we
 *  cannot say why. "Something is waiting" is worth a notification even when the
 *  question is not one we know how to read.
 *
 *  /cd's dialog is that case, by both of its titles. It asks whether to move
 *  the session to another directory (or, once moved, whether that directory's
 *  own settings may apply), and it holds the session until somebody answers.
 *  So does its sibling with the same question, drawn when the model's
 *  EnterWorktree goes into a worktree of a repository nobody trusted: the
 *  session is mid tool call, its hook last said working, and only this title
 *  says otherwise (claude-dialogs.js).
 *  prompt.js leaves it undescribed on purpose, so the notification says the
 *  session is waiting and nothing it does not know. The titles and not the
 *  question, because "Is this a directory you created or one you trust?" is
 *  long enough to wrap in a narrow pane and the title is one short line.
 *  scripts/claude-dialog-check.mjs fails when the pinned CLI retitles it. */
export const AWAITING_RE =
  /Resume from summary|Resume full session|Do you want to proceed|Do you trust the files|Is this a project you created or one you trust|Trust this folder\?|Do you want to use this API key|Moving to a new directory:|Now in a new directory:|Claude Code wants to use a worktree of:/i;

/**
 * The CLI is drawing its own chrome, so it is not wedged.
 *
 * THIS IS THE SECOND VERSION AND THE FIRST ONE WAS WRONG, in the exact way an
 * outside reviewer predicted and a real capture then proved. It read:
 *
 *     /bypass permissions on|shift+tab to cycle|accept edits on|plan mode on/
 *
 * on the stated premise that "Claude Code draws its permission-mode line
 * whenever it is READY FOR INPUT and not while it is working". Captured from
 * tmux against CLI 2.1.234, that premise is FALSE. The mode line is drawn in
 * both states; only the parenthetical changes:
 *
 *     idle     ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
 *     working  ⏵⏵ auto mode on · 1 shell · ← for agents · ↓ to manage
 *
 * So in `bypass permissions` — which is what this fleet runs by default — a
 * session in the middle of a tool call matched "at rest". It would never be
 * restarted however wedged it got, and the apps showed it as "ready · idle"
 * while it was actively working. Both directions wrong, from one unverified
 * sentence about somebody else's TUI.
 *
 * WHAT THE PANE CAN ACTUALLY TELL US, having gone and looked: whether the CLI
 * is drawing at all. It cannot distinguish "working quietly" from "wedged" — a
 * frozen process keeps whatever it last painted, footer included — and no
 * regex over pane text ever will. That is a fact about the measurement, not a
 * gap in this pattern, and pretending otherwise produced both bugs.
 *
 * So the trigger is narrow on purpose: restart only when the pane shows none of
 * the CLI's chrome, which is as close to "it is not drawing" as this
 * measurement gets. Working, waiting and finished all keep their footer and are
 * all left alone — and of those three, left alone is right for every one.
 *
 * If this needs to fire more often the signal is process liveness, not more
 * clever reading of text. Written down in docs/sidecar.md rather than guessed
 * at again here.
 */
export const DRAWING_RE = /⏵⏵|shift\+tab to cycle|to manage\b|esc to interrupt/i;

/**
 * The CLI is READY FOR INPUT specifically — not merely alive.
 *
 * A narrower question than DRAWING_RE, with a different consumer. The restart
 * gate asks "is it wedged", and working and waiting are both "no". The app asks
 * "is this finished or is it busy", and those are opposite answers to somebody
 * deciding whether to look.
 *
 * The parenthetical is what separates them, verified against real captures:
 * `(shift+tab to cycle)` is drawn when the CLI is waiting for input and is
 * replaced by the running-shell hints while it works. It is the one part of
 * that line that means anything.
 */
export const READY_RE = /shift\+tab to cycle/i;

/**
 * The CLI is WORKING, said in its own words.
 *
 * From Claude Code 2.1.284 the parenthetical above is drawn in both states:
 * a session running a tool in bypass mode shows
 *
 *   ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents
 *
 * so READY_RE alone matched a session forty seconds into a build, and
 * fleet_await told its caller the pane was "sitting at a ready prompt — which
 * usually means it finished". What the working footer adds that the resting
 * one lacks is the interrupt hint, which is also what a person reads to know
 * the CLI is busy. (test/fixtures/claude-2.1.284-working-bypass.txt, captured
 * from a GitHub macOS runner through fleet_read_log.)
 */
export const WORKING_RE = /esc to interrupt/i;

/**
 * Whether a pane shows the CLI ready for input: the prompt's own chrome, and
 * not the hint it draws only while it works. One function rather than two
 * regexes at the call site, so the next CLI change is one edit.
 * @param {string} pane
 */
export function isReady(pane) {
  return READY_RE.test(pane) && !WORKING_RE.test(pane);
}

/**
 * How long we go on suppressing "finished" after starting a restart.
 *
 * The restart's own `/stop` is a status change like any other, and the watcher
 * reported it the way it reports every other one: "cc-brave-narwhal finished".
 * It had not finished. We stopped it, deliberately, one second earlier — and
 * telling somebody their session finished when we ended it ourselves is the
 * kind of small lie that costs the whole surface its credibility.
 *
 * Generous, because a resume can take most of a minute and the window only has
 * to outlive our own stop.
 */
const RESTART_QUIET_MS = 3 * 60_000;

/**
 * How many times a session may be restarted for idleness before we stop.
 *
 * Two, and the second one is the point: once covers the ordinary wedge, and a
 * session that goes straight back to idle after being restarted has a problem
 * a restart does not fix. Trying a third time only delays somebody finding
 * out.
 */
const DEFAULT_IDLE_RESTART_LIMIT = 2;

/**
 * How long a pane nothing can read must be still before the decision model is
 * asked about it (docs/decide.md). Longer than the two polls that make a
 * transition, shorter than any idle-restart window, so a dialog the matchers
 * cannot see is marked waiting before it can be restarted onto.
 */
export const DECIDE_AFTER_MS = 90_000;

/** How many pane hashes this host remembers having asked about. A restart forgets them; the coordinator's caps bound the re-ask. */
const DECIDE_HASHES_KEPT = 256;

/**
 * What a session the model read as waiting says. Fleet-authored and only
 * this: there is no prompt behind it, so no question, no options, no answer.
 */
export const MODEL_AWAITING_TEXT = 'is waiting for you; the fleet could not read what it is asking, open it to see';

/**
 * What a session says when its pane has been still for the idle window and
 * nothing here can read it: no matcher, no hook saying it is working, and the
 * decision model off or unsure. Fleet-authored, like MODEL_AWAITING_TEXT, and
 * for the same reason: there is no prompt behind it. "May", because this box
 * genuinely cannot tell a dialog it does not recognise from a wedge.
 *
 * @param {number} minutes
 */
export const stillUnreadText = (minutes) =>
  `may need your attention: nothing on its screen has changed for ${minutes} minutes and this box cannot tell whether it is asking something or stuck. Open it to see`;

export class SessionWatcher {
  /**
   * @param {{
   *   hub: import('./hub-client.js').HubClient,
   *   emit: (event: Record<string, any>) => void,
   *   intervalMs?: number,
   *   allowSessionText?: boolean,
   *   idleRestartMs?: number,
   *   idleRestartLimit?: number,
   *   decide?: ((ask: { name: string, hash: string, state: string }) => Promise<any>)|null,
   *   decideAfterMs?: number,
   *   logger?: typeof import('../../log.js').log,
   * }} opts
   */
  constructor({
    hub,
    emit,
    intervalMs = DEFAULT_INTERVAL_MS,
    allowSessionText = false,
    idleRestartMs = 0,
    idleRestartLimit = DEFAULT_IDLE_RESTART_LIMIT,
    // THE LAST-RESORT READER (docs/decide.md): asks the coordinator whether a
    // still pane nothing else can read is a person being asked something.
    // Null unless FLEETWRIGHT_DECIDE=1, and null is the old behaviour exactly.
    decide = null,
    decideAfterMs = DECIDE_AFTER_MS,
    logger,
  }) {
    this.decide = typeof decide === 'function' ? decide : null;
    this.decideAfterMs = decideAfterMs;
    /**
     * Pane hashes already asked about, oldest first. A still pane is asked
     * about once, whatever the answer, and the set is bounded so a long-lived
     * host does not grow it for ever. @type {Set<string>}
     */
    this.askedHashes = new Set();
    /**
     * Sessions the model read as waiting, and on which pane. The claim holds
     * only while the pane is that pane: the tick its hash changes, it goes,
     * because its evidence did. @type {Map<string, { hash: string, since: number }>}
     */
    this.modelAwaiting = new Map();
    /** The last prompt read per session, so health need not peek again. */
    this.prompts = new Map();
    /**
     * How long each session's pane has looked exactly the same.
     *
     * Free, because the pane is already being read every tick to find prompts
     * — this is one hash of text that is in hand. `{ hash, since }` per
     * session: when the hash changes the clock restarts, and `since` is the
     * moment it last stopped changing.
     *
     * IDLE IS NOT THE SAME AS DONE. A session waiting at a prompt has a still
     * pane and is the most active thing in the fleet: somebody has to answer
     * it. Anything acting on idleness has to exclude those, which is why the
     * prompt is tracked in the same pass.
     * @type {Map<string, { hash: string, since: number, atRest?: boolean }>}
     */
    this.idle = new Map();
    /**
     * How many times each session has been restarted for going idle, and when
     * the last one was.
     *
     * The cap is the whole reason this map exists. A session that is idle
     * because it is genuinely broken comes back and is idle again, and a
     * restarter with no memory would sit in that loop indefinitely — burning
     * a slot, and, worse, doing it silently.
     *
     * `at` is what makes the count clearable without clearing it instantly. A
     * restart ALWAYS moves the pane — that is what stopping and resuming does
     * — so "the pane changed" cannot on its own mean the restart worked, or
     * the budget resets one tick after every attempt and the cap never binds.
     * Recovery is the pane moving a full idle window LATER, which is the same
     * thing as the session having run that long without needing another one.
     * @type {Map<string, { count: number, at: number }>}
     */
    this.restarts = new Map();
    /**
     * Sessions we are stopping on purpose right now, and when we started.
     * See RESTART_QUIET_MS — this exists so our own `/stop` does not get
     * announced as the session finishing.
     * @type {Map<string, number>}
     */
    this.restarting = new Map();
    this.idleRestartMs = idleRestartMs;
    this.idleRestartLimit = idleRestartLimit;
    this.hub = hub;
    this.emit = emit;
    // Whether a prompt that quotes the session — a path, a command line — may
    // travel. Default off, and the default is the interesting part: the fuller
    // form goes to a lock screen, through Apple's and Google's servers, for a
    // fleet that may not belong to the person holding the phone.
    //
    // It costs less than it sounds. The question is always ours, because
    // prompt.js writes it; what this gates is the option LABELS on the two
    // kinds that can name a command. A resume prompt — the common one — is
    // unaffected either way.
    this.allowSessionText = allowSessionText;
    this.intervalMs = intervalMs;
    this.log = logger || { debug() {}, info() {}, warn() {}, error() {} };
    /**
     * What each session looked like last time. The whole point of the watcher
     * is the difference between this and now.
     * `ready` is whether the pane showed the CLI's own prompt; `worked` is
     * whether it has been seen doing anything else since it last did. The
     * two together are what makes "back at its prompt" a transition rather
     * than a state: a session parked at the prompt is one event when it
     * arrives there, not one every tick until somebody looks.
     * `awaitingSince` is when it started waiting on a person, kept for as long
     * as it goes on waiting — see awaitingSince() for why it is a floor.
     * @type {Map<string, { status: string, awaiting: boolean, rcUrl: string|null, ready?: boolean, worked?: boolean, readyAt?: number|null, awaitingSince?: number|null, engineAt?: number }>}
     */
    this.seen = new Map();
    // When the last attempt to sign each member's engine in on this box
    // ended, as of the last look, and whether there has been a look at all
    // (#signins).
    /** @type {Map<string, number>} */
    this.signins = new Map();
    this.signinsSeen = false;
    // Each session's last notice of a site refused, by when it was made
    // (#blocked), and whether the hub's list has been read once yet.
    /** @type {Map<string, number>} */
    this.blockedAt = new Map();
    this.blockedSeen = false;
    // Which of the hub's message events have been said already, by key
    // (#messages), and whether its list has been read once yet.
    /** @type {Set<string>} */
    this.messagesSaid = new Set();
    this.messagesSeen = false;
    // What each session's checkpoints were last said to be failing for, when
    // its last pass was, and how many passes in a row have failed
    // (#checkpoints).
    /** @type {Map<string, { told: string|null, at: number|null, fails: number }>} */
    this.checkpoints = new Map();
    /** @type {any} */
    this.timer = null;
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    // Prime first, so the sessions already running when the sidecar starts do
    // not all announce themselves as brand new. A restart is not news.
    void this.tick({ quiet: true }).then(() => {
      this.timer = setInterval(() => void this.tick(), this.intervalMs);
      this.timer.unref?.();
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  /**
   * One pass. Exposed so a test can drive it without waiting on a timer.
   * @param {{ quiet?: boolean }} [opts] quiet primes the state without emitting
   */
  async tick({ quiet = false } = {}) {
    /** @type {any} */
    let state;
    try {
      state = await this.hub.state();
    } catch {
      // The hub being down is already reported through health. It is not an
      // event, and it must not clear what we know about sessions — otherwise
      // every session "starts" again when it comes back.
      return;
    }

    this.#signins(quiet, state.engineSignins);
    this.#blocked(quiet, state.egressBlocked);
    this.#messages(quiet, state.messageEvents);
    this.#checkpoints(quiet, state.sessions);

    const sessions = Array.isArray(state.sessions) ? state.sessions : [];
    const live = new Set();

    for (const session of sessions) {
      if (!session || typeof session.name !== 'string') continue;
      const name = session.name;
      live.add(name);
      const before = this.seen.get(name);
      const running = session.status === 'running';

      // Only a running session has a pane worth reading, and only a running
      // session can be waiting for anybody.
      let awaiting = false;
      // THREE QUESTIONS, NOT ONE, and collapsing any pair has produced a bug:
      //   awaiting — a dialog is blocking it and a person must answer
      //   drawing  — the CLI is painting its own chrome, so it is not wedged
      //   ready    — it is waiting for input specifically, rather than working
      let atRest = false;
      let ready = false;
      // Whether `awaiting` came from the decision model rather than a regex or
      // a hook, which changes only what the event says (#awaiting).
      let readByModel = false;
      // Whether `awaiting` is this watcher's own caution: a pane nothing could
      // read, still for the idle window, with no hook saying the CLI is
      // working (#stillUnread). Changes only what the event says.
      let unread = false;
      /** @type {any} */
      let prompt = null;
      let rcUrl = session.rcUrl ?? null;
      if (!running) this.prompts.delete(name);
      // WHAT THE CLI SAID, when it said anything. A running session carries
      // its last lifecycle hook on the record (src/core/activity.js), and
      // where one exists it answers the two questions a regex over the pane
      // could only guess at: working or ready, and waiting on a person. The
      // pane still decides `drawing` (the restart gate is about the process
      // painting, which no hook reports) and still catches the resume dialog,
      // which appears before any hook can fire. A session with no record — an
      // older image, or nothing said yet in this life — is read exactly as
      // before.
      const activity = running && session.activity && typeof session.activity.phase === 'string' ? session.activity : null;
      if (running) {
        const pane = await this.hub.peek(name).catch(() => null);
        if (pane) {
          this.#noteIdle(name, pane);
          awaiting = AWAITING_RE.test(pane) || activity?.phase === 'awaiting';
          atRest = DRAWING_RE.test(pane);
          ready = activity ? activity.phase === 'ready' : isReady(pane);
          // Kept beside the clock so health can report WHY a pane is still
          // without reading it a second time. "Still" is not one fact: a
          // finished session and a wedged one look identical on a timer and
          // are opposites to a person.
          const entry = this.idle.get(name);
          if (entry) entry.atRest = ready;
          // The pane is read either way. Reading the QUESTION out of it costs
          // one more pass over text already in hand, and is the difference
          // between a notification that says "resumed (summary)" and one that
          // says what is being asked.
          prompt = readPrompt(pane);
          if (!awaiting && prompt === null) readByModel = this.#modelSaysWaiting(name, pane, activity);
          awaiting = awaiting || readByModel;
          // STILL, UNREAD, AND NOT SAID TO BE WORKING. A dialog the patterns
          // miss looks exactly like a wedge from here: a pane that does not
          // change. The last time the trust dialog's wording moved, the
          // watcher stopped seeing it, called the session idle after an hour
          // and restarted it onto the same question (prompt.js). So a pane
          // this box cannot read is not called idle: once it has been still
          // for the idle window, it is WAITING, with a sentence that says the
          // box cannot tell what for, and #maybeRestartIdle leaves it alone.
          // Only a hook saying `working` — the CLI's own word that it is
          // mid-turn, with a frozen screen — is evidence of a wedge; that is
          // the one case the restart below keeps.
          if (!awaiting && prompt === null && !atRest && !ready && activity?.phase !== 'working' && this.#stillUnread(name)) {
            awaiting = true;
            unread = true;
          }
          rcUrl = extractRcUrl(pane) ?? rcUrl;
          // Kept so health can report what a session is ASKING without a
          // second peek per session per tick. The watcher is already the one
          // process reading every pane on an interval; anything else wanting
          // that text should take it from here rather than reading again.
          this.prompts.set(name, prompt);
          if (!before?.rcUrl && isRemoteControlOnline(pane) && rcUrl) {
            this.#fire(quiet, { event: 'session.rc-online', name, url: rcUrl });
          }
        }
      }

      // WHEN IT LAST CAME BACK TO ITS PROMPT, kept so a status reply can say
      // so and fleet_await can return on it. Carried forward tick to tick,
      // and cleared when the session (re)starts: a "back at its prompt" from
      // a session's previous life would otherwise answer a wait on its next.
      let readyAt = before && before.status === 'running' && running ? (before.readyAt ?? null) : null;
      if (!before) {
        // New to us. On a restart everything is new, which is why the first
        // pass is quiet.
        if (session.status === 'error') this.#fire(quiet, { event: 'session.error', name, text: session.detail });
        else if (awaiting) this.#fire(quiet, this.#awaiting(name, session, prompt, readByModel, unread));
      } else {
        if (before.status === 'running' && !running) {
          // NOT WHEN WE STOPPED IT. A restart's own `/stop` is a status change
          // like any other, and this reported it the way it reports every
          // other one — "cc-brave-narwhal finished", one second after we ended
          // it ourselves. An error still gets through: that is a fact about
          // the session rather than about our own action.
          const ours = this.#restartingRecently(name);
          if (!ours || session.status === 'error') {
            this.#fire(quiet, {
              event: session.status === 'error' ? 'session.error' : 'session.ended',
              name,
              text: session.detail,
              // WHICH TASK it was work on, so the coordinator ends that
              // task's lock on this box's word (docs/tasks.md).
              ...taskOf(session),
            });
          }
        }
        // The transition, not the state — a session parked at a prompt is one
        // notification, not one every twenty seconds until somebody answers.
        if (!before.awaiting && awaiting) {
          this.#fire(quiet, this.#awaiting(name, session, prompt, readByModel, unread));
        }
        // BACK AT ITS PROMPT, after having been away from it. This is the
        // "done" both beta testers ranked daily: a session handed a job
        // finishes it and, until now, looked exactly like one that had
        // never started — `fleet_await` can wait for an ending, and a
        // finished session does not end. Only after it was seen WORKING,
        // so a fresh session sitting at its prompt before anybody types is
        // not announced as having finished nothing, and only once per
        // return: the flag below is cleared the moment it fires.
        //
        // `profile` rides along by name, never by content, and `tasked` as
        // a flag for a session handed its job in words, so the
        // coordinator can decide whose "done" is worth a phone buzzing —
        // a job somebody handed over is; a turn in a conversation they are
        // driving by hand is not.
        // NOT WHILE IT IS BEING HANDED TO ITS NEXT ENGINE (docs/engines.md):
        // an engine that stopped at its limit is at its prompt for the
        // moment it takes the hub to start the next one, and that is not
        // the session coming back.
        if (running && ready && !awaiting && before.worked && !before.ready && !session.handingOn) {
          this.#fire(quiet, {
            event: 'session.ready',
            name,
            text: 'is back at its prompt',
            ...(session.profile ? { profile: String(session.profile) } : {}),
            ...(session.tasked === true ? { tasked: true } : {}),
            // A SESSION ON A TASK brings back what it wrote down
            // (docs/tasks.md, "The result packet"). Read now, once, on the
            // tick it came back. No file is no result: the event goes with
            // the task's id alone, and nothing is made up from the pane.
            ...taskOf(session),
            ...(taskOf(session).taskId && !quiet ? await this.#result(name) : {}),
            // HOW ITS TURN ENDED, when an engine said (TurnEnded): a session
            // that stopped at a limit with nothing to hand on to is back at
            // its prompt too, and this is what tells the two apart.
            ...turnOf(session),
          });
          readyAt = Date.now();
        }
      }

      // ON ANOTHER ENGINE THAN LAST TIME (docs/engines.md, "At a limit"): the
      // hub handed the session from one of its member's engines to the next.
      // Said once, when the record's place in the list moves.
      const engineAt = Number.isInteger(session.engineAt) ? session.engineAt : 0;
      if (before && Number.isInteger(before.engineAt) && engineAt !== before.engineAt && Array.isArray(session.engines)) {
        const from = String(session.engines[Number(before.engineAt)]?.engine ?? '');
        const to = String(session.engines[engineAt]?.engine ?? '');
        if (Object.hasOwn(ENGINES, from) && Object.hasOwn(ENGINES, to)) {
          const last = Array.isArray(session.engineLog) ? session.engineLog[session.engineLog.length - 1] : null;
          const reason = last?.from === from ? String(last.reason) : session.turn?.engine === from ? String(session.turn.reason) : '';
          this.#fire(quiet, { event: 'session.engine', name, text: `moved from ${from} to ${to}`, from, to, ...(reason ? { reason } : {}), ...taskOf(session) });
        }
      }

      // AUTO-RESTART, last, and only for a session that is running, not
      // asking anything, and has been frozen longer than the threshold. Each
      // of those three is load-bearing — see #maybeRestartIdle.
      // A PANE THE CLI IS STILL PAINTING IS NOT A WEDGED ONE, whether it is
      // waiting, working or finished. All three exclusions are the same shape:
      // a still pane is not evidence of a problem when there is a perfectly
      // good reason for it to be still, and there usually is.
      // AND ONLY ON THE CLI'S OWN WORD THAT IT IS WORKING. A still pane with
      // no hook record, or one whose last hook said ready, is CANNOT TELL — a
      // dialog nothing here recognises, an image older than the hooks — and
      // cannot-tell is reported as waiting (above), never restarted onto.
      // AND ONLY A SESSION THAT COMES BACK. The restart is a stop and a
      // resume, and a resume is Claude Code's own conversation by its id. A
      // pane on another engine has no conversation to resume
      // (docs/engines.md), and neither has one whose id was never recorded,
      // so the stop was the end of it: after an hour with a still pane, which
      // is what an engine waiting out its provider's rate limit looks like,
      // the session was stopped and the resume refused.
      if (running && !awaiting && !atRest && activity?.phase === 'working' && comesBack(session)) await this.#maybeRestartIdle(name, quiet);

      // `worked` is set by any tick that finds a running session away from
      // its prompt and not waiting on a person, and cleared by the tick that
      // finds it back — which is the tick that fires.
      const worked = running && !ready && !awaiting ? true : ready ? false : (before?.worked ?? false);
      // SINCE WHEN IT HAS NEEDED A PERSON. The earlier of two witnesses: the
      // hook's own moment, when the CLI said a dialog went up (the record's
      // `phases`, src/core/activity.js), and the first tick this watcher saw
      // it waiting, which is all there is for the resume dialog and for an
      // image older than the hooks. Kept while it goes on waiting and dropped
      // the tick it stops, so an answered question does not lend its start to
      // the next one.
      let awaitingSince = null;
      if (running && awaiting) {
        const told = activity?.phase === 'awaiting' && session.phases?.current === 'awaiting' ? Number(session.phases.currentSince) : NaN;
        const seen = before?.awaiting && before.awaitingSince ? before.awaitingSince : Date.now();
        awaitingSince = Number.isFinite(told) && told > 0 ? Math.min(told, seen) : seen;
      }
      this.seen.set(name, { status: session.status, awaiting, rcUrl, ready: running && ready, worked, readyAt, awaitingSince, engineAt });
    }

    // A session the hub has forgotten is gone; keeping it would mean it fires
    // "ended" again if the name is ever reused.
    for (const name of [...this.seen.keys()]) if (!live.has(name)) this.seen.delete(name);
    for (const name of [...this.idle.keys()]) if (!live.has(name)) this.idle.delete(name);
    for (const name of [...this.restarts.keys()]) if (!live.has(name)) this.restarts.delete(name);
    for (const name of [...this.restarting.keys()]) if (!live.has(name)) this.restarting.delete(name);
    for (const name of [...this.modelAwaiting.keys()]) if (!live.has(name)) this.modelAwaiting.delete(name);
  }

  /**
   * Whether the decision model has said this pane is a person being asked
   * something, and if it has not been asked yet and every condition holds,
   * ask it now (docs/decide-design.md, section A). Called only when no regex
   * and no hook says waiting and readPrompt read nothing.
   *
   * WHAT IT MAY DO IS ONE THING: make `awaiting` true for this exact pane, as
   * if AWAITING_RE had matched with no question read. It never sets ready,
   * never clears a waiting a regex or hook set, never writes a prompt, and a
   * hook that says ready or awaiting about this pane always wins over it.
   *
   * THE ASK IS NOT AWAITED. It takes up to ten seconds, the tick does not wait
   * for it, and its answer is read on a later tick, which is when the
   * transition fires, once. Anything but a confident yes leaves the pane what
   * it was: unrecognised, which is cannot tell.
   *
   * @param {string} name @param {string} pane @param {any} activity
   * @returns {boolean}
   */
  #modelSaysWaiting(name, pane, activity) {
    const entry = this.idle.get(name);
    if (!entry) return false;
    const claim = this.modelAwaiting.get(name);
    if (claim && claim.hash !== entry.hash) this.modelAwaiting.delete(name);
    // HOOKS WIN. entry.since is when this tick first saw the bytes, which is
    // after the Stop hook that produced them, so a hook stamped up to one
    // watcher interval before that is still about this pane. An older ready
    // or awaiting is about a pane that has since changed. A later working
    // hook replaces the phase, and that pane may be asked about.
    const hookAt = Number(activity?.at);
    const hookAboutThisPane = (activity?.phase === 'awaiting' || activity?.phase === 'ready')
      && Number.isFinite(hookAt) && hookAt >= entry.since - this.intervalMs;
    if (hookAboutThisPane) return false;
    if (this.modelAwaiting.get(name)?.hash === entry.hash) return true;
    const hash = entry.hash;
    // PER SESSION. The fingerprint is of the unmasked pane, and two sessions
    // can show the same one. Keying the fleet's memory by the fingerprint
    // alone meant the second was never asked.
    const askedKey = `${name}\n${hash}`;
    if (!this.decide || Date.now() - entry.since < this.decideAfterMs || this.askedHashes.has(askedKey)) return false;
    this.askedHashes.add(askedKey);
    while (this.askedHashes.size > DECIDE_HASHES_KEPT) this.askedHashes.delete(/** @type {string} */ (this.askedHashes.values().next().value));
    // MASKED HERE AND ONLY HERE: this is the one line where pane text leaves
    // the box, and it leaves as src/core/mask-pane.js allows.
    const state = maskPane(pane);
    void Promise.resolve()
      .then(() => /** @type {Function} */ (this.decide)({ name, hash, state }))
      .then((a) => {
        if (a?.ok === true && a.asked === true && typeof a.p === 'number' && a.p >= DECIDE_P_AWAITING && this.idle.get(name)?.hash === hash) {
          this.modelAwaiting.set(name, { hash, since: Date.now() });
          // The kind is evidence for DIALOGS, and the journal is where it goes.
          this.log.info(`watcher: ${name} read as waiting by the decision model (p ${a.p}${a.dialog ? `; looks like ${a.dialog}, confidence ${a.confidence}` : ''})`);
        } else if (a?.ok === false && String(a.why ?? '').startsWith('refused:')) {
          this.log.warn(`watcher: the coordinator refused this host's masked pane (${a.why}); the mask let something through`);
        }
      })
      .catch(() => { /* a failed ask is nothing, which is what the pane already was */ });
    return false;
  }

  /**
   * Has this pane been still for the idle window? The same clock the restart
   * reads, so a pane that would have been restarted is instead said to be
   * waiting at the moment it would have been. Off when idle restart is off:
   * an operator who turned off the fleet's judgement of stillness turned off
   * both halves of it.
   *
   * @param {string} name
   */
  #stillUnread(name) {
    if (!this.idleRestartMs) return false;
    const since = this.idle.get(name)?.since;
    return since !== undefined && Date.now() - since >= this.idleRestartMs;
  }

  /**
   * Restart a session whose pane has stopped moving.
   *
   * "Auto restart sessions that are idle." The useful case is a session that
   * wedged overnight — the agent stopped, or the CLI lost its connection —
   * where the fix is mechanical and nobody was awake to do it.
   *
   * THREE THINGS IT MUST NOT DO, and each one is a condition somewhere:
   *
   *  - **Never a session at a prompt.** A pane waiting for an answer is
   *    perfectly still and is the most active thing in the fleet: somebody has
   *    to answer it. Restarting would throw the question away, and the person
   *    who was about to answer it would never learn why. Excluded by the
   *    caller, which has `awaiting` in hand from the same pane read.
   *  - **Never forever.** A session that is idle because it is broken comes
   *    back broken. The count is cleared only when the pane actually moves, so
   *    the limit counts restarts THAT DID NOT WORK rather than restarts.
   *  - **Never silently.** Both the restart and giving up are events, because
   *    a fleet that quietly restarts things is one nobody can debug — and the
   *    session's conversation history will not explain a gap it did not cause.
   *
   * Stop then resume, rather than anything cleverer: resume is the path that
   * keeps the conversation, and it is the same one a person would use. Its
   * volumes survive, so the credential is re-seeded on the way back up too.
   *
   * @param {string} name @param {boolean} quiet
   */
  async #maybeRestartIdle(name, quiet) {
    if (!this.idleRestartMs) return; // off, which is a supported answer
    const since = this.idle.get(name)?.since;
    if (!since || Date.now() - since < this.idleRestartMs) return;

    const already = this.restarts.get(name)?.count ?? 0;
    if (already >= this.idleRestartLimit) return; // said once, below, when it hit the cap

    const minutes = Math.round((Date.now() - since) / 60_000);
    this.restarts.set(name, { count: already + 1, at: Date.now() });
    // Restart the clock BEFORE the work, not after. Stopping and resuming
    // takes tens of seconds, and a tick landing in the middle of it would read
    // the same frozen pane and start a second restart of the same session.
    // The hash is kept as it was: the next read is expected to differ, and it
    // differing proves nothing on its own — see this.restarts.
    this.idle.set(name, { hash: this.idle.get(name)?.hash ?? '', since: Date.now() });

    // Marked before the stop, so our own stop is not announced as the session
    // finishing on whichever tick observes it.
    this.restarting.set(name, Date.now());
    let ok = false;
    try {
      await this.hub.command(`/stop ${name}`);
      const resumed = await this.hub.command(`/resume ${name} summary`);
      ok = /** @type {any} */ (resumed)?.ok !== false;
      this.log.info(`watcher: ${name} was idle ${minutes}m — restarted (attempt ${already + 1})`);
    } catch (e) {
      // A failed restart is not a reason to keep trying every tick — the
      // attempt is already counted above, deliberately before the work.
      this.log.warn(`watcher: could not restart ${name}: ${/** @type {Error} */ (e).message}`);
    }

    // ONE MESSAGE, NOT TWO. These used to be separate events, so hitting the
    // cap sent "Restarted after 60 minutes with nothing happening" AND
    // "Restarted 2 times and it went straight back to idle" — arriving
    // together, the second contradicting the tone of the first, for one
    // decision. An interruption costs far more than the time it takes to read;
    // spending two on one event is spending one of them against the person.
    const last = already + 1 >= this.idleRestartLimit;
    this.#fire(quiet, {
      event: last ? 'session.stuck' : 'session.restarted',
      name,
      text: !ok
        ? `Tried to restart it after ${minutes} minutes idle and the resume did not take.`
        : last
          // Says what happens next, which is nothing. A message that only
          // reports a failure leaves somebody waiting for a retry that is not
          // coming.
          ? `Restarted it ${already + 1} times and it went straight back to idle. Not trying again — `
            + 'something is wrong that a restart does not fix.'
          : `Restarted after ${minutes} minutes with nothing happening. The conversation was kept.`,
    });
  }

  /**
   * Did we stop this session ourselves a moment ago?
   *
   * @param {string} name
   */
  #restartingRecently(name) {
    const at = this.restarting.get(name);
    if (at === undefined) return false;
    if (Date.now() - at > RESTART_QUIET_MS) {
      this.restarting.delete(name);
      return false;
    }
    return true;
  }

  /**
   * Track whether this pane is still moving.
   *
   * A cheap non-cryptographic hash, because the question is "did these bytes
   * change" and nothing here is deciding anything about a secret. The last
   * lines are what a working session churns, so the whole visible pane is
   * hashed rather than a tail — a spinner at the bottom of an otherwise static
   * screen is still work happening.
   *
   * @param {string} name @param {string} pane
   */
  #noteIdle(name, pane) {
    let h = 5381;
    for (let i = 0; i < pane.length; i++) h = ((h * 33) ^ pane.charCodeAt(i)) >>> 0;
    const hash = String(h);
    const before = this.idle.get(name);
    if (before && before.hash === hash) return;
    this.idle.set(name, { hash, since: Date.now(), atRest: this.idle.get(name)?.atRest ?? false });
    // RECOVERED, and only then. A restart always moves the pane, so "it moved"
    // cannot mean "the restart worked" — that reset would fire one tick after
    // every attempt and the cap would never bind. What does mean it: the pane
    // still moving a full idle window after the last restart, which is the
    // same thing as the session having run that long without needing another.
    //
    // The limit then counts restarts that did not help, which is the number
    // worth capping. A long-lived session that wedges once a week is not the
    // same problem as one that wedges every time it comes up.
    const restarted = this.restarts.get(name);
    if (restarted && this.idleRestartMs && Date.now() - restarted.at >= this.idleRestartMs) {
      this.restarts.delete(name);
    }
  }

  /**
   * When this session's pane last changed, or null if it is not being watched.
   * @param {string} name
   */
  idleSince(name) {
    return this.idle.get(name)?.since ?? null;
  }

  /**
   * Is this session's pane READY FOR INPUT — finished, or between things?
   *
   * Narrower than the restart gate on purpose, and the two were briefly one
   * value: a working session is not wedged (do not restart) and is also not
   * ready (do not call it idle). One boolean could not say both, and the
   * version that tried told the apps a session running a build was "ready".
   *
   * The difference between "done" and "stuck", which a timer cannot see. The
   * app showed "quiet for 3h" for both, which is true of each and useful about
   * neither: the whole question somebody opens the app to ask is which one it
   * is.
   *
   * @param {string} name
   */
  atRest(name) {
    return this.idle.get(name)?.atRest ?? false;
  }

  /**
   * When this session last came back to its prompt after working, as epoch
   * milliseconds, or null if it has not in this run of the session.
   *
   * THE FACT fleet_await NEEDS. "At its prompt" alone cannot say whether a
   * session finished a job or never started one; "at its prompt, and it came
   * back there after this start" can. Both clocks are this box's, so the
   * comparison against the record's createdAt is sound.
   *
   * @param {string} name
   */
  readyAt(name) {
    return this.seen.get(name)?.readyAt ?? null;
  }

  /**
   * Since when this session has been blocked on a person, as epoch
   * milliseconds, or null when it is not.
   *
   * THE THIRD QUESTION the telemetry row asked — is it blocked on a person,
   * and since when — and the one this process could already half answer: it
   * raised `session.awaiting-input` on the transition and then kept the
   * moment to itself, so a phone could say "waiting for you" and never for
   * how long, and fleet_await read a key nothing sent.
   *
   * A FLOOR, NOT A STOPWATCH. Where the hook said when, that is exact; where
   * only the pane did, it is the first tick that saw it, up to an interval
   * late, and a watcher that restarted begins again at its first tick. Every
   * reader says "at least" or rounds coarsely enough not to care.
   *
   * @param {string} name
   */
  awaitingSince(name) {
    return this.seen.get(name)?.awaitingSince ?? null;
  }

  /** @param {boolean} quiet @param {Record<string, any>} event */
  /**
   * The prompt this session was last seen showing, or null.
   *
   * Exposed so health can report what a session is ASKING without a second
   * peek per session per tick — this watcher is already the one process
   * reading every pane on an interval.
   *
   * @param {string} name
   */
  promptFor(name) {
    return this.prompts.get(name) ?? null;
  }

  /**
   * The event for "this one needs you".
   *
   * It used to be `{event, name, text: firstPrompt(session)}`, and
   * firstPrompt returns `session.detail` — the registry's last lifecycle
   * string. So the notification said "resumed (summary)" or "/new (safe)". The
   * one event whose entire job is to tell you what a session wants was the one
   * event that could not.
   *
   * @param {string} name
   * @param {any} session
   * @param {any} prompt
   * @param {boolean} [readByModel]  the decision model said so, not a regex or a hook
   * @param {boolean} [unread]  nothing said so; the pane has been still for the idle window and cannot be read
   */
  #awaiting(name, session, prompt, readByModel = false, unread = false) {
    if (!prompt) {
      // Recognised as waiting, not recognised as a question. Honest about it,
      // and more so when it was a model that recognised it, or nothing at
      // all: no question, no options, nothing to answer from a phone.
      const text = unread
        ? stillUnreadText(Math.max(1, Math.round((Date.now() - (this.idle.get(name)?.since ?? Date.now())) / 60_000)))
        : readByModel ? MODEL_AWAITING_TEXT : firstPrompt(session);
      return { event: 'session.awaiting-input', name, text };
    }
    const shown = describePrompt(prompt, this.allowSessionText);
    return {
      event: 'session.awaiting-input',
      name,
      text: shown.question,
      prompt: {
        id: promptId(name, prompt),
        kind: prompt.kind,
        question: shown.question,
        options: shown.options,
        // WHICH OF OUR OWN ANSWERS THIS PANE IS OFFERING, resolved here rather
        // than downstream. `shown.options` may be empty — that is what
        // FLEETWRIGHT_PROMPT_TEXT decides — and these are resolved from the
        // REAL labels, which never leave the box. A slot and a digit do.
        actions: answerActions(prompt),
      },
    };
  }

  /**
   * What a task's session wrote in RESULT.md at the top of its workspace:
   * the first MAX_RESULT bytes, and whether there were more. Read through
   * the hub's own `/readfile`, which confines the path to the session's
   * workspace and refuses a binary or an outsized file. Whatever stops it
   * being read, a missing file included, is no result.
   *
   * @param {string} name
   * @returns {Promise<{ result?: { text: string, truncated: boolean } }>}
   */
  async #result(name) {
    try {
      const r = await this.hub.command(`/readfile ${name} ${RESULT_FILE}`);
      if (r?.ok !== true || typeof r.text !== 'string' || !r.text.trim()) return {};
      const kept = firstBytes(r.text, MAX_RESULT);
      return { result: { text: kept.text, truncated: kept.cut } };
    } catch (e) {
      this.log.warn(`watcher: could not read ${name}'s ${RESULT_FILE}: ${/** @type {Error} */ (e).message}`);
      return {};
    }
  }

  /**
   * An engine sign-in on this box that ended since the last look
   * (docs/engines.md, "Signing in on the machine"): an attempt that was
   * approved, ran out, failed, was cancelled or was lost to a restart, a
   * sign out, or a sign-in a session found no longer works.
   *
   * ON A CHANGE, like everything here: the hub says how the last one for
   * each member and engine ended and when, and it is news the first time
   * that moment is seen. What is already there when this watcher first
   * looks is not: a restart of the sidecar is not a sign-in ending.
   *
   * WHAT IS SAID IS A MEMBER'S ID, AN ENGINE, A STATE AND A TIME. Never the
   * page or the code, which the hub does not put in its state, nor who
   * asked, nor a word the engine said.
   *
   * @param {boolean} quiet @param {unknown} list  the hub's `engineSignins`
   */
  #signins(quiet, list) {
    // A hub from before sign-ins says nothing, and nothing is then known.
    if (!Array.isArray(list)) return;
    const first = !this.signinsSeen;
    this.signinsSeen = true;
    for (const e of list.slice(0, 400)) {
      // A PERSON'S OWN SIGN-IN (v25, `owner: 'person.<tag>'`) IS NOT SAID AS
      // AN EVENT YET: the coordinator places `engine.signin` by its member,
      // and an event for a person needs a shape of its own, which waits for
      // a later round. That person sees how it ended in the health frame's
      // `engineSignins`, which carries their entry. Left out here by having
      // no member.
      if (!e || typeof e.member !== 'string' || !MEMBER_ID_RE.test(e.member) || !SIGNIN_ENGINES.includes(e.engine)) continue;
      if (!SIGNIN_OUTCOMES.includes(e.state) || !Number.isFinite(e.at)) continue;
      const key = `${e.member}/${e.engine}`;
      const before = this.signins.get(key);
      this.signins.set(key, e.at);
      if (first || before === e.at) continue;
      this.#fire(quiet, { event: 'engine.signin', member: e.member, engine: e.engine, state: e.state, at: e.at });
    }
  }

  /**
   * The sessions the hub says were refused a site their list does not hold
   * (protocol 31, egress-seen.js), each said once when its notice is new:
   * the session, the site, its kind and how many others. What is already
   * there when this watcher first looks is not said: a restart is not news.
   *
   * THE SITE RIDES BESIDE THE EVENT, NEVER IN ITS TEXT. The coordinator puts
   * the event in the feed in its own words and the site only in a push to
   * the session's own person, sealed to their phone; the sidecar sends none
   * to a coordinator from before that (sidecar.js emitEvent).
   *
   * @param {boolean} quiet @param {unknown} list  the hub's `egressBlocked`
   */
  #blocked(quiet, list) {
    if (!Array.isArray(list)) return;
    const first = !this.blockedSeen;
    this.blockedSeen = true;
    for (const b of list.slice(0, 200)) {
      if (!b || typeof b.name !== 'string' || typeof b.site !== 'string' || (b.kind !== 'https' && b.kind !== 'http') || !Number.isFinite(b.at)) continue;
      const before = this.blockedAt.get(b.name);
      this.blockedAt.set(b.name, b.at);
      if (first || before === b.at) continue;
      // REFUSED FOR THIS MACHINE'S OWN NETWORK (protocol 33), not the list:
      // said as that, and `siteWhy` beside the site for the coordinator.
      const lan = b.why === 'lan';
      this.#fire(quiet, {
        event: 'session.egress-blocked', name: b.name, site: b.site, siteKind: b.kind,
        ...(lan ? { siteWhy: 'lan' } : {}),
        ...(Number.isSafeInteger(b.more) && b.more > 0 ? { more: b.more } : {}),
        text: lan ? 'was refused a site on this machine’s own network, which its sessions may not reach' : 'was refused a site that is not on the list of sites it may reach',
      });
    }
  }

  /**
   * What became of each message sent to a session here (`send`, protocol
   * 34; the hub's `messageEvents`, core/messages.js), each said once: that
   * it waits and where in line, that it was typed and how that is known, or
   * that it was dropped and why. With who sent it and how many bytes.
   *
   * THE FIELDS AND NO SENTENCE. The coordinator writes what the feed says
   * from these, each held to its shape there (core.js messageEventText), so
   * this box contributes a count, an address and a word; and it has no words
   * of the message to contribute, because the hub's list has none.
   *
   * WHAT IS ALREADY THERE WHEN THIS WATCHER FIRST LOOKS IS NOT SAID, with
   * one exception: a restart is not news, but a message DROPPED in the last
   * two minutes is. A machine that restarts takes this process down with the
   * hub, and "your message was lost in the restart" is the one of these
   * events somebody is waiting to hear.
   *
   * @param {boolean} quiet @param {unknown} list
   */
  #messages(quiet, list) {
    if (!Array.isArray(list)) return;
    const first = !this.messagesSeen;
    this.messagesSeen = true;
    const now = Date.now();
    for (const e of list.slice(-200)) {
      if (!e || typeof e.key !== 'string' || typeof e.name !== 'string' || !['queued', 'delivered', 'dropped'].includes(e.kind)) continue;
      if (this.messagesSaid.has(e.key)) continue;
      this.messagesSaid.add(e.key);
      if (first && !(e.kind === 'dropped' && Number.isFinite(e.at) && now - e.at < 120_000)) continue;
      // Said even on the quiet first pass: that pass is quiet so a restart
      // does not announce what was already there, and this is the one thing
      // the restart itself did.
      this.#fire(first ? false : quiet, {
        event: `session.message-${e.kind}`,
        name: e.name,
        // WHICH MESSAGE (protocol 36), the id the reply to `send` carried,
        // held to an id's shape (sidecar.js messageIdOf).
        ...(typeof e.messageId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(e.messageId) ? { messageId: e.messageId } : {}),
        by: typeof e.by === 'string' ? e.by.slice(0, 260) : null,
        bytes: Number.isSafeInteger(e.bytes) ? e.bytes : null,
        ...(e.kind === 'queued' && Number.isSafeInteger(e.position) ? { position: e.position } : {}),
        ...(e.kind === 'delivered' ? { waitedMs: Number.isSafeInteger(e.waitedMs) ? e.waitedMs : 0, interrupted: e.interrupted === true, confirmed: e.confirmed } : {}),
        ...(e.kind === 'dropped' ? { why: e.why } : {}),
      });
    }
    // As many as the hub keeps, and no more: a key it has let go of will not
    // come back to be said twice.
    if (this.messagesSaid.size > 400) this.messagesSaid = new Set([...this.messagesSaid].slice(-200));
  }

  /**
   * A session whose checkpoints stopped being pushed (protocol 35,
   * src/core/checkpoint.js), SAID ONCE WHEN IT BEGINS and never once a pass:
   * a session checkpointing every five minutes into a repository that went
   * public would otherwise buzz its person twelve times an hour, and the one
   * notification that matters would be switched off with the rest.
   *
   * WHEN. A reason nothing will change without a person (a public
   * repository, a branch holding somebody else's commits: CHECKPOINT_WHY's
   * `act`) is said on the first pass that finds it. One that can pass by
   * itself (GitHub unreachable) is said on the second pass in a row. Either
   * is said again only if the reason changes, or after a pass has landed in
   * between. A session still waiting for a checkout is not failing.
   *
   * A CODE, NEVER THE MACHINE'S SENTENCE: the fleet writes the words a phone
   * shows (core.js checkpointEventText).
   *
   * @param {boolean} quiet @param {unknown} sessions  the hub's sessions
   */
  #checkpoints(quiet, sessions) {
    if (!Array.isArray(sessions)) return;
    /** @type {Set<string>} */
    const here = new Set();
    for (const s of sessions.slice(0, 400)) {
      if (!s || typeof s.name !== 'string' || typeof s.checkpointBranch !== 'string' || !s.checkpointBranch) continue;
      here.add(s.name);
      const was = this.checkpoints.get(s.name) ?? { told: null, at: null, fails: 0 };
      const at = Number.isFinite(s.checkpointAt) ? Number(s.checkpointAt) : null;
      const why = s.checkpointOk === false && typeof s.checkpointWhy === 'string' && Object.hasOwn(CHECKPOINT_WHY, s.checkpointWhy)
        ? /** @type {keyof typeof CHECKPOINT_WHY} */ (s.checkpointWhy)
        : null;
      if (!why) {
        // Pushed, nothing new, or nothing to push yet: whatever was failing is over.
        this.checkpoints.set(s.name, { told: null, at, fails: 0 });
        continue;
      }
      const fails = at !== was.at ? was.fails + 1 : Math.max(was.fails, 1);
      const tell = (CHECKPOINT_WHY[why].act || fails >= 2) && was.told !== why;
      this.checkpoints.set(s.name, { told: tell ? why : was.told, at, fails });
      if (tell) this.#fire(quiet, { event: 'session.checkpoint-failed', name: s.name, why, text: 'is not pushing its checkpoints' });
    }
    for (const name of this.checkpoints.keys()) if (!here.has(name)) this.checkpoints.delete(name);
  }

  /** @param {boolean} quiet @param {Record<string, any>} event */
  #fire(quiet, event) {
    if (quiet) return;
    this.log.info(`watcher: ${event.event} ${event.name ?? ''}`);
    this.emit(event);
  }
}

/**
 * The fleet's task a session is work on, when its record names one.
 *
 * @param {any} session
 * @returns {{ taskId?: string }}
 */
function taskOf(session) {
  return typeof session?.taskId === 'string' && TASK_ID_RE.test(session.taskId) ? { taskId: session.taskId } : {};
}

/**
 * How a session's last turn ended, as its box's record has it, held again
 * to the shape a TurnEnded has.
 *
 * @param {any} session
 * @returns {{ turn?: import('../protocol/engines.js').TurnEnded }}
 */
function turnOf(session) {
  const turn = cleanTurn(session?.turn);
  return turn ? { turn } : {};
}

/** @param {any} session */
function firstPrompt(session) {
  return session?.detail || 'is waiting for input';
}

/**
 * Would a stop and a resume bring this session back as it was? Only when its
 * pane is Claude Code's and its conversation's id is on the record.
 *
 * @param {Record<string, any>} session
 */
function comesBack(session) {
  const on = Array.isArray(session.engines) ? session.engines[Number.isInteger(session.engineAt) ? session.engineAt : 0]?.engine : null;
  return (on ?? 'claude-code') === 'claude-code' && typeof session.uuid === 'string' && session.uuid !== '';
}
