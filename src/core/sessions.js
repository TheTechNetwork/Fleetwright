// The session manager. Every surface — the web UI, the CLI, the fleet sidecar
// — goes through this one object, so they can never disagree about what a
// "start" means.
//
// The single biggest simplification over the two-plane design this was
// extracted from: the process that decides and the process that acts are the
// SAME process. There is no request queue, no status handshake, no heartbeat
// protocol and no stale-row reaper, because there are no two planes that can
// drift apart. tmux is asked directly, every time.

import { hasSession, listSessions, newSession, killSession, capturePane, sendKeys, captureScreen, captureScreenStyled, typeText } from './tmux.js';
import { Messages } from './messages.js';
import {
  buildCommand,
  verifyRemoteControl,
  dismissResumeDialogs,
  waitForResumeDialog,
  readResumeDialog,
  answerResumeDialog,
  RESUME_REQUIRES_UUID,
} from './claude.js';
import { isValidName, nameError, generateName } from './names.js';
import { titleFromCwd, cleanTitle } from './titles.js';
import { readPrompt, promptId } from '../fleet/host/prompt.js';
import { resolveWorkdir } from './trust.js';
import { directConfigDir, ensureDirectConfig, removeDirectConfig } from './direct-config.js';
import { noRemoteControl } from './runner-auth-words.js';
import { onRunner } from './runner-login.js';
import { ensureSandboxVolumes, removeSandboxVolumes, stopSandboxContainer, retireSandboxContainer, forgetLastOutput } from './podman.js';
import { forgetCheckpoints } from './checkpoint.js';
import { ensureEgress, egressFact } from './egress.js';
import { Profiles } from './profiles.js';
import { boxSecretsFor } from './secret-store.js';
import { readSessionLogs } from './logs.js';
import { phaseFor, advancePhases } from './activity.js';
import { ENGINES, DEFAULT_ENGINE, HANDS_ON, API_PROVIDERS, enginesOn, hostsFor, providerOf, turnFromHook, turnWords } from '../fleet/protocol/engines.js';
import { signinOwnerOf } from './engine-signin.js';
import { boxEngines, boxApiProviders, whyNotRun, nextEngine, handoffNote, continuationMessage, HANDOFF_FILE, HANDOFF_TAIL } from './engine-box.js';
import { writeFile, checkoutFacts, commitHandoff } from './files.js';
import { SOCKET_FILE, FleetAsks } from './hook-socket.js';
import { ContextReader, cleanTranscriptPath } from './context-usage.js';
import { SpentReader } from './spent.js';
import { emailFromActor, normaliseEmail, ownerTag } from './accounts.js';
import { capacity, WARMUP_MS } from './capacity.js';
import { boxAvailableBytes } from './box-memory.js';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { log } from '../log.js';

/**
 * @typedef {object} Result
 * @property {boolean} ok
 * @property {string} message
 * @property {import('./registry.js').SessionRecord} [session]
 * @property {Array<{ label: string, command: string }>} [buttons] what to offer
 *   next, when the answer alone is not one somebody can act on. The command
 *   layer carries these to the web UI, which draws them, and the sidecar
 *   relays them to the coordinator, where no client draws them yet; a message
 *   that names a remedy the reader cannot reach is the failure this field
 *   removes.
 */

/**
 * What a stop says about the messages that were waiting to be typed into the
 * session (`send`): how many went with it, or nothing when none did.
 *
 * @param {number} dropped
 */
function droppedNote(dropped) {
  if (!dropped) return '';
  return `\n${dropped === 1 ? '1 message that was waiting to be typed into it was' : `${dropped} messages that were waiting to be typed into it were`} dropped, and will not be typed.`;
}

/** What a session's record says when an engine behind the runner is brought back: a new conversation, never "resumed". @param {string} engine  its name in words */
function notResumed(engine) {
  return `restarted on ${engine}; its conversation was not resumed`;
}

export class SessionManager {
  /**
   * @param {import('../config.js').Config} cfg
   * @param {import('./registry.js').Registry} registry
   * @param {import('./hook-socket.js').HookSocketServer|null} [hooks]
   */
  constructor(cfg, registry, hooks = null) {
    this.cfg = cfg;
    // What capacity() measures. A field so a test can say what the box has.
    // Available memory is the box's own count (box-memory.js): os.freemem()
    // is that on Linux and is not on a Mac, where it took no session at all.
    /** @type {{ freeMemBytes: () => number, load1: () => number, cpus: () => number }} */
    this.machine = {
      freeMemBytes: () => boxAvailableBytes(),
      load1: () => os.loadavg()[0],
      cpus: () => os.availableParallelism?.() ?? os.cpus().length,
    };
    // When each recent launch happened, so starts still warming up are
    // counted against memory they have not taken yet (core/capacity.js).
    /** @type {number[]} */
    this.launchedAt = [];
    // Told when a session goes from working back to its prompt or to waiting
    // on a person: index.js pushes its archive then, and on a runner its
    // checkpoint. A LIST, because it was one slot and the archive held it:
    // the second thing that wanted to know would have replaced the first, and
    // sessions would have stopped being archived without a word.
    /** @type {Array<(name: string) => void>} */
    this.pauseListeners = [];
    // Told when a session is forgotten or deleted, so the record of the sites
    // it reached drops its name (http.js, egress-seen.js). Null is nobody.
    /** @type {((name: string) => void)|null} */
    this.onForgotten = null;
    this.registry = registry;
    // Serves the per-session hook sockets a sandboxed session reports through.
    // Optional: an unsandboxed deployment does not need one, and the fleet
    // sidecar can supply its own.
    this.hooks = hooks;
    // WHERE A SESSION'S ASK TO THE FLEET WAITS for the sidecar to collect it
    // (hook-socket.js FleetAsks; docs/session-trees.md), judged by the
    // session's record and nothing it says. Handed to the socket server here
    // rather than where that is made, because these records are this
    // manager's; and read by the sidecar's route (http.js).
    this.fleetAsks = new FleetAsks({ record: (n) => this.registry.get(n) });
    if (hooks) hooks.fleetAsks = this.fleetAsks;
    // What each running session is doing, as its own CLI reported over the
    // hook socket — see src/core/activity.js. Runtime state, not a record:
    // it belongs to one life of a container and is dropped on every launch
    // and stop, so a "back at its prompt" from yesterday can never answer a
    // question about today.
    /** @type {Map<string, import('./activity.js').Activity>} */
    this.activity = new Map();
    // What each session with more than one engine was first asked, so the
    // engine that takes over can be told it (handOn). Runtime state and
    // never a record: the words of a task are kept nowhere on this box, the
    // handoff note included (engine-box.js, handoffNote).
    /** @type {Map<string, string>} */
    this.firstMessages = new Map();
    /** Sessions being handed from one engine to the next right now. @type {Set<string>} */
    this.handingOn = new Set();
    // A turn's end that arrived while its session was being handed on, kept
    // until that move is over and acted on then (handOn). The last one wins:
    // a pane reports one ending at a time, and the newest is about the engine
    // the pane is on now.
    /** @type {Map<string, import('../fleet/protocol/engines.js').TurnEnded>} */
    this.turnsWaiting = new Map();
    // The sign-ins made on this box, so that one a session finds ended stops
    // being reported as signed in (engine-signin.js, ended). Set by whoever
    // wires the hub; null is a box that keeps none. And which engines are
    // being signed in for whom, whose hosts an owner's proxy keeps (#engineHosts).
    /** @type {{ ended: (member: unknown, engine: unknown) => boolean, enginesSigningIn?: (owner: unknown) => string[] }|null} */
    this.engineSignins = null;
    // How full an UNSANDBOXED session's window is, read off the transcript the
    // SessionStart hook named, when the file has changed since the last ask. A
    // sandboxed session's transcript is in a volume this process cannot read;
    // its hook reads it and the answer rides on `activity` above instead.
    this.contexts = new ContextReader();
    // How this run of each session has spent its time — working, blocked on a
    // person, at its own prompt — moved on by every hook that changes the
    // phase (activity.js advancePhases). Runtime state, like `activity`, and
    // cleared at the same moments: a clock from a container's previous life
    // must not add hours to this one. NOT cleared by SessionStart, which
    // fires again on /clear and /compact inside one life.
    /** @type {Map<string, import('./activity.js').Phases>} */
    this.phases = new Map();
    // What an UNSANDBOXED session has cost, read off the transcript the
    // SessionStart hook named (src/core/spent.js). A sandboxed session's hook
    // reads its own and posts the figure, which is kept on the record instead.
    this.spentReader = new SpentReader();
    // The task profiles this box has. Read from disk on every call rather than
    // cached: editing a profile should take effect on the next session, not on
    // the next restart of the hub, and the whole store is a handful of small
    // files.
    this.profiles = new Profiles(cfg.profileDir);
    // Names with a start/resume in flight. A start takes up to ~2×rcTimeoutMs
    // while Remote Control is verified, and during that window the session is
    // in tmux but not yet finished. Without this, a second /start with the same
    // name — or a reconcile pass — would act on a half-built session.
    /** @type {Set<string>} */
    this.inFlight = new Set();
    // Sessions parked at the "resume from summary or in full?" dialog, waiting
    // for their requester to choose. Held in memory only: a hub restart with a
    // session still at the dialog leaves it there, and reconcile shows it as
    // running — `tmux attach` finishes it by hand.
    /** @type {Map<string, { dialog: import('./claude.js').ResumeDialog, verb: string, at: number }>} */
    this.awaitingChoice = new Map();
    // Sessions whose credential cannot open Remote Control, and why
    // (runner-auth-words.js noRemoteControl): an API key or a setup-token. Set
    // at each launch from the credential that launch chose, so the
    // resume-after-a-choice path, which no longer has it, does not wait for a
    // link that cannot come.
    /** @type {Map<string, string>} */
    this.noRemoteControl = new Map();
    // WHEN EACH SESSION LAST SAID IT TOOK A PROMPT (its UserPromptSubmit),
    // which is how a message typed into it is known to have been taken
    // (messages.js). `activity` holds only the LAST hook, and a short turn
    // has gone from UserPromptSubmit to Stop before anybody looks.
    /** @type {Map<string, number>} */
    this.lastSubmit = new Map();
    // THE MESSAGES WAITING TO BE TYPED INTO RUNNING SESSIONS (`send`,
    // protocol 34), and the one thing on this box that types them
    // (messages.js). Held here beside `activity` because this is the process
    // that hears a session's hooks and owns tmux. The words are in memory
    // and nowhere else; what the last life of this process left waiting is
    // on the records as who and how much, and is reported now as dropped.
    this.messages = new Messages({
      pane: {
        screen: (name) => captureScreen(name),
        styled: (name) => captureScreenStyled(name),
        type: (name, text) => typeText(name, text),
        key: (name, key) => void sendKeys(name, [key]),
      },
      look: (name) => this.#seenForMessage(name),
      keep: (name, queued) => {
        if (this.registry.has(name)) this.registry.upsert(name, { queued });
      },
      log,
    });
    this.messages.recover(this.registry.list());
    if (hooks) hooks.messages = this.messages;
  }

  /**
   * What the message queue needs to know about a session, asked each time
   * (messages.js, Seen), or null for a name with no record.
   *
   * @param {string} name
   * @returns {import('./messages.js').Seen|null}
   */
  #seenForMessage(name) {
    const rec = this.registry.get(name);
    if (!rec) return null;
    return {
      running: rec.status === 'running' && hasSession(name),
      engine: rec.engines?.[rec.engineAt ?? 0]?.engine ?? DEFAULT_ENGINE,
      phase: this.activity.get(name)?.phase ?? null,
      submitAt: this.lastSubmit.get(name) ?? null,
      starting: this.inFlight.has(name) || this.handingOn.has(name),
      choosing: this.awaitingChoice.has(name),
    };
  }

  /**
   * Type a message into a running session's prompt, as its own person's
   * next words; or put it in line, when the session is not at a resting
   * prompt (`send`, protocol 34; messages.js has the rules).
   *
   * WHOSE SESSION IT IS IS NOT ASKED HERE. The hub types what it is handed
   * and asks nobody whose prompt it is, as it does for `answer`: the fleet's
   * coordinator decided that from who was asking, and this box's sidecar
   * checked it again against these records before it called (sidecar.js).
   * Somebody on the box with the hub's own token is this box's operator.
   *
   * @param {{ name: string, text: string, actor?: string|null, id?: string|null, interrupt?: boolean }} m
   * @returns {Promise<import('./messages.js').SendResult>}
   */
  async send({ name, text, actor = null, id = null, interrupt = false }) {
    if (!isValidName(name)) return { ok: false, code: 'bad_params', message: nameError(name) };
    this.reconcile();
    return this.messages.send({ name, text, by: actor, id, interrupt });
  }

  // --- reconciliation -----------------------------------------------------

  /**
   * Bring the registry in line with what tmux actually has. Cheap enough to
   * run before every read: two tmux calls plus a file write only if something
   * changed.
   *
   * Three jobs:
   *  1. Apply any conversation uuids the hook spooled while we were restarting.
   *  2. Mark records whose tmux session is gone as stopped — but KEEP the
   *     record, because its uuid is what makes the session resumable later.
   *  3. Adopt live tmux sessions we have no record of.
   *
   * (3) is not tidiness. On the fleet this came from, sessions revived after a
   * reboot were structurally invisible: absent from the UI, and free of the
   * concurrency cap. The box ran 9 concurrent sessions against a cap of 5 with
   * nothing surfacing it — which is exactly the load the cap exists to prevent.
   * A cap that only counts the sessions it launched is not a cap.
   */
  reconcile() {
    this.registry.drainSpool();

    const live = new Set(listSessions());
    let changed = false;

    for (const rec of this.registry.list()) {
      if (this.inFlight.has(rec.name)) continue; // mid-launch; not ours to judge
      const alive = live.has(rec.name);
      if (rec.status === 'running' && !alive) {
        // It went away without anyone asking — a reboot, an OOM kill, a tmux
        // server crash. Flag it for restore HERE rather than inferring it later
        // from "status is still running", because this very pass is what clears
        // that status. (Getting this wrong made restore a no-op: reconcile ran
        // at startup, marked everything stopped, and restore then found nothing
        // to bring back.) An explicit /stop clears the flag instead.
        this.registry.upsert(rec.name, {
          status: 'stopped',
          resumeOnBoot: true,
          detail: 'session ended',
          stoppedAt: Date.now(),
        });
        log.info(`reconcile: ${rec.name} ended`);
        // WHAT WAITED TO BE TYPED INTO IT has no prompt to go to: dropped,
        // and said (messages.js).
        this.messages.drop(rec.name, 'ended');
        this.lastSubmit.delete(rec.name);
        // ITS CONTAINER GOES, AND WHAT IT PRINTED STAYS: it ran without
        // `--rm` so that `logs` can still say why it ended (podman.js,
        // retireSandboxContainer).
        if (this.cfg.sandbox) retireSandboxContainer(this.cfg, rec.name);
        changed = true;
      } else if (rec.status !== 'running' && alive) {
        // Came back without us — a hand-started tmux session reusing the name.
        this.registry.upsert(rec.name, { status: 'running', detail: 'running (adopted)' });
        changed = true;
      }
    }

    if (this.cfg.adoptUntracked !== false) {
      for (const name of live) {
        if (this.registry.has(name) || this.inFlight.has(name)) continue;
        // The login pane is a transient TUI we drive ourselves, not a session
        // anyone can resume or stop — see core/login.js.
        if (name === this.cfg.loginSessionName) continue;
        // Names outside our charset were never ours — the box is free to run
        // whatever tmux sessions it likes and we do not claim them.
        if (!isValidName(name)) continue;
        this.registry.upsert(name, {
          status: 'running',
          cwd: this.cfg.workdir,
          detail: 'adopted: already running on this box',
          createdBy: 'adopted',
        });
        log.info(`reconcile: adopted untracked session ${name}`);
        changed = true;
      }
    }

    return changed;
  }

  /**
   * How many more sessions this box can take now, and why not when it can
   * take none. Measured: see core/capacity.js.
   *
   * @param {number} [running] when the caller has already counted
   * @returns {import('./capacity.js').Capacity}
   */
  capacity(running = this.running().length) {
    const now = Date.now();
    this.launchedAt = this.launchedAt.filter((t) => now - t < WARMUP_MS);
    return capacity({
      running,
      warming: Math.min(this.launchedAt.length, running),
      cfg: {
        maxSessions: typeof this.cfg.maxSessions === 'number' ? this.cfg.maxSessions : null,
        sessionMemoryMb: this.cfg.sessionMemoryMb ?? 1024,
        memoryFloorMb: this.cfg.memoryFloorMb ?? 768,
        maxLoadPerCore: this.cfg.maxLoadPerCore ?? 1.5,
      },
      machine: { freeMemBytes: this.machine.freeMemBytes(), load1: this.machine.load1(), cpus: this.machine.cpus() },
    });
  }

  /** Records that tmux says are alive right now. */
  running() {
    this.reconcile();
    return this.registry.list().filter((r) => r.status === 'running');
  }

  /**
   * How many sessions count against the cap, given a set of live tmux names.
   *
   * This MUST agree with running(): with adoption on, every live session is
   * ours and counts; with adoption off, only sessions we have a record for do.
   * Counting raw tmux sessions instead made restore believe a box with
   * unrelated tmux sessions was permanently at cap, and it silently restored
   * nothing.
   *
   * @param {Set<string>} live
   */
  #countAgainstCap(live) {
    let n = 0;
    for (const name of live) {
      if (name === this.cfg.loginSessionName) continue; // transient, never a session
      if (this.cfg.adoptUntracked !== false ? isValidName(name) : this.registry.has(name)) n++;
    }
    return n;
  }

  /** Everything we know about, running or resumable. */
  list() {
    this.reconcile();
    // The activity rides on each running record for whoever reads /api/state,
    // which is where the sidecar's watcher decides what a session is doing.
    // Never on a stopped one: whatever the CLI last said, it is not saying it
    // now.
    return this.registry.list().map((rec) => {
      const activity = rec.status === 'running' ? (this.activity.get(rec.name) ?? null) : null;
      return {
        ...rec,
        activity,
        // BEING HANDED FROM ONE ENGINE TO THE NEXT right now (handOn): its
        // pane is between two processes, and the watcher must not read that
        // as a session that came back to its prompt, or as one that ended.
        ...(this.handingOn.has(rec.name) ? { handingOn: true } : {}),
        // HOW MANY MESSAGES WAIT TO BE TYPED INTO IT (`send`, protocol 34).
        // A count, for a row to say "1 message waiting"; who sent each and
        // how big is `queued` on the record, and the words are nowhere.
        // AND WHETHER AN INTERRUPT WOULD STOP IT (messages.js canInterrupt),
        // so a phone offers "Interrupt it first" only where pressing it does
        // something (C-2).
        ...(rec.status === 'running'
          ? { queuedMessages: this.messages.waiting(rec.name), interruptible: this.messages.canInterrupt(rec.name, rec.engines?.[rec.engineAt ?? 0]?.engine ?? DEFAULT_ENGINE) }
          : {}),
        // HOW FULL ITS WINDOW IS, from whichever reader can see the transcript:
        // the hook inside a sandbox, or this process for a session on the
        // box. Null is CANNOT TELL — not running, no assistant turn yet, no
        // transcript this box can read — and the sidecar carries it as null.
        context: rec.status === 'running' ? (activity?.context ?? this.contexts.for(rec.transcriptPath)) : null,
        ...this.#telemetry(rec),
      };
    });
  }

  /**
   * One session as list() would describe it — the live facts beside the
   * record — or undefined. For the `/status <name>` reply, which a phone, an
   * MCP agent and a Telegram chat all read, and which used to answer with the
   * bare record and so could say nothing about time or cost.
   * @param {string} name
   */
  view(name) {
    return this.list().find((s) => s.name === name);
  }

  /**
   * What this session has cost and how its run has spent its time. Both null
   * when nothing has said: CANNOT TELL, which a screen draws as nothing.
   *
   * Phases only while it runs, like `activity`. The cost on any record that
   * has one, because what a session cost is still true once it has stopped —
   * read off the transcript when this box can see it, and otherwise the last
   * figure a hook carried, which outlives this process on the record.
   *
   * @param {import('./registry.js').SessionRecord} rec
   */
  #telemetry(rec) {
    return {
      phases: rec.status === 'running' ? (this.phases.get(rec.name) ?? null) : null,
      spent: (rec.transcriptPath ? this.spentReader.for(rec.transcriptPath) : null) ?? rec.spent ?? null,
    };
  }

  /**
   * Nothing of a session's last life left before it starts again: a container
   * that never had its output kept (a hub that was down when it ended), which
   * would refuse the new one its name, and the output of one that did, which
   * describes the session before.
   *
   * @param {string} name
   */
  #clearLastLife(name) {
    if (!this.cfg.sandbox) return;
    stopSandboxContainer(this.cfg, name);
    forgetLastOutput(this.cfg, name);
  }

  /**
   * A new life of the container, or the end of one: whatever the CLI said in
   * the last belongs to the last, and the pane is the only witness until it
   * speaks again. The cost is NOT forgotten — it is the conversation's, and a
   * resumed conversation carries it on.
   * @param {string} name
   */
  #newLife(name) {
    this.activity.delete(name);
    this.phases.delete(name);
  }

  /** @param {string} name */
  get(name) {
    this.reconcile();
    return this.registry.get(name);
  }

  // --- actions ------------------------------------------------------------

  /**
   * Start a brand-new session.
   * @param {{ name?: string|null, cwd?: string|null, actor?: string|null, skipPermissions?: boolean|null, title?: string|null, brief?: string|null, profile?: string|null, secret?: string|null, task?: string|null, archive?: string|null, boxSecrets?: boolean|null, engines?: Array<{ engine: string, model?: string }>|null, onRecord?: Record<string, string|number|boolean|null>|null }} opts
   *   `task` is the session's first message in words (protocol v7); either it or `profile`
   *   skipPermissions overrides FLEETWRIGHT_SKIP_PERMISSIONS for this session
   *   only, and is remembered so every later resume runs the same way.
   *   title is prose a PERSON wrote; supplying it pins the title so nothing
   *   derived later — the transcript hook, the cwd guess — overwrites it.
   *   brief is a sentence of context, kept for the moment of re-entry.
   *   profile NAMES a file on this host whose content becomes the session's
   *   first message. The name travels; the words never do. See
   *   src/core/profiles.js.
   *   secret NAMES a secret this host holds, granting the session permission to
   *   fetch its value at runtime over the hook socket. The name travels; the
   *   value never does. See src/core/secret-store.js.
   *   boxSecrets says whether THIS BOX's own named secrets may answer that
   *   request, or only the owner's vault: the coordinator's word, from who
   *   administers the box (protocol v14). See boxSecretsFor below.
   *   onRecord is what the fleet says about this start, kept on the session's
   *   record as it is first written: which member it runs as and who asked
   *   (docs/members.md), which task and branch (docs/tasks.md). Names and ids,
   *   never words. The command layer used to add these after this returned,
   *   which is after the session's first engine can have reported: an engine
   *   that stopped in its first seconds was handed on from a record that
   *   named no task, so the note left the task out and was not committed.
   * @returns {Promise<Result>}
   */
  async start({ name = null, cwd = null, actor = null, skipPermissions = null, title = null, brief = null, profile = null, secret = null, task = null, archive = null, boxSecrets = null, engines = null, onRecord = null } = {}) {
    this.reconcile();
    // THE MEMBER'S ENGINES, in order (docs/engines.md). Held to what this box
    // runs, here as well as at the coordinator: the coordinator cut the list
    // to this box's own report, and a box does not start an engine on
    // anybody's word that it has one.
    if (engines) {
      const runs = boxEngines(this.cfg);
      // And an engine on an API key only for a provider this box's operator
      // turned on (docs/api-engines.md).
      const missing = enginesOn(engines, runs, boxApiProviders(this.cfg)).dropped.map((e) => {
        const provider = providerOf(e);
        return provider && runs.includes(e.engine) ? `${e.engine} on ${API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (provider)].says}` : e.engine;
      });
      if (missing.length) return { ok: false, message: `This machine does not run ${missing.join(' or ')}. It runs ${runs.join(', ')}.` };
    }

    if (name && !isValidName(name)) return { ok: false, message: nameError(name) };
    if (name === this.cfg.loginSessionName) {
      return { ok: false, message: `"${name}" is reserved for the login flow. Pick another name.` };
    }
    // A GENERATED name avoids the bin too. The volumes are keyed by name, so
    // `claude-<name>` for a binned session is the same volume a new session of
    // that name would get — reusing it would either resurrect somebody else's
    // conversation or destroy a recoverable one, depending on which way the
    // race fell.
    this.sweepBin();
    const sessionName = name || generateName((n) => this.registry.taken(n) || hasSession(n));

    if (hasSession(sessionName)) {
      return { ok: false, message: `"${sessionName}" is already running. Use /stop first, or pick another name.` };
    }
    // A CHOSEN name that is sitting in the bin is refused, and says both ways
    // out. Silently taking the name would mean starting a session on top of a
    // forgotten one's conversation and workspace; silently purging it would
    // destroy the thing the bin exists to protect, as a side effect of typing
    // a name.
    if (this.registry.bin.has(sessionName)) {
      return {
        ok: false,
        message:
          `"${sessionName}" is in the bin — forgotten, but still recoverable, and its workspace is ` +
          `still on disk under that name.\n/restore ${sessionName} brings it back, or /purge ${sessionName} ` +
          `frees the name for good.`,
      };
    }
    if (this.inFlight.has(sessionName)) {
      return { ok: false, message: `"${sessionName}" is already starting — give it a moment.` };
    }
    // A NAME THAT HAS A RECORD IS NOT NEW, stopped or not. Only a running,
    // binned or starting name was refused, so a start over a stopped session
    // went on to #launch, which took the account and creator off the old
    // record, reused its workspace and Claude config volumes (keyed by name)
    // and then rewrote the creator to whoever pressed start: through the
    // fleet, one member taking over another's session, account and all (a
    // later audit). The coordinator refuses that too, but it cannot see a
    // session on a box that is offline to it. The one start let through is a
    // retry of the same person's start that failed before it had a
    // conversation, which holds nothing of anybody else's.
    const existing = this.registry.get(sessionName);
    if (existing && !(existing.status === 'error' && !existing.uuid && (existing.createdBy ?? null) === (actor ?? null))) {
      return {
        ok: false,
        message: `"${sessionName}" already exists on this box. /resume ${sessionName} brings it back, or pick another name.`,
      };
    }

    // THE PROFILE IS RESOLVED BEFORE ANYTHING IS CREATED, and an unknown one
    // is refused rather than downgraded to an idle session.
    //
    // Starting idle when the caller asked for a profile is precisely the shape
    // that made `brief` the worst-ranked thing in both beta reports: the call
    // succeeds, a session exists, nothing failed anywhere, and the work was
    // never handed over. Twice would be a choice.
    //
    // The refusal LISTS WHAT THIS HOST HAS, the way the tag refusal does. A
    // caller that guessed wrong cannot fix a guess it is not shown.
    // TWO FIRST MESSAGES IS ONE TOO MANY. A task in words (v7) and a profile
    // both become the session's first message, and quietly preferring either
    // would run something the caller did not mean.
    if (profile && typeof task === 'string' && task.trim()) {
      return { ok: false, message: 'Give a session a task or a profile, not both — each one is its first message.' };
    }
    /** @type {string|null} */
    let prompt = typeof task === 'string' && task.trim() ? task : null;
    if (profile) {
      prompt = this.profiles.get(profile);
      if (prompt === null) {
        const have = this.profiles.list().map((p) => p.name);
        return {
          ok: false,
          message: have.length
            ? `This host has no profile called "${profile}". It has: ${have.join(', ')}.`
            : `This host has no task profiles at all, so "${profile}" cannot be started. ` +
              `Profiles are ${this.cfg.profileDir}/<name>.md on this box. To give this session work without one, ` +
              'send it a task in words.',
        };
      }
    }

    const room = this.capacity();
    if (room.free <= 0) return { ok: false, message: /** @type {string} */ (room.why) };

    // Validate a supplied path rather than handing it to tmux, which silently
    // falls back to its own cwd for a directory that does not exist.
    let workdir = this.cfg.workdir;
    if (cwd) {
      const resolved = resolveWorkdir(cwd);
      if (!resolved.ok) {
        return {
          ok: false,
          message: `${resolved.message}\nLeave the path off to use the default: ${this.cfg.workdir}`,
        };
      }
      workdir = resolved.path;
    }

    return this.#launch({
      name: sessionName,
      cwd: workdir,
      actor,
      resumeUuid: null,
      verb: 'started',
      skipPermissions,
      // Only on a fresh start. A resume must never carry these: the record
      // already holds whatever was written the first time, and re-supplying
      // them on every resume would let a later caller quietly rewrite a title
      // somebody set deliberately.
      title,
      brief,
      // Already resolved to content, above. #launch never sees the name — it
      // could not do anything useful with one, and a second lookup is a second
      // place for "no such profile" to be handled differently.
      prompt,
      // THE NAME IS KEPT ON THE RECORD, the content is not. A session that was
      // handed a job is the one whose "back at its prompt" is news — the
      // person who handed it over is waiting for exactly that — and the
      // watcher can only say so if the record says which sessions those are.
      // The content stays on the box.
      profile,
      // And whether it was handed its job in words, for the same watcher. A
      // flag, never the words: the record is what `list` and `status` serve.
      tasked: prompt !== null && !profile,
      // The secret this session was GRANTED, by name. It rides on the record so
      // the credential broker can scope a `fleet-secret <name>` request to it:
      // the grant decides, not the ask. A name only, like `profile` — the value
      // lives in the store and never reaches here. See src/core/secret-store.js.
      secret,
      // WHERE IT IS PUSHED BEFORE IT GOES: its starter's own private archive,
      // fixed for the life of the session — a resume keeps it, because it is
      // on the record. See src/core/archive.js.
      archive,
      boxSecrets: boxSecretsFor(actor, boxSecrets),
      engines,
      onRecord,
    });
  }

  /**
   * Resume a session's previous conversation. Works whether or not the session
   * is still in the registry as running — that is the point of keeping records
   * past the end of their tmux session.
   *
   * @param {{ name: string, actor?: string|null, choice?: 'summary'|'full'|null, boxSecrets?: boolean|null }} opts
   *   choice picks how to answer the "resume from summary or in full?" dialog.
   *   Omit it to use FLEETWRIGHT_RESUME_CHOICE, which defaults to showing you the
   *   dialog and waiting. boxSecrets as on start, decided again by the
   *   coordinator for the session's owner.
   * @returns {Promise<Result>}
   */
  async resume({ name, actor = null, choice = null, boxSecrets = null }) {
    this.reconcile();

    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    const rec = this.registry.get(name);
    if (!rec) return { ok: false, message: `No session named "${name}". Use /list to see what exists.` };

    if (hasSession(name)) {
      // Already up — but it may be the one we parked at the dialog waiting for
      // exactly this answer, in which case "already running" would be a
      // maddening reply to `/resume x full`.
      const waiting = this.awaitingChoice.get(name);
      if (waiting && readResumeDialog(name)) {
        if (!choice) {
          return { ok: false, message: renderDialogPrompt(name, waiting.dialog) };
        }
        return this.#answerAndFinish(name, choice, waiting.verb || 'resumed');
      }
      return { ok: false, message: `"${name}" is already running — nothing to resume.` };
    }
    // Never silently fall back to --continue. See claude.js for why.
    if (!rec.uuid) return { ok: false, message: `${name}: ${RESUME_REQUIRES_UUID}` };

    const room = this.capacity();
    if (room.free <= 0) return { ok: false, message: /** @type {string} */ (room.why) };

    return this.#launch({
      name,
      cwd: rec.cwd || this.cfg.workdir,
      actor,
      resumeUuid: rec.uuid,
      verb: 'resumed',
      choice,
      // Carry the session's own mode forward, not the current global default.
      skipPermissions: rec.skipPermissions ?? null,
      // Decided again by the coordinator for the session's owner, so somebody
      // who has stopped administering this box since is not served its
      // secrets by resuming. Somebody on the box leaves the record's alone.
      boxSecrets: boxSecretsFor(actor, boxSecrets),
    });
  }

  /**
   * Answer a dialog a session is already parked at, then finish the launch
   * (Remote Control check and all) as if it had never paused.
   * @param {string} name
   * @param {'summary'|'full'} choice
   * @param {string} verb
   * @returns {Promise<Result>}
   */
  async #answerAndFinish(name, choice, verb) {
    answerResumeDialog(name, choice);
    this.awaitingChoice.delete(name);
    this.registry.upsert(name, { detail: `${verb} (${choice})` });
    const rc = await this.#settleRemoteControl(name, verb);
    return {
      ok: true,
      message:
        `Resuming "${name}" ${choice === 'full' ? 'in full' : 'from summary'}.` +
        (rc.url ? `\nRemote Control: ${rc.url}` : ''),
      session: this.registry.get(name) ?? undefined,
    };
  }

  /**
   * After a person's proxy was replaced by one in the other mode: their
   * running sessions' records say the mode they reach the internet in now.
   * @param {string|null} owner
   */
  #proxyModeChanged(owner) {
    // A PROXY STARTED AGAIN IN THE OTHER MODE CARRIES THIS PERSON'S RUNNING
    // SESSIONS TOO: they keep their network and the proxy's address, and
    // what they reach is what the new proxy does. So their records say so,
    // the one case where a session's `egress` is not what it was launched
    // with (docs/egress.md, "What a session records"). Only sessions that
    // went through the proxy; one started open has no route to it.
    const now = egressFact(this.cfg);
    for (const rec of this.registry.list()) {
      if (rec.status !== 'running' || ownerTag(rec.createdBy ?? null) !== ownerTag(owner)) continue;
      if ((rec.egress === 'allowlist' || rec.egress === 'observe') && rec.egress !== now) this.registry.upsert(rec.name, { egress: now });
    }
  }

  /**
   * Why a session's engine is not run on this box now, as a sentence, or
   * null when it is (or the session is Claude Code's). The one check a
   * launch, a resume, a hand-on and a restore at boot all make, so none of
   * them runs an engine the box has turned off, or runs Claude Code in its
   * place without saying so.
   *
   * @param {string} name @param {{ engine: string, model?: string }|null} engine
   * @returns {string|null}
   */
  #notRun(name, engine) {
    if (!engine || engine.engine === DEFAULT_ENGINE) return null;
    const off = whyNotRun(this.cfg, engine.engine);
    const says = ENGINES[/** @type {keyof typeof ENGINES} */ (engine.engine)]?.says ?? engine.engine;
    if (off !== null) return `"${name}" runs on ${says}, and this machine does not run ${says}${off}.`;
    const provider = providerOf(engine);
    if (provider && !boxApiProviders(this.cfg).includes(provider)) {
      const p = API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (provider)].says;
      return `"${name}" runs on ${says} on its ${p} API key, and this machine does not offer ${p} now.`;
    }
    return null;
  }

  /**
   * What a phone allowed changed (egress-allowed.js, protocol 31), or the
   * machine's own network was switched (protocol 33): every person with a
   * running session here whose list it reaches, everybody for the machine's
   * or one person for theirs, has their proxy's lists written again, and the
   * proxy reads them again (egress.js ensureEgress, SIGHUP), so their
   * sessions reach a site added within seconds and lose one taken off, its
   * open tunnels closed by the proxy. A person with no session running has
   * theirs written when their next one starts. Also asked once as the hub
   * starts (index.js), so a proxy from an earlier release is replaced then
   * rather than at its person's next session.
   *
   * @param {string|null} tag  one person's, or null for everybody's
   * @returns {Promise<{ applied: number, failed: string[] }>}
   */
  async egressAllowedChanged(tag) {
    const owners = new Map();
    for (const rec of this.registry.list()) {
      if (rec.status !== 'running') continue;
      const owner = rec.createdBy ?? null;
      if (tag !== null && ownerTag(owner) !== tag) continue;
      if (!owners.has(ownerTag(owner))) owners.set(ownerTag(owner), owner);
    }
    const results = await Promise.all([...owners.values()].map((owner) => ensureEgress(this.cfg, owner, { hosts: () => this.#engineHosts(owner, []) })));
    return { applied: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => String(r.message ?? 'no reason given')) };
  }

  /**
   * The hosts one owner's engines reach (protocol/engines.js hostsFor): those
   * of every session of theirs running on this box, and `also`, the one
   * being started or resumed. What their proxy's list carries beside
   * the box's own (egress.js, ensureEgress), so starting a Claude Code
   * session does not take chatgpt.com away from their Codex session, nor
   * from a Codex sign-in of theirs that is waiting for its code.
   *
   * @param {string|null} owner @param {Array<{ engine: string, model?: string }>|null} also
   * @returns {string[]}
   */
  #engineHosts(owner, also) {
    const tag = ownerTag(owner);
    const theirs = this.registry.list()
      .filter((r) => r.status === 'running' && ownerTag(r.createdBy ?? null) === tag)
      .flatMap((r) => r.engines ?? []);
    // AND A SIGN-IN OF THEIRS THAT IS OUT: a code waiting at OpenAI must not
    // lose its way out because a session started meanwhile (engine-signin.js).
    const signingIn = this.engineSignins?.enginesSigningIn?.(owner) ?? [];
    return hostsFor([...theirs, ...(also ?? []), ...signingIn]);
  }

  /**
   * @param {{ name: string, cwd: string, actor: string|null, resumeUuid: string|null, verb: string, choice?: 'summary'|'full'|null, skipPermissions?: boolean|null , title?: string|null, brief?: string|null, prompt?: string|null, profile?: string|null, secret?: string|null, tasked?: boolean, archive?: string|null, boxSecrets?: boolean|null, engines?: Array<{ engine: string, model?: string }>|null, engineAt?: number, handedOn?: boolean, onRecord?: Record<string, string|number|boolean|null>|null }} opts
   *   `engines` and `engineAt` are the member's engines and which one this pane runs (docs/engines.md);
   *   `handedOn` is a launch that takes over from an engine that stopped;
   *   `onRecord` is what a fresh start's caller has for the record (see start)
   * @returns {Promise<Result>}
   */
  async #launch({ name, cwd, actor, resumeUuid, verb, choice = null, skipPermissions = null, title = null, brief = null, prompt = null, profile = null, secret = null, tasked = false, archive = null, boxSecrets = null, engines = null, engineAt = 0, handedOn = false, onRecord = null }) {
    // WHICH ENGINE THIS PANE RUNS (docs/engines.md): the one the launch
    // names, or the one the record is on for a resume, or Claude Code for a
    // session that names none.
    const listed = engines ?? this.registry.get(name)?.engines ?? null;
    const at = engines ? engineAt : (this.registry.get(name)?.engineAt ?? 0);
    const engine = listed?.[at] ?? null;
    // AN ENGINE THIS BOX NO LONGER RUNS IS NOT RELAUNCHED. Its admins turned
    // it off, or a provider, or the image changed under it since the session
    // began (engine-box.js): a resume or a hand-on would run it all the same,
    // on a sign-in or a paid key the box now says it does not use. A start
    // was refused before this (start); a resume is refused here, in words.
    const refused = this.#notRun(name, engine);
    if (refused) return { ok: false, message: `${refused} Nothing was ${verb}.` };
    const runsClaude = !engine || engine.engine === DEFAULT_ENGINE;
    // What the session was first asked, kept in memory for as long as a
    // later engine might have to be told it. Never on the record.
    if (listed && listed.length > 1 && prompt && !handedOn) this.firstMessages.set(name, prompt);
    // Whose Claude account got seeded, when THIS start created the volumes.
    // Stays null on resume and on non-sandboxed sessions: null on the record
    // means "whatever was already there".
    /** @type {string|null} */
    let seededAccount = null;
    /** @type {string|null} */
    let configDir = null;
    /** @type {import('./runner-login.js').RunnerAuth|null} */
    let runnerAuth = null;
    // Whose session this is, off the record when it has one: a colleague who
    // resumes it does not make it theirs. One value for the download cache, the
    // egress network and every record this launch writes, so they always name
    // the same person. The record used to be written with the actor pressing
    // the button, so the first resume by an admin made a member's session the
    // admin's, and the credential broker, which reads the creator on every
    // request, handed the member's container the admin's GitHub token from
    // then on (eighth audit).
    const owner = this.registry.get(name)?.createdBy ?? actor;
    const creator = owner ? { createdBy: owner } : {};
    /** @type {import('./egress.js').EgressRoute|null} */
    let egress = null;
    if (this.cfg.sandbox) {
      // Trust does not live on the host any more: the image bakes
      // hasTrustDialogAccepted for /work, so ~/.claude.json is never mutated
      // here again. The host directory still has to exist, though — it is the
      // tmux pane's cwd, and `tmux new-session -c` on a missing directory
      // fails. Skipping trust is not the same as skipping the directory.
      try {
        mkdirSync(cwd, { recursive: true });
      } catch { /* already there, or not ours to make — tmux reports either */ }

      // What DOES have to happen first is the volumes existing and the
      // conversation volume having credentials in it — without that the
      // session comes up unauthenticated and hangs at a login prompt.
      // The account off the record, so a resume refreshes the credential it
      // already has rather than re-deriving one from whoever pressed resume.
      // A colleague resuming somebody else's session must not move it onto
      // their own Claude account.
      const known = this.registry.get(name);
      // THE WAY OUT BEFORE THE SESSION, when the box is on an allowlist: a
      // session put on its owner's internal network before the proxy is on it
      // has no route anywhere and sits at a sign-in that cannot complete.
      // No-op when egress is open.
      //
      // WITH THE HOSTS ITS ENGINES REACH (protocol 25): what this owner's
      // sessions here run, this one among them, on their own proxy's list.
      // Worked out at its turn in the owner's queue (egress.js), not before it.
      const way = await ensureEgress(this.cfg, owner, { hosts: () => this.#engineHosts(owner, engines) });
      if (!way.ok) {
        this.registry.upsert(name, { status: 'error', detail: way.message ?? 'egress setup failed', cwd, ...creator });
        return { ok: false, message: `Could not prepare the egress proxy for "${name}": ${way.message}` };
      }
      if (way.modeChanged) this.#proxyModeChanged(owner);
      egress = way;
      const volumes = await ensureSandboxVolumes(this.cfg, name, actor, {
        account: known?.account ?? null,
        createdBy: known?.createdBy ?? null,
        // An engine that is not Claude Code needs no Claude sign-in, and one
        // handed on to Claude Code is given one now (podman.js).
        claude: runsClaude ? (handedOn ? 'seed' : true) : false,
      });
      if (!volumes.ok) {
        this.registry.upsert(name, { status: 'error', detail: volumes.message ?? 'sandbox setup failed', cwd, ...creator });
        return { ok: false, message: `Could not prepare the sandbox for "${name}": ${volumes.message}` };
      }
      seededAccount = volumes.account ?? null;
    } else {
      // A DIRECT SESSION GETS THE SAME ACCOUNT A SANDBOXED ONE WOULD. It used to
      // fall through to the box's own ~/.claude, which docs/one-account-per-
      // person.md had already declared empty — and on a fresh box it was: the
      // app linked an account, a session was requested, and it came up on
      // Claude's first-run wizard asking how to log in. The session's config
      // is its own directory now (direct-config.js): the person's credential,
      // the trust for this cwd, and the hook, none of it in the box's home.
      try {
        mkdirSync(cwd, { recursive: true });
      } catch { /* already there, or not ours to make — tmux reports either */ }
      const known = this.registry.get(name);
      const staged = ensureDirectConfig(this.cfg, name, actor, { account: known?.account ?? null, cwd });
      if (!staged.ok) {
        this.registry.upsert(name, { status: 'error', detail: staged.message, cwd, ...creator });
        return { ok: false, message: `Could not start "${name}": ${staged.message}` };
      }
      if (staged.fresh) seededAccount = staged.account;
      configDir = staged.dir;
      runnerAuth = staged.auth ?? null;
    }
    // NO REMOTE CONTROL WHERE IT CANNOT COME UP, AND NONE ON A RUNNER: not
    // merely not waited for, but not asked of the CLI at all, so a session
    // whose credential cannot open it is not launched with the flag.
    // The question is Claude Code's alone: an engine behind the runner has no
    // Remote Control to ask about (below, where the launch answers).
    const noLink = runsClaude ? noRemoteControl(runnerAuth?.kind, onRunner(this.cfg)) : null;
    if (noLink) this.noRemoteControl.set(name, noLink);
    else this.noRemoteControl.delete(name);
    this.inFlight.add(name);
    try {
      const command = buildCommand(this.cfg, {
        name,
        resumeUuid,
        skipPermissions,
        hookSocket: await this.#ensureHookSocket(name),
        // Only ever set on a fresh start. A resume that re-sent the profile
        // would replay the whole task as a new message into a conversation that
        // has already done it.
        prompt,
        configDir,
        runnerAuth,
        remoteControl: noLink ? false : null,
        engine,
        // A session as nobody's member runs on its owner's own engine home
        // (engine-home.js, ownEngineHomeVolume), never a member's.
        ownEngines: !(onRecord?.member ?? this.registry.get(name)?.member),
        // Whose download cache this session shares (claude.js cacheVolumeFor).
        owner,
        // And which network it joins: its owner's, nobody else's (G9).
        egress,
        // And, in a tree, the tool it asks the fleet with (docs/session-trees.md):
        // off the record a resume keeps, or what a fresh start is writing.
        tree: typeof onRecord?.tree === 'string' ? onRecord.tree : (this.registry.get(name)?.tree ?? null),
      });
      // A new life of the container: whatever the CLI last said belongs to the
      // old one, and the pane is the only witness until it speaks again.
      this.#newLife(name);
      this.#clearLastLife(name);
      // A queue belongs to the life that ended: a session brought back
      // starts with nothing waiting, and anything that somehow still was is
      // reported as dropped rather than typed into a conversation resumed
      // hours later. EXCEPT A SESSION HANDED TO ITS NEXT ENGINE, which is
      // the same session with another process in its pane: what waits is
      // typed at the next engine's prompt, if that engine would read it as
      // the words that were sent (a `!` is words to Codex and a shell
      // command to Claude Code) and dropped, and said to be, if not; and
      // whether that engine collects its own messages is for it to say
      // again (messages.js, newPane and drain).
      if (handedOn) this.messages.newPane(name);
      else this.messages.drop(name, 'ended');
      this.lastSubmit.delete(name);
      const spawned = newSession({ name, cwd, command, nice: this.cfg.sessionNice });
      // Counted as warming from here, whether or not it lives: a start that
      // died is cheap to over-count for ninety seconds, and one that lived
      // and was missed is the burst this exists to stop.
      this.launchedAt.push(Date.now());
      if (spawned.status !== 0) {
        const detail = (spawned.stderr || 'tmux new-session failed').trim().slice(0, 300);
        this.registry.upsert(name, { status: 'error', detail, cwd, ...creator });
        return { ok: false, message: `Could not start "${name}": ${detail}` };
      }
      if (!hasSession(name)) {
        // The pane died the instant it opened — almost always claude missing
        // from PATH, or unauthenticated.
        const detail = 'session exited immediately — is `claude` on PATH and logged in?';
        this.registry.upsert(name, { status: 'error', detail, cwd, ...creator });
        return { ok: false, message: `Could not start "${name}": ${detail}` };
      }

      // Something readable from the moment it starts. The hook replaces this
      // with what the person actually asked for as soon as they say it.
      const existing = this.registry.get(name);
      const rec = this.registry.upsert(name, {
        status: 'running',
        cwd,
        // A title somebody WROTE beats anything derived, and is pinned so that
        // nothing later — the transcript hook, the cwd guess — overwrites what
        // they said. Without the pin the hook replaces it a few seconds later
        // and the field looks like it silently did not save.
        ...(title ? { title, titlePinned: true } : existing?.title ? {} : { title: titleFromCwd(cwd) }),
        ...(brief ? { brief } : {}),
        ...(profile ? { profile } : {}),
        ...(tasked ? { tasked: true } : {}),
        // The granted secret name, kept so the broker can scope a runtime
        // `fleet-secret` request to what `start --secret` allowed. A name, never
        // a value — the value stays in the store on this box.
        ...(secret ? { secret } : {}),
        // The archive, by name, on a fresh start only; a resume keeps the one
        // already on the record.
        ...(archive ? { archive } : {}),
        // Whether this box's own named secrets may answer the session, when
        // this launch was told (secret-store.js boxSecretsServed reads it).
        ...(typeof boxSecrets === 'boolean' ? { boxSecrets } : {}),
        // Whose Claude account this session runs on. Only set when this start
        // created the volumes — a resume keeps the account it began with, and
        // null on the record means "whatever was there already".
        ...(typeof seededAccount === 'string' ? { account: seededAccount } : {}),
        // The member's engines and which one this pane is on, when the start
        // named them. A resume keeps what the record has.
        ...(engines ? { engines, engineAt: at } : {}),
        // A link is Claude Code's. A pane handed from Claude Code to another
        // engine must not go on offering the one its last pane had.
        ...(runsClaude ? {} : { rcUrl: null }),
        // WITH THE FIRST WRITE, so no report from the pane can find a record
        // that does not yet say whose session this is or which task it is on.
        ...(onRecord ?? {}),
        // WHAT IT STARTED WITH ON THE INTERNET, at every launch: a fresh
        // start, a resume and a hand-on alike (docs/egress.md). A session
        // keeps the way out it was launched with until it is launched again,
        // so this is said of the launch, never read off the box's setting
        // now, and a phone says so when the two differ.
        egress: egressFact(this.cfg),
        detail: `${verb}`,
        stoppedAt: null,
        ...creator,
        ...(resumeUuid ? { uuid: resumeUuid } : {}),
        // Only write the override on a fresh start. A resume passes the value
        // it read off the record, and writing null back on a plain resume
        // would erase a deliberate safe-mode choice.
        ...(skipPermissions === null ? {} : { skipPermissions }),
      });

      // A resumed session may stop at the "resume from summary or in full?"
      // dialog; a fresh one never does. Only wait when it can actually happen,
      // which is never for an engine behind the runner (below).
      if (resumeUuid && runsClaude) {
        const dialog = await waitForResumeDialog(this.cfg, name);
        if (dialog) {
          const decided = choice || (this.cfg.resumeChoice === 'ask' ? null : this.cfg.resumeChoice);
          if (!decided) {
            // Hold the session AT the dialog and hand the numbers back, so the
            // choice is made knowing the age and token cost. This is a
            // deliberate, visible pause with a deadline — not the silent hang
            // that made unattended restore fail before.
            this.awaitingChoice.set(name, { dialog, verb, at: Date.now() });
            this.#armChoiceTimeout(name, verb);
            this.registry.upsert(name, { detail: 'waiting for resume choice' });
            return { ok: false, message: renderDialogPrompt(name, dialog), session: rec };
          }
          answerResumeDialog(name, decided);
          this.registry.upsert(name, { detail: `${verb} (${decided})` });
        }
      }

      // AN ENGINE BEHIND THE RUNNER STARTS A NEW CONVERSATION. Only Claude
      // Code takes `--resume`, and the uuid on the record is Claude Code's,
      // so a Codex or OpenCode pane brought back is a fresh one: said so,
      // and never "resumed" (C-5).
      if (resumeUuid && !runsClaude) {
        const on = ENGINES[/** @type {keyof typeof ENGINES} */ (/** @type {any} */ (engine).engine)]?.says ?? /** @type {any} */ (engine).engine;
        this.registry.upsert(name, { detail: notResumed(on) });
        log.info(`${name} restarted in ${cwd} on ${/** @type {any} */ (engine).engine}; its conversation was not resumed`);
        return { ok: true, message: `Restarted "${name}" in ${cwd} on ${on}; its conversation was not resumed.`, session: this.registry.get(name) ?? rec };
      }
      if (!this.cfg.remoteControl) {
        log.info(`${verb} ${name} in ${cwd}`);
        return { ok: true, message: `${cap(verb)} "${name}" in ${cwd}.`, session: rec };
      }
      // AN ENGINE BEHIND THE RUNNER IS NOT WAITED ON FOR REMOTE CONTROL. It
      // has none and was never launched with the flag (claude.js,
      // buildCommand), so the wait below could only run out: every such
      // start answered twice the timeout late with "Remote Control did not
      // come online", a box with FLEETWRIGHT_RC_REQUIRED=1 killed the
      // session for it, and a handoff held its name for those seconds while
      // the new engine's own report went unheard. Nothing failed to come up,
      // so nothing is said about a link: the reply names the engine, which
      // is what tells a reader this is not a Claude Code session.
      if (!runsClaude) {
        const on = ENGINES[/** @type {keyof typeof ENGINES} */ (engine.engine)]?.says ?? engine.engine;
        log.info(`${verb} ${name} in ${cwd} on ${engine.engine}`);
        return { ok: true, message: `${cap(verb)} "${name}" in ${cwd} on ${on}.`, session: rec };
      }

      const rc = await this.#settleRemoteControl(name, verb);
      if (rc.online) {
        return {
          ok: true,
          message: `${cap(verb)} "${name}" in ${cwd}.` + (rc.url ? `\nRemote Control: ${rc.url}` : ''),
          session: this.registry.get(name) ?? rec,
        };
      }
      if (rc.killed) {
        return { ok: false, message: `Started "${name}" but ${rc.detail}. Killed it — try again.` };
      }
      // NOT A FAILURE TO DIAGNOSE. The session is working; it just cannot
      // have a link, and the reason is the whole answer — no output to quote
      // and no pane to look at. With no task or profile either, it sits at
      // its prompt with nobody able to drive it by hand, so the one way to
      // give it work is said: a message (`send`, protocol 34). Until 34
      // nothing could, and this said to stop it and start again with a task.
      if (rc.noLink) {
        const idle = !resumeUuid && !(typeof prompt === 'string' && prompt.trim())
          ? ' Nothing was asked of it either, so it sits at its prompt until it is sent a message, which is the way to give it work now.'
          : '';
        return { ok: true, message: `${cap(verb)} "${name}" in ${cwd}. ${rc.detail}${idle}`, session: this.registry.get(name) ?? rec };
      }
      // WHAT IT PRINTED, not where to go and read it.
      //
      // This ended with "Reach it on the box with: tmux attach -t <name>" — a
      // remedy only a shell can apply, on a product whose premise is that a
      // machine can be run without one. It is the same shape as an update that
      // says "set this variable" and a channel that lives in a root-owned file:
      // the answer is named and the reader cannot reach it.
      //
      // The output is the thing somebody actually wants, and the host is
      // holding it — `session exited during startup` is a symptom, and the
      // container printed the cause on its way out. So it is quoted here,
      // short, and the FULL answer is a button rather than a command to copy.
      const tail = this.#startupOutput(name);
      return {
        ok: true,
        message:
          `${cap(verb)} "${name}" in ${cwd}, but Remote Control did not come online.` +
          // WHY, when the pane said why. The bare message sent someone to a
          // terminal to find a reason the watcher had already read — and when
          // the cause is systemic (a domain migration, a login prompt), the
          // reason is the only thing distinguishing "this session" from
          // "every session".
          (rc.detail ? `\n${rc.detail}` : '') +
          (tail ? `\n\n${tail}` : ''),
        // A BUTTON RATHER THAN A COMMAND TO COPY. Every other dead end in this
        // codebase that names a remedy names one the reader can act on from
        // where they are standing; this one printed a tmux invocation at
        // somebody holding a phone.
        buttons: [
          { label: 'Show its output', command: `/logs ${name}` },
          { label: 'Look at the pane', command: `/peek ${name}` },
        ],
        session: this.registry.get(name) ?? rec,
      };
    } finally {
      this.inFlight.delete(name);
    }
  }

  /**
   * The last few lines a session printed, for a start that did not come up.
   *
   * SHORT ON PURPOSE — six lines, not sixty. This goes into a message somebody
   * reads on a phone, beside two buttons that fetch the rest; quoting a whole
   * container log there would bury the sentence above it.
   *
   * Never throws and never blocks the reply. A start that half-worked is
   * already bad news, and failing to decorate it would turn that into no answer
   * at all.
   *
   * @param {string} name
   * @returns {string}
   */
  #startupOutput(name) {
    try {
      const r = readSessionLogs(this.cfg, name, 6);
      if (!r.ok) return '';
      const text = r.text.split('\n').slice(-6).join('\n').trim();
      return text ? `Last output:\n${text}` : '';
    } catch {
      return '';
    }
  }

  /**
   * Listen again for every session still running, when the hub starts.
   *
   * A hub restart (an update, a crash, systemd) leaves every session running:
   * that is what KillMode=process is for. It did not leave them reachable. The
   * process that answered on their sockets was gone, nothing opened them again
   * until the session itself was restarted, and in the meantime git and gh
   * inside it lost GitHub, because the credential broker is on that socket.
   * Seen on vnic-runner-oci after the update at 14:11, and fixed by hand with a
   * resume each time.
   *
   * Only a session whose directory is there: that is one launched with the
   * directory mount. A container from before it holds a socket file that no
   * longer exists, and nothing made here can reach it; a restart of that
   * session is what brings it back, once.
   *
   * @returns {Promise<string[]>} the sessions listened for again
   */
  async reopenHookSockets() {
    if (!this.hooks || !this.cfg.sandbox || !this.cfg.sandboxHookSocket) return [];
    /** @type {string[]} */
    const reopened = [];
    for (const rec of this.running()) {
      if (!existsSync(this.hooks.sessionDir(rec.name))) continue;
      try {
        await this.hooks.open(rec.name);
        reopened.push(rec.name);
      } catch (e) {
        log.warn(`${rec.name}: could not listen on its hook socket again: ${/** @type {Error} */ (e).message}`);
      }
    }
    if (reopened.length) log.info(`hook-socket: listening again for ${reopened.length} running session(s): ${reopened.join(', ')}`);
    return reopened;
  }

  /**
   * Make sure this session has a hook socket to report through, opening one if
   * there is not already.
   *
   * This used to warn and carry on, which was the wrong call. podman creates a
   * DIRECTORY for a bind-mount source that does not exist, so mounting a
   * missing socket does not fail loudly — it produces a container whose
   * /run/hub.sock is a directory, whose SessionStart hook cannot report, and
   * therefore a session with no conversation uuid. An unresumable session, made
   * quietly, which is the single failure this whole tool exists to prevent.
   *
   * So it is opened here instead. Warning about something we can fix is just
   * asking somebody else to go and fix it.
   *
   * @param {string} name
   * @returns {Promise<boolean>} whether the launch should mount it
   */
  async #ensureHookSocket(name) {
    if (!this.cfg.sandbox || !this.cfg.sandboxHookSocket) return false;
    // A socket file being there is not the question; something answering on it
    // is. The directory outlives a hub restart now, and so does the dead
    // socket in it, which this used to take for a live one and mount.
    // open() is a no-op for a socket this process is already serving.
    const socket = path.join(this.cfg.sandboxHookSocketDir, name, SOCKET_FILE);
    if (!this.hooks) {
      if (existsSync(socket)) return true;
      log.warn(
        `${name}: no hook socket at ${socket} and nothing here serves them — starting without it. ` +
          'The session will not record a conversation uuid, so it will not be resumable.',
      );
      return false;
    }
    try {
      await this.hooks.open(name);
      return true;
    } catch (e) {
      log.warn(`${name}: could not open a hook socket: ${/** @type {Error} */ (e).message}`);
      return false;
    }
  }

  /**
   * Verify Remote Control and record the outcome. Shared by the fresh-launch
   * path and by the resume-after-a-choice path, so a session that paused at
   * the dialog ends up in exactly the same state as one that never did.
   *
   * @param {string} name
   * @param {string} verb
   * @returns {Promise<{ online: boolean, url: string|null, detail: string, killed?: boolean, noLink?: boolean }>}
   */
  async #settleRemoteControl(name, verb) {
    if (!this.cfg.remoteControl) return { online: false, url: null, detail: 'remote control disabled' };

    // Answered without waiting: twice the timeout spent on a link the
    // credential cannot open, then "did not come online after retry", was what
    // a runner said about every session.
    const why = this.noRemoteControl.get(name);
    /** @type {{ online: boolean, url: string|null, detail: string, noLink?: boolean }} */
    const rc = why
      ? { online: false, url: null, detail: why, noLink: true }
      : await verifyRemoteControl(this.cfg, name);
    if (rc.online) {
      this.registry.upsert(name, { rcUrl: rc.url, detail: `${verb} · ${rc.detail}` });
      log.info(`${verb} ${name}: ${rc.detail}${rc.url ? ' ' + rc.url : ''}`);
      return rc;
    }

    // Remote Control never attached. Whether that is fatal depends on how the
    // operator drives sessions — with RC required we kill it so the slot frees
    // and the failure is loud; otherwise the session is still reachable over
    // SSH/tmux and killing it would destroy usable work.
    if (this.cfg.rcRequired) {
      killSession(name);
      if (this.cfg.sandbox) retireSandboxContainer(this.cfg, name);
      this.registry.upsert(name, { status: 'error', resumeOnBoot: false, detail: rc.detail, stoppedAt: Date.now() });
      log.warn(`${name}: ${rc.detail}; killed (FLEETWRIGHT_RC_REQUIRED=1)`);
      return { ...rc, killed: true };
    }
    if (rc.noLink) {
      this.registry.upsert(name, { detail: `${verb} · no Remote Control on this credential` });
      log.info(`${verb} ${name}: no Remote Control on this credential`);
      return rc;
    }
    this.registry.upsert(name, { detail: `${verb} · ${rc.detail}` });
    log.warn(`${name}: ${rc.detail} (session kept — reach it with \`tmux attach -t ${name}\`)`);
    return rc;
  }

  /**
   * A session parked at the dialog must not sit there forever if nobody
   * answers — that is the original silent hang wearing a different hat. After
   * the deadline, take the cheap recommended option and say so in the log.
   * @param {string} name
   * @param {string} verb
   */
  #armChoiceTimeout(name, verb) {
    const timer = setTimeout(() => {
      const waiting = this.awaitingChoice.get(name);
      if (!waiting) return;
      if (!readResumeDialog(name)) {
        this.awaitingChoice.delete(name);
        return; // answered elsewhere, or the session went away
      }
      log.warn(
        `${name}: nobody chose within ${Math.round(this.cfg.resumeAskTimeoutMs / 1000)}s — ` +
          'taking "resume from summary"',
      );
      answerResumeDialog(name, this.cfg.resumeChoiceUnattended);
      this.awaitingChoice.delete(name);
      this.registry.upsert(name, { detail: `${verb} (${this.cfg.resumeChoiceUnattended}, timed out)` });
      void this.#settleRemoteControl(name, verb);
    }, this.cfg.resumeAskTimeoutMs);
    timer.unref?.();
  }

  /**
   * @param {{ name: string, actor?: string|null }} opts
   * @returns {Result}
   */
  stop({ name, actor = null }) {
    this.reconcile();
    if (!isValidName(name)) return { ok: false, message: nameError(name) };

    const rec = this.registry.get(name);
    if (!hasSession(name)) {
      if (!rec) return { ok: false, message: `No session named "${name}".` };
      if (rec.status === 'running') {
        const updated = this.registry.upsert(name, {
          status: 'stopped',
          resumeOnBoot: false,
          detail: 'already gone',
          stoppedAt: Date.now(),
        });
        return { ok: true, message: `"${name}" had already ended.`, session: updated };
      }
      // Asked for explicitly, so it stays down through the next reboot.
      if (rec.resumeOnBoot) this.registry.upsert(name, { resumeOnBoot: false });
      return { ok: true, message: `"${name}" is not running.`, session: rec };
    }

    const killed = killSession(name);
    if (killed.status !== 0) {
      const detail = (killed.stderr || 'tmux kill-session failed').trim().slice(0, 300);
      return { ok: false, message: `Could not stop "${name}": ${detail}` };
    }
    this.#newLife(name);
    // WHAT WAITED TO BE TYPED INTO IT IS DROPPED, and the reply says how
    // many: a message that sat in line and then silently never arrived is
    // the one thing a queue must not do.
    const dropped = this.messages.drop(name, 'stopped');
    this.lastSubmit.delete(name);
    // The words a later engine would have been handed are for a session
    // that is running. A resume is Claude Code's own conversation again.
    this.firstMessages.delete(name);
    this.turnsWaiting.delete(name);
    // ASKED FOR, so nothing of the container is kept: a stop has always
    // discarded the console output, and says so below.
    if (this.cfg.sandbox) stopSandboxContainer(this.cfg, name);
    const updated = this.registry.upsert(name, {
      status: 'stopped',
      // Someone asked for this. It must NOT come back by itself at the next
      // boot — that is the difference between a stop and a crash.
      resumeOnBoot: false,
      detail: actor ? `stopped by ${actor}` : 'stopped',
      stoppedAt: Date.now(),
    });
    log.info(`stopped ${name}${actor ? ` (by ${actor})` : ''}`);
    return {
      ok: true,
      // Say this explicitly: the whole reason the record survives is so the
      // conversation can come back, and nobody should have to guess that.
      message: updated.uuid
        // SAYS WHAT STOPPING COSTS, at the moment it costs it. The single most
        // important fact for anybody who comes back later lived only in an MCP
        // tool description: stopping discards the console output. A beta
        // tester's past self stopped a session without knowing, and their
        // present self recovered the result only because the transcript
        // survives.
        ? `Stopped "${name}". Its conversation is kept — /resume ${name} brings it back.\n` +
          'Its console output is gone with the container; the transcript usually still has it.' + droppedNote(dropped)
        : `Stopped "${name}".${droppedNote(dropped)}`,
      session: updated,
    };
  }

  /**
   * Forget a session entirely. Stops it first if it is running, because a
   * record-less live session would just be re-adopted on the next reconcile.
   * @param {{ name: string }} opts
   * @returns {Result}
   */
  forget({ name }) {
    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    this.sweepBin();

    // FORGETTING IS NOW RECOVERABLE, and this was the one action in the
    // product that was not. It killed the session, dropped the record and
    // deleted both volumes, so a name typed one word wrong destroyed a
    // conversation and a workspace with no way back — while every other
    // mistake here is fixed by trying again.
    //
    // The session still stops and still disappears from every list. What
    // changes is that the volumes stay, for cfg.binTtlMs, and `restore` can
    // put the record back on top of them.
    if (this.cfg.binTtlMs > 0) {
      if (hasSession(name)) killSession(name);
      this.#newLife(name);
      this.messages.drop(name, 'stopped');
      this.lastSubmit.delete(name);
      if (this.cfg.sandbox) {
        void this.hooks?.close(name);
        // The CONTAINER stops; the VOLUMES stay. That is the whole
        // distinction: a stopped container costs nothing and a kept volume is
        // what makes the undo real.
        stopSandboxContainer(this.cfg, name);
      }
      const binned = this.registry.bin_(name);
      if (!binned) return { ok: false, message: `No session named "${name}".` };
      this.onForgotten?.(name);
      const days = Math.round(this.cfg.binTtlMs / 86_400_000);
      return {
        ok: true,
        message:
          `Forgot "${name}". It is out of the list and stopped, and its conversation and workspace ` +
          `are kept for ${days} day${days === 1 ? '' : 's'} — /restore ${name} brings it back.\n` +
          `/purge ${name} deletes it now, for good.`,
      };
    }

    return this.purge({ name });
  }

  /**
   * EVERY SESSION ONE PERSON STARTED HERE, forgotten, for when they have been
   * removed from the fleet (forget-person.js): stopped, out of the list and in
   * the bin, so an admin can still bring back work removed by mistake for the
   * bin's window, and nothing brings it back by itself.
   *
   * Marked stopped and to stay down BEFORE it is binned, because the bin keeps
   * the record as it was. A running session binned as `running` with
   * resumeOnBoot set came back out of the bin still saying so, and the next
   * reconcile and boot relaunched it with `--resume` as the person removed.
   *
   * Theirs is what its record says: started by `fleet:<their address>`, read
   * the one way every per-person store on this box reads it (emailFromActor).
   *
   * @param {string} email
   * @returns {string[]} the names binned
   */
  forgetOwner(email) {
    const who = normaliseEmail(email);
    if (!who) return [];
    const theirs = this.registry.list().filter((r) => emailFromActor(r.createdBy) === who).map((r) => r.name);
    /** @type {string[]} */
    const gone = [];
    for (const name of theirs) {
      this.registry.upsert(name, { status: 'stopped', resumeOnBoot: false, detail: 'its owner was removed from the fleet', stoppedAt: Date.now() });
      if (this.forget({ name }).ok) gone.push(name);
    }
    if (gone.length) log.info(`forgot ${gone.length} session(s) of somebody removed from the fleet: ${gone.join(', ')}`);
    return gone;
  }

  /**
   * Take a forgotten session back out of the bin.
   *
   * The volumes were never deleted, so this is a record move and nothing else
   * — which is why it can be honest about what comes back: the conversation
   * and the workspace exactly as they were, resumable.
   *
   * NAMED `restoreFromBin` and not `restore`: this class already has a
   * `restore()`, which is the boot-time one that brings back everything marked
   * resumeOnBoot. Two different questions, and one of them runs unattended at
   * start-up — the last place to discover a name collision.
   *
   * @param {{ name: string }} args
   */
  restoreFromBin({ name }) {
    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    this.sweepBin();
    if (this.registry.get(name)) {
      return { ok: false, message: `"${name}" is not in the bin — it is a live session.` };
    }
    const rec = this.registry.unbin(name);
    if (!rec) {
      return {
        ok: false,
        message: `Nothing named "${name}" is in the bin. /bin lists what is still recoverable.`,
      };
    }
    return {
      ok: true,
      message: `Restored "${name}". Resume it with /resume ${name}.`,
    };
  }

  /**
   * Delete for good — the old `/forget`, kept as its own word.
   *
   * Works on a live session and on a binned one, because the two cases are the
   * same intent ("I mean it") and making somebody forget first would be a step
   * that exists only to satisfy the model.
   *
   * @param {{ name: string }} args
   */
  purge({ name }) {
    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    if (hasSession(name)) killSession(name);
    this.messages.drop(name, 'stopped');
    this.lastSubmit.delete(name);

    let volumes = '';
    if (this.cfg.sandbox) {
      void this.hooks?.close(name);
      stopSandboxContainer(this.cfg, name);
      forgetLastOutput(this.cfg, name);
      const { removed, failed } = removeSandboxVolumes(this.cfg, name);
      removeDirectConfig(this.cfg, name);
      if (removed.length) volumes = `\nDeleted ${removed.length > 2 ? `${removed.slice(0, -1).join(', ')} and ${removed.at(-1)}` : removed.join(' and ')}.`;
      // Not fatal, and said out loud rather than swallowed: a volume left
      // behind is disk someone has to reclaim by hand, and silently succeeding
      // is how it goes unnoticed until the box fills up.
      if (failed.length) {
        volumes += `\nCould not delete ${failed.map((f) => `${f.volume} (${f.why})`).join(', ')}.`;
      }
    }

    this.firstMessages.delete(name);
    // What this machine kept to build its checkpoints from, where sessions
    // are not contained (a contained one's went with its volumes above).
    forgetCheckpoints(this.cfg, name);
    const had = this.registry.remove(name) || this.registry.dropBinned(name);
    if (had) this.onForgotten?.(name);
    return had
      ? { ok: true, message: `Deleted "${name}" for good. Its conversation cannot be resumed.${volumes}` }
      : { ok: false, message: `No session named "${name}".${volumes}` };
  }

  /** What is still recoverable, soonest to expire first. */
  binned() {
    this.sweepBin();
    return this.registry.binned(this.cfg.binTtlMs);
  }

  /**
   * Delete whatever has outstayed the window.
   *
   * Called from every path that touches the bin rather than only from a timer,
   * because a bin that is swept on a schedule the process may not live long
   * enough to reach is a bin that grows for ever. A timer runs it too, for the
   * box that is simply idle.
   */
  sweepBin() {
    if (this.cfg.binTtlMs <= 0) return 0;
    const expired = this.registry.expiredFromBin(this.cfg.binTtlMs);
    for (const name of expired) {
      if (this.cfg.sandbox) removeSandboxVolumes(this.cfg, name);
      removeDirectConfig(this.cfg, name);
      forgetCheckpoints(this.cfg, name);
      this.registry.dropBinned(name);
      log.info(`bin: ${name} passed its recovery window and was deleted`);
    }
    return expired.length;
  }

  /**
   * Last lines of a session's pane. Read-only — used by the web UI to show
   * what a session is doing, and by /status.
   * @param {string} name
   * @param {number} lines
   */
  peek(name, lines = 40) {
    if (!isValidName(name) || !hasSession(name)) return null;
    return capturePane(name, lines);
  }

  /**
   * Answer a prompt the session is showing, by ordinal.
   *
   * NEVER free text. `send-keys` into a Claude Code pane reaches `!` bash
   * mode, slash commands, and a root shell after one Ctrl-C — so a reply that
   * carried text would be strictly worse than the shell string design.md §5
   * forbids, because it would look bounded and would not be. What crosses this
   * boundary is a single digit, and it is only sent after the pane is read and
   * confirmed to be offering that option right now.
   *
   * @param {string} name
   * @param {number} option 1..9
   * @param {string|null} [expectedPromptId] refuse if the screen has moved on
   * @returns {{ ok: boolean, message: string }}
   */
  answer(name, option, expectedPromptId = null) {
    const rec = this.registry.get(name);
    if (!rec) return { ok: false, message: `No session called "${name}".` };
    if (!hasSession(name)) return { ok: false, message: `"${name}" is not running.` };

    const prompt = readPrompt(capturePane(name, 80));
    if (!prompt) {
      // Read the pane rather than trusting the record: "waiting" is a fact
      // about the screen a fraction of a second ago, and answering a question
      // that is no longer being asked is exactly what this guards.
      return { ok: false, message: `"${name}" is not asking anything right now.` };
    }

    if (expectedPromptId) {
      const live = promptId(name, prompt);
      if (live !== expectedPromptId) {
        // THE TEMPORAL HOLE. A notification tapped four minutes late would
        // otherwise send "2" to whatever dialog is on screen now — a different
        // question, answered confidently, by somebody who never saw it.
        return {
          ok: false,
          message:
            `"${name}" has moved on to a different question since that was sent. ` +
            'Nothing was answered — look at it again.',
        };
      }
    }

    const offered = prompt.options.find((o) => o.index === option);
    if (!offered) {
      const list = prompt.options.map((o) => o.index).join(', ') || 'none';
      return { ok: false, message: `Option ${option} is not on offer. Showing: ${list}.` };
    }

    // One digit, then Enter. `-l` is literal, so even a digit cannot be read
    // as a key name.
    sendKeys(name, ['-l', String(option)]);
    sendKeys(name, ['Enter']);
    log.info(`answer: ${name} option ${option}`);
    return { ok: true, message: `Answered "${name}" with ${option}: ${offered.label}` };
  }

  /**
   * A lifecycle hook fired inside a session, arriving over its own socket.
   *
   * The phase is what a person needs to know — working, waiting on them,
   * back at its prompt — and src/core/activity.js is the one place an event
   * is turned into one. SessionStart clears rather than sets: a new life of
   * the container starts with the pane as the only witness, as it did before
   * these events existed, until the CLI says something.
   *
   * The context rides along when the hook could read it, and is kept from the
   * last event that carried one: a Notification that says nothing about the
   * window must not erase what the Stop before it said.
   *
   * The cost rides along the same way (src/core/spent.js), and is written to
   * the record when it changes — which is once per pause, not once per tool
   * call — so it is still there after the container and this process are
   * both gone.
   *
   * @param {{ name: string, event: string, detail?: string|null, at?: number,
   *   context?: import('./context-usage.js').ContextUsage|null,
   *   spent?: import('./spent.js').Spent|null,
   *   turn?: import('../fleet/protocol/engines.js').TurnEnded|null }} e
   *   `turn` is how an engine's turn ended, from its runner (TurnEnded)
   * @returns {{ ok: boolean, message?: string, phase?: string|null }}
   */
  recordEvent({ name, event, detail = null, at = Date.now(), context = null, spent = null, turn = null }) {
    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    // ONE WAY A TURN ENDS, whichever engine it was (docs/engines.md). The
    // runner says so itself; Claude Code's two hooks are read as the same
    // thing. Kept on the record, so why a session stopped is still there
    // after this process is not, and a turn that ended on a limit is looked
    // at for whether the member's next engine takes over.
    const ended = event === 'TurnEnded' ? turn : this.#onClaude(name) ? turnFromHook(event, detail) : null;
    if (event === 'TurnEnded' && !ended) return { ok: false, message: 'That is not how a turn ends.' };
    if (ended) {
      const rec = this.registry.get(name);
      // The runner names its own engine, and the record says which engine
      // this pane is. A turn reported for any other is not this session's.
      const on = rec?.engines?.[rec.engineAt ?? 0]?.engine ?? DEFAULT_ENGINE;
      if (rec && ended.engine === on) {
        this.registry.upsert(name, { turn: { ...ended, at } });
        // NOT SIGNED IN, SAID BY THE ENGINE ITSELF: a sign-in this box was told
        // of for this member has ended, and is written down as that, so the
        // box stops saying it is signed in (docs/engines.md, "What a machine
        // reports"). Not for an engine on a key, which has no sign-in.
        // A session of a person's own (v25) ends their own sign-in, kept
        // under their tag (engine-signin.js, signinOwnerOf).
        const owner = signinOwnerOf(rec);
        if (ended.reason === 'auth' && owner && providerOf(rec.engines?.[rec.engineAt ?? 0] ?? { engine: on }) === null) {
          this.engineSignins?.ended(owner, ended.engine);
        }
        if (HANDS_ON.includes(ended.reason)) void this.handOn(name, ended).catch((e) => log.warn(`engines: ${name} could not be handed on`, e));
      }
    }
    if (spent) {
      const rec = this.registry.get(name);
      if (rec && JSON.stringify(rec.spent ?? null) !== JSON.stringify(spent)) this.registry.upsert(name, { spent });
    }
    if (event === 'SessionStart') {
      this.activity.delete(name);
      return { ok: true, phase: null };
    }
    const phase = phaseFor(event, detail);
    const prev = this.activity.get(name);
    if (!phase) {
      if (context && prev) this.activity.set(name, { ...prev, context });
      return { ok: true, phase: null };
    }
    this.activity.set(name, { phase, event, detail, at, context: context ?? prev?.context ?? null });
    // IT TOOK A PROMPT: what a message typed into it is confirmed by.
    if (event === 'UserPromptSubmit') this.lastSubmit.set(name, at);
    // BACK AT ITS PROMPT: the next message waiting for it, if one is
    // (`send`, messages.js). Its own word that it is at rest, heard the
    // moment it says so, which is why the queue lives in this process.
    if (phase === 'ready') this.messages.onReady(name);
    // A TURN JUST ENDED, so its archive has something new (core/archive.js,
    // ArchivePacer). From working only: a second Notification while already
    // at the prompt is not another turn.
    if (prev?.phase === 'working' && (phase === 'ready' || phase === 'awaiting')) {
      // Each on its own: one that throws does not cost the others their turn.
      for (const told of this.pauseListeners) {
        try {
          told(name);
        } catch (e) {
          log.warn(`hook: ${name} pause handler failed`, e);
        }
      }
    }
    this.phases.set(name, advancePhases(this.phases.get(name), phase, at));
    // Working is every tool call; the two that change what a person does
    // are the ones worth a line.
    if (phase !== 'working') log.info(`hook: ${name} ${event}${detail ? ` ${detail}` : ''} → ${phase}`);
    return { ok: true, phase };
  }

  /** Is this session's pane Claude Code's own? A session that names no engines is. @param {string} name */
  #onClaude(name) {
    const rec = this.registry.get(name);
    return (rec?.engines?.[rec.engineAt ?? 0]?.engine ?? DEFAULT_ENGINE) === DEFAULT_ENGINE;
  }

  /**
   * One engine could not go on, and the member names another this box runs:
   * write down where things stand, and start the next one in the same
   * session (docs/engines.md, "At a limit").
   *
   * THE SESSION STAYS THE SESSION. Same name, same workspace, same socket,
   * same task: only the pane's process changes, and the record says which
   * engine it is on now and why the last one stopped.
   *
   * ONE MOVE AT A TIME, AND NO ENDING LOST. Two reports of the same turn, or
   * the next engine stopping while the move to it is still finishing, must
   * not start two panes: `handingOn` holds the name until the launch is
   * over. A report that arrives in that time is kept and looked at when the
   * move is done. It used to be dropped, so a member whose second engine
   * stopped in its first seconds (not signed in, or Claude Code at its limit
   * while its Remote Control link was still awaited) stayed on that engine
   * and the third was never tried. A kept report about an engine the pane
   * has left moves nothing, as any late report does (nextEngine).
   *
   * @param {string} name
   * @param {import('../fleet/protocol/engines.js').TurnEnded} turn
   * @returns {Promise<Result|null>} null when nothing was handed on
   */
  async handOn(name, turn) {
    const rec = this.registry.get(name);
    if (!rec?.engines || rec.status !== 'running') return null;
    if (this.handingOn.has(name)) {
      this.turnsWaiting.set(name, turn);
      return null;
    }
    const from = rec.engineAt ?? 0;
    const to = nextEngine(rec, turn, boxEngines(this.cfg), boxApiProviders(this.cfg));
    if (to < 0) {
      if (HANDS_ON.includes(turn.reason)) log.info(`engines: ${name} stopped on ${turn.engine} (${turn.reason}) and its member names no engine after it that this box runs`);
      return null;
    }
    this.handingOn.add(name);
    try {
      const next = rec.engines[to];
      const first = this.firstMessages.get(name) ?? null;
      // What the pane says now, before it is gone.
      const pane = this.peek(name, 80);
      const checkout = checkoutFacts(this.cfg, name, rec.taskBranch ?? null) ?? checkoutFacts(this.cfg, name, null);
      const note = handoffNote({ turn, next, taskId: rec.taskId ?? null, taskBranch: rec.taskBranch ?? null, firstMessageHeld: first !== null, checkout, pane: pane ? pane.slice(-HANDOFF_TAIL * 2) : null, at: Date.now() });
      const wrote = writeFile(this.cfg, name, HANDOFF_FILE, note, rec);
      if (!wrote.ok) log.warn(`engines: ${name}: could not write ${HANDOFF_FILE}: ${wrote.text}`);
      // ON THE TASK'S OWN BRANCH, AND ONLY THERE, it is also committed, as
      // that one file. A checkout on any other branch is somebody's work in
      // a place this was not told about. Compared as the full ref, so a tag
      // of the same name does not hide the branch (files.js).
      let committed = false;
      if (checkout && rec.taskBranch && checkout.ref === `refs/heads/${rec.taskBranch}`) {
        const c = commitHandoff(this.cfg, name, checkout.where, rec.taskBranch, note);
        committed = c.ok;
        if (!c.ok) log.warn(`engines: ${name}: ${HANDOFF_FILE} was written and not committed: ${c.text}`);
      }

      // In flight from here, so the pass that marks a session with no pane
      // as ended leaves this one alone until the next engine's pane is up.
      this.inFlight.add(name);
      if (hasSession(name)) killSession(name);
      if (this.cfg.sandbox) stopSandboxContainer(this.cfg, name);
      const log_ = [...(rec.engineLog ?? []), { at: Date.now(), from: turn.engine, to: next.engine, reason: turn.reason }].slice(-8);
      const launched = await this.#launch({
        name,
        cwd: rec.cwd,
        actor: rec.createdBy ?? null,
        resumeUuid: null,
        verb: `handed on from ${turn.engine}`,
        skipPermissions: rec.skipPermissions ?? null,
        prompt: continuationMessage(first, turn.engine),
        engines: rec.engines,
        engineAt: to,
        handedOn: true,
      });
      if (launched.ok) {
        this.registry.upsert(name, { engineLog: log_ });
        log.info(`engines: ${name} handed on from ${turn.engine} to ${next.engine} (${turn.reason})${committed ? `, ${HANDOFF_FILE} committed` : ''}`);
      } else {
        // The next engine did not start. The record says the session is on
        // the engine that stopped, which is true, and why.
        this.registry.upsert(name, { engineAt: from, detail: `${turnWords(turn)} ${next.engine} could not be started: ${launched.message}`.slice(0, 300) });
      }
      return launched;
    } finally {
      this.handingOn.delete(name);
      this.inFlight.delete(name);
      // What was reported while this move was in flight, now that the record
      // says which engine the pane is on.
      const waiting = this.turnsWaiting.get(name);
      this.turnsWaiting.delete(name);
      if (waiting) void this.handOn(name, waiting).catch((e) => log.warn(`engines: ${name} could not be handed on`, e));
    }
  }

  /**
   * Record a conversation uuid reported by the SessionStart hook. This is what
   * makes resume reliable: claude hands the hook its own session_id and
   * transcript path, so the uuid is authoritative rather than scraped.
   * The transcript path is kept when the hook ran ON THIS BOX and named a file
   * this process can read — an unsandboxed session — so `list()` can say how
   * full the window is. A sandboxed session's hook sends none (its path is the
   * container's), and every SessionStart re-records, so a session that moves
   * between the two never keeps a path from its other life.
   *
   * @param {{ name: string, cwd?: string|null, uuid: string, title?: string|null, transcriptPath?: unknown }} opts
   */
  recordUuid({ name, cwd = null, uuid, title = null, transcriptPath = null }) {
    if (!isValidName(name)) return { ok: false, message: nameError(name) };
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(uuid)) return { ok: false, message: `Not a conversation uuid: ${uuid}` };
    // A title from the hook is the best one available — it is what the person
    // actually typed — so it wins over the directory-name fallback. It does not
    // overwrite one somebody set on purpose.
    const clean = cleanTitle(title);
    const existing = this.registry.get(name);
    // ABOUT A SESSION THIS BOX STARTED, and no more than which conversation it
    // is on. The report is the session's word, and on the HTTP path anybody on
    // the box could send it: it made records for names that never existed, moved
    // a record's working directory, which its next resume opens and trusts, and
    // pointed its transcript at another session's, which its archive then took
    // (seventh audit). So it names a record the hub already has, never moves its
    // cwd, and a transcript counts only inside the session's own directory.
    if (!existing) return { ok: false, message: `There is no session called "${name}" on this box.` };
    const transcript = ownTranscript(this.cfg, name, cleanTranscriptPath(transcriptPath));
    if (existing?.transcriptPath && existing.transcriptPath !== transcript) {
      this.contexts.forget(existing.transcriptPath);
      this.spentReader.forget(existing.transcriptPath);
    }
    const rec = this.registry.upsert(name, {
      uuid,
      status: hasSession(name) ? 'running' : 'stopped',
      transcriptPath: transcript,
      ...(cwd && !existing.cwd ? { cwd } : {}),
      ...(clean && !existing?.titlePinned ? { title: clean } : {}),
    });
    log.info(`hook: ${name} → ${uuid}`);
    return { ok: true, message: 'recorded', session: rec };
  }

  // --- boot restore -------------------------------------------------------

  /**
   * Bring back sessions that were running when this box (or this hub) went
   * down. Called once at startup.
   *
   * The distinction that makes this safe is the resumeOnBoot flag, not the
   * status: a session someone stopped on purpose has resumeOnBoot false and is
   * left alone, while one that vanished on its own is flagged by reconcile and
   * comes back. Keying off a flag rather than off "status is still running"
   * makes this independent of whether reconcile has run yet — which matters,
   * because the periodic reconcile can fire while a slow restore is still
   * working through its list.
   *
   * @returns {Promise<{ restored: string[], skipped: Array<{name: string, why: string}> }>}
   */
  async restore() {
    this.registry.drainSpool();

    /** @type {string[]} */
    const restored = [];
    /** @type {Array<{name: string, why: string}>} */
    const skipped = [];
    const live = new Set(listSessions());
    const alreadyCounted = this.#countAgainstCap(live);

    // Oldest first, so the cap is spent on the longest-lived sessions rather
    // than whichever happened to be written last.
    const candidates = this.registry
      .list()
      .filter((r) => !live.has(r.name) && (r.status === 'running' || r.resumeOnBoot === true))
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const rec of candidates) {
      if (!rec.uuid) {
        // Not an error worth shouting about: the session existed but never got
        // far enough for the hook to fire. Recording it as stopped keeps it in
        // the list as a name you can start fresh.
        this.registry.upsert(rec.name, {
          status: 'stopped',
          resumeOnBoot: false,
          detail: 'not restored: no recorded conversation',
        });
        skipped.push({ name: rec.name, why: 'no recorded conversation uuid' });
        continue;
      }
      const room = this.capacity(restored.length + alreadyCounted);
      if (room.free <= 0) {
        // Leave resumeOnBoot set: it did not come back because the box was
        // full, not because anyone decided it should stay down, so the next
        // start is still entitled to bring it back.
        this.registry.upsert(rec.name, { status: 'stopped', detail: `not restored: ${room.why}` });
        skipped.push({ name: rec.name, why: `no room (${room.bound})` });
        continue;
      }

      // Hold the name for the duration so a concurrent reconcile cannot see a
      // half-launched session and mark it ended.
      this.inFlight.add(rec.name);
      try {
        // Its owner's way out first, as a launch does: after an upgrade from
        // one shared network, that person's network may not exist yet.
        //
        // ITS LIST FROM EVERY SESSION OF THEIRS BEING BROUGHT BACK, not only
        // the ones already back: worked out per session, it grew with each
        // one restored, so their proxy was replaced once a session and each
        // replacement cut the tunnels of the ones restored before it.
        // Less the ones that will not be brought back, for want of a
        // conversation or an engine this box still runs.
        const theirs = candidates
          .filter((c) => c.uuid && ownerTag(c.createdBy ?? null) === ownerTag(rec.createdBy ?? null) && !this.#notRun(c.name, c.engines?.[c.engineAt ?? 0] ?? null))
          .flatMap((c) => c.engines ?? []);
        // THE ENGINE IT WAS ON, as a resume would launch it: never Claude Code
        // in its place without a word, and not at all when this box no
        // longer runs it, which is said on the session as a failed restore is.
        const engine = rec.engines?.[rec.engineAt ?? 0] ?? null;
        const refused = this.#notRun(rec.name, engine);
        if (refused) {
          this.registry.upsert(rec.name, { status: 'error', resumeOnBoot: false, detail: `restore failed: ${refused}` });
          skipped.push({ name: rec.name, why: refused });
          continue;
        }
        const way = this.cfg.sandbox ? await ensureEgress(this.cfg, rec.createdBy ?? null, { hosts: () => this.#engineHosts(rec.createdBy ?? null, theirs) }) : null;
        if (way?.modeChanged) this.#proxyModeChanged(rec.createdBy ?? null);
        if (way && !way.ok) {
          this.registry.upsert(rec.name, { status: 'error', resumeOnBoot: false, detail: `restore failed: ${way.message}` });
          skipped.push({ name: rec.name, why: way.message ?? 'egress setup failed' });
          continue;
        }
        const command = buildCommand(this.cfg, {
          name: rec.name,
          resumeUuid: rec.uuid,
          skipPermissions: rec.skipPermissions ?? null,
          // Opened, like a launch. Left to its default this mounted a socket
          // nothing had made, which podman turns into an empty directory: a
          // session brought back after a reboot with no hook and no broker.
          hookSocket: await this.#ensureHookSocket(rec.name),
          owner: rec.createdBy ?? null,
          egress: way,
          engine,
          // A session as nobody's member on its owner's own engine home, as a launch puts it.
          ownEngines: !rec.member,
          // And in a tree, its tool, as a launch gives it.
          tree: rec.tree ?? null,
          remoteControl: onRunner(this.cfg) || this.noRemoteControl.has(rec.name) ? false : null,
        });
        this.#newLife(rec.name);
        this.#clearLastLife(rec.name);
        const spawned = newSession({ name: rec.name, cwd: rec.cwd || this.cfg.workdir, command, nice: this.cfg.sessionNice });
        if (spawned.status !== 0 || !hasSession(rec.name)) {
          const why = (spawned.stderr || 'tmux new-session failed').trim().slice(0, 200);
          this.registry.upsert(rec.name, { status: 'error', resumeOnBoot: false, detail: `restore failed: ${why}` });
          skipped.push({ name: rec.name, why });
          continue;
        }
        // Said as what happened: Claude Code takes its conversation back,
        // and an engine behind the runner starts a new one (#launch).
        const fresh = engine && engine.engine !== DEFAULT_ENGINE ? (ENGINES[/** @type {keyof typeof ENGINES} */ (engine.engine)]?.says ?? engine.engine) : null;
        this.registry.upsert(rec.name, {
          status: 'running',
          resumeOnBoot: false,
          // And brought back at boot is launched again: what it reaches now
          // is what the box gives it now, as a launch records it.
          egress: egressFact(this.cfg),
          detail: fresh ? notResumed(fresh) : `restored (--resume ${rec.uuid})`,
        });
        restored.push(rec.name);
        log.info(fresh ? `restored ${rec.name} in ${rec.cwd} on ${fresh}; its conversation was not resumed` : `restored ${rec.name} (--resume ${rec.uuid}) in ${rec.cwd}`);
      } finally {
        this.inFlight.delete(rec.name);
      }
    }

    // One shared pass over everything just launched — they render their resume
    // dialogs in parallel, so this keeps boot short even with several sessions.
    // Nobody is present at boot, so this takes the configured unattended choice
    // rather than parking sessions at the dialog waiting for an answer.
    if (restored.length) await dismissResumeDialogs(this.cfg, restored, this.cfg.resumeChoiceUnattended);

    // Remote Control is verified opportunistically for restored sessions: the
    // session is already useful over tmux, so a slow RC attach must not hold
    // startup. Failures are logged, never fatal.
    if (this.cfg.remoteControl && !onRunner(this.cfg)) {
      for (const name of restored) {
        if (this.noRemoteControl.has(name)) continue;
        const rc = await verifyRemoteControl(this.cfg, name);
        if (rc.online) this.registry.upsert(name, { rcUrl: rc.url, detail: `restored · ${rc.detail}` });
        else log.warn(`restore ${name}: ${rc.detail}`);
      }
    }

    return { restored, skipped };
  }
}

/** @param {string} s */
function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * What the requester sees when a resume stops to ask. Leads with the age and
 * token count, because that is the whole reason there is a choice: resuming a
 * 350k-token conversation in full can eat a serious share of a usage limit,
 * and the summary option exists precisely to avoid that.
 *
 * @param {string} name
 * @param {import('./claude.js').ResumeDialog} dialog
 */
function renderDialogPrompt(name, dialog) {
  const lines = [`"${name}" is waiting for you to choose how to resume.`, ''];
  if (dialog.info) lines.push(dialog.info, '');
  if (dialog.options.length) {
    lines.push(...dialog.options.map((o) => `  ${o}`), '');
  }
  lines.push(
    `/resume ${name} summary   — resume from a summary (recommended, cheapest)`,
    `/resume ${name} full      — resume the full conversation as-is`,
    '',
    'The session is held at this prompt until you pick.',
  );
  return lines.join('\n');


}

/**
 * A transcript path from a session's own report, kept only when it is inside
 * that session's own directory, where a direct session's Claude keeps its
 * conversations (direct-config.js), followed through any link to where it
 * really is. Anywhere else is another session's, or nobody's, and its archive
 * and its context reading would have taken it as this one's (seventh audit).
 *
 * @param {import('../config.js').Config} cfg @param {string} name @param {string|null} transcript
 * @returns {string|null}
 */
function ownTranscript(cfg, name, transcript) {
  if (!transcript) return null;
  const dir = directConfigDir(cfg, name);
  const inside = (/** @type {string} */ p, /** @type {string} */ root) => p.startsWith(root + path.sep);
  if (!inside(path.resolve(transcript), path.resolve(dir))) return null;
  try {
    if (existsSync(transcript) && !inside(realpathSync(transcript), realpathSync(dir))) return null;
  } catch {
    return null;
  }
  return transcript;
}
