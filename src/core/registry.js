// Persistent record of every session the hub knows about, as one JSON file
// written atomically (temp + rename).
//
// Why not SQLite: the entire dataset is a few dozen small records that only
// this process writes. A JSON file keeps fleetwright at zero runtime
// dependencies and zero build step, which is the whole portability promise —
// a coworker clones the repo and runs it. If this ever needs concurrent
// writers or history, every access already goes through this module, so
// swapping the storage out is contained here.
//
// The record OUTLIVES the tmux session on purpose. tmux is the truth about
// what is running now; this file is the truth about what can be resumed. A
// stopped session keeps its conversation uuid and cwd so `/resume <name>`
// still works days and reboots later.

import { readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { CHECKPOINT_MINUTES } from '../fleet/protocol/checkpoint.js';

/**
 * @typedef {object} SessionRecord
 * @property {string} name
 * @property {string} cwd
 * @property {string|null} uuid           Claude conversation uuid, from the SessionStart hook
 * @property {'running'|'stopped'|'error'} status
 * @property {boolean} resumeOnBoot       ended without anyone asking → bring it back
 * @property {boolean|null} skipPermissions  per-session override; null = use the global setting
 * @property {string|null} title          what the session is about, for people; the name is the identity
 * @property {boolean} [titlePinned]      set by hand, so nothing derived overwrites it
 * @property {string|null} [brief]         a sentence of context, written by a person at start
 * @property {string|null} [profile]       the NAME of the profile it was started with, never its content — the watcher reads it to say whose "back at its prompt" is news
 * @property {boolean} [tasked]          whether it was started on a task in words (protocol v7) — a flag for the same watcher, never the words
 * @property {string|null} [member]      the member it runs as, by id, when it was started as one (docs/members.md); `createdBy` is then that member's account
 * @property {string|null} [memberName]  that member's name, as the coordinator's record had it
 * @property {string|null} [memberRole]  and its role
 * @property {string|null} [startedBy]   who asked for a member's session, as `fleet:<address>`
 * @property {string|null} [taskId]      the fleet's task this session is work on, when it is (docs/tasks.md)
 * @property {string|null} [taskBranch]  the branch that task's sessions are told
 * @property {string|null} [tree]        the tree it is in, when its person let it start sessions (docs/session-trees.md): what its asks to the fleet are held to
 * @property {number|null} [treeDepth]   how far below its person's own session it is; null for that session itself
 * @property {string|null} [treeParent]  the session that started it, as `<machine>/<name>`
 * @property {Array<{ engine: string, model?: string }>|null} [engines]  the member's engines, in order, when the start named them (docs/engines.md)
 * @property {number} [engineAt]  which of them this session's pane is on
 * @property {Array<{ at: number, from: string, to: string, reason: string }>} [engineLog]  each time one engine handed on to the next, the last eight
 * @property {(import('../fleet/protocol/engines.js').TurnEnded & { at: number })|null} [turn]  how its last turn ended
 * @property {string|null} [secret]        the NAME of the secret it was granted at start, never its value — the credential broker reads it to scope a runtime fetch to what was granted
 * @property {boolean|null} [boxSecrets]   whether this box's own named secrets may answer that fetch, as the coordinator decided from who administers the box (protocol v14); null when nobody said, which for a fleet session is no (secret-store.js boxSecretsServed)
 * @property {string|null} [account]       whose Claude account was seeded: an email, or "shared"
 * @property {string|null} detail         last human-readable outcome
 * @property {string|null} rcUrl          claude.ai/code URL, when Remote Control came online
 * @property {string|null} [transcriptPath]  where the CLI writes this conversation, when its hook ran on this box and said; the hub reads the window's size off it
 * @property {import('./spent.js').Spent|null} [spent]  what the conversation has cost, as Claude Code counted it, when a hook inside its sandbox last carried the figure — kept so it is still known once the container is gone
 * @property {string|null} [archive]       the private repository it is pushed to before it goes, as owner/repo — the starter's linked archive, fixed at start (src/core/archive.js)
 * @property {string|null} [archiveBranch] the branch of its own it is pushed to there
 * @property {number|null} [archiveAt]     when the last push was tried
 * @property {boolean|null} [archiveOk]    whether it landed
 * @property {string|null} [archiveText]   what happened, in a sentence
 * @property {string|null} [archiveCommit] the commit the branch points at after the last push that landed
 * @property {string|null} [checkpointBranch]  the branch its checkout is committed and pushed to on an interval, when the start named one (src/core/checkpoint.js); fixed at start
 * @property {number} [checkpointEvery]     minutes between those checkpoints
 * @property {boolean} [checkpointPublic]   whether the start was signed to let them go to a public repository
 * @property {string|null} [checkpointRepo]  the one repository they go to, as owner/repo: pinned by the first pass that found a checkout, from its origin, and never changed after
 * @property {string|null} [checkpointWhere] where in the workspace that checkout was, `.` for its top
 * @property {number|null} [checkpointAt]    when the last pass ended
 * @property {boolean|null} [checkpointOk]   `true` pushed or nothing new; `false` could not; null nothing to say yet (no pass, or no checkout yet)
 * @property {number|null} [checkpointPushedAt]  when a push last landed, kept across later failures
 * @property {string|null} [checkpointCommit]    the branch's tip after that push
 * @property {string|null} [checkpointWhy]   why the last pass pushed nothing, from a fixed list (protocol/checkpoint.js CHECKPOINT_WHY), or null
 * @property {string|null} [checkpointText]  this machine's sentence about the last pass
 * @property {'allowlist'|'observe'|'open'|'none'|null} [egress]  what it was last launched with on the internet (egress.js egressFact), written at every launch; null for a record from before it was
 * @property {Array<{ id: string, by: string, bytes: number, at: number }>} [queued]  the messages waiting to be typed into it (`send`, protocol 34): who sent each, how big and when, and NEVER the words, which are in the hub's memory only. Here so a hub that restarts can say what it lost (core/messages.js, recover)
 * @property {string|null} createdBy      e.g. "telegram:12345", "web", "cli"
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number|null} stoppedAt
 */

const VERSION = 1;
/**
 * What a start from the fleet says about a session, which its record carries
 * from its first write (upsert). And its place in a tree
 * (docs/session-trees.md), which decides whether the session may ask the
 * fleet for sessions of its own and in which tree: on the record from its
 * first write, so its first ask finds it.
 */
const FROM_THE_FLEET = Object.freeze(['member', 'memberName', 'memberRole', 'startedBy', 'taskId', 'taskBranch', 'tree', 'treeDepth', 'treeParent']);

export class Registry {
  /** @param {{ stateFile: string, spoolFile: string }} opts */
  constructor({ stateFile, spoolFile }) {
    this.stateFile = stateFile;
    this.spoolFile = spoolFile;
    /** @type {Map<string, SessionRecord>} */
    this.sessions = new Map();
    /**
     * Forgotten, but not yet gone.
     *
     * `/forget` was the only action in this product with no undo: it killed
     * the session, dropped the record and deleted both volumes, so a name
     * typed one word wrong destroyed a conversation and a workspace with no
     * way back. Everything else here is recoverable by trying again.
     *
     * A binned record is the same SessionRecord with `deletedAt` on it. The
     * VOLUMES ARE LEFT ON DISK — that is the whole feature, and it is also the
     * cost: a bin holds real bytes for real days. sweepBin() is what makes
     * that bounded, and it has to actually run rather than be intended.
     * @type {Map<string, SessionRecord & { deletedAt: number }>}
     */
    this.bin = new Map();
    this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8'));
      for (const rec of raw.sessions || []) {
        if (rec && typeof rec.name === 'string') this.sessions.set(rec.name, rec);
      }
      // Absent in a file written by an older build, which is exactly right:
      // nothing was ever binned, so the bin is empty.
      for (const rec of raw.bin || []) {
        if (rec && typeof rec.name === 'string') this.bin.set(rec.name, rec);
      }
      log.info(
        `registry: loaded ${this.sessions.size} session record(s)` +
          `${this.bin.size ? ` and ${this.bin.size} in the bin` : ''} from ${this.stateFile}`,
      );
    } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      if (err.code === 'ENOENT') {
        log.info(`registry: no state at ${this.stateFile} — starting empty`);
      } else {
        // A corrupt state file must not stop the hub from running: the sessions
        // it describes may be long gone, but the box may have live tmux
        // sessions right now that reconcile() would otherwise never adopt.
        // Keep the bad file for forensics rather than overwriting it blind.
        log.error(`registry: ${this.stateFile} is unreadable (${err.message}) — starting empty`);
        try {
          renameSync(this.stateFile, `${this.stateFile}.corrupt-${Date.now()}`);
        } catch { /* best effort */ }
      }
    }
  }

  save() {
    const dir = path.dirname(this.stateFile);
    mkdirSync(dir, { recursive: true });
    const body = JSON.stringify(
      { version: VERSION, savedAt: Date.now(), sessions: [...this.sessions.values()], bin: [...this.bin.values()] },
      null,
      2,
    );
    // Temp + rename inside the same directory, so a reader never sees a
    // half-written file and a crash mid-write leaves the previous state intact.
    const tmp = `${this.stateFile}.tmp-${process.pid}`;
    writeFileSync(tmp, body);
    renameSync(tmp, this.stateFile);
  }

  /** @param {string} name */
  get(name) {
    return this.sessions.get(name) || null;
  }

  /** @returns {SessionRecord[]} newest first */
  list() {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** @param {string} name @returns {boolean} */
  has(name) {
    return this.sessions.has(name);
  }

  /**
   * Create or update a record. Only the supplied fields change, so a partial
   * update (say, just the uuid arriving from the hook) never clobbers the rest.
   * @param {string} name
   * @param {Partial<SessionRecord>} patch
   * @returns {SessionRecord}
   */
  upsert(name, patch) {
    const now = Date.now();
    const existing = this.sessions.get(name);
    /** @type {SessionRecord} */
    const rec = existing
      ? { ...existing, ...patch, name, updatedAt: now }
      : {
          name,
          cwd: patch.cwd || process.cwd(),
          uuid: patch.uuid ?? null,
          status: patch.status || 'stopped',
          resumeOnBoot: patch.resumeOnBoot ?? false,
          skipPermissions: patch.skipPermissions ?? null,
          title: patch.title ?? null,
          brief: patch.brief ?? null,
          profile: patch.profile ?? null,
          tasked: patch.tasked ?? false,
          secret: patch.secret ?? null,
          // And whether this box's own secrets may answer it: dropped here, a
          // fresh start's `yes` was lost and its session read as one nobody
          // had said anything about.
          boxSecrets: patch.boxSecrets ?? null,
          // Where it is pushed before it goes. Named here like every field a
          // FIRST upsert may carry: this branch builds the record from a list,
          // and a field left off it is dropped on a fresh start without a word.
          archive: patch.archive ?? null,
          // What it was launched with on the internet (docs/egress.md),
          // named here for the reason `archive` is: a fresh start writes it
          // in its first upsert, and dropped there the session read Unknown
          // until it was launched again.
          egress: patch.egress ?? null,
          // The member's engines and which one the pane is on, when the
          // start named them (docs/engines.md). Named here for the reason
          // `archive` is: dropped on a fresh start, the session would read
          // as one that names no engines, and nothing would be handed on.
          ...(patch.engines ? { engines: patch.engines, engineAt: patch.engineAt ?? 0 } : {}),
          // The checkpoint setting a start was signed with (checkpoint.js).
          // Named here for the reason `archive` is: dropped on a fresh start,
          // the session would run with checkpoints its person asked for and
          // never take one, and nothing anywhere would say so.
          ...(patch.checkpointBranch
            ? {
                checkpointBranch: patch.checkpointBranch,
                checkpointEvery: patch.checkpointEvery ?? CHECKPOINT_MINUTES.default,
                checkpointPublic: patch.checkpointPublic === true,
                ...(patch.checkpointRepo ? { checkpointRepo: patch.checkpointRepo } : {}),
              }
            : {}),
          // Which member it runs as, who asked, and which task it is on, when
          // the fleet's start says (docs/members.md, docs/tasks.md). Named
          // here for the reason `engines` is. They used to arrive in a second
          // write, after the start had answered, and a first engine that
          // stopped before then was handed on from a record that named no
          // task (sessions.js, start).
          ...Object.fromEntries(FROM_THE_FLEET.filter((k) => k in patch).map((k) => [k, /** @type {any} */ (patch)[k]])),
          account: patch.account ?? null,
          detail: patch.detail ?? null,
          rcUrl: patch.rcUrl ?? null,
          createdBy: patch.createdBy ?? null,
          createdAt: now,
          updatedAt: now,
          stoppedAt: patch.stoppedAt ?? null,
        };
    this.sessions.set(name, rec);
    this.save();
    return rec;
  }

  /** @param {string} name */
  remove(name) {
    const had = this.sessions.delete(name);
    if (had) this.save();
    return had;
  }

  /**
   * Move a record to the bin rather than deleting it.
   *
   * @param {string} name
   * @returns {(SessionRecord & { deletedAt: number })|null}
   */
  bin_(name) {
    const rec = this.sessions.get(name);
    if (!rec) return null;
    const binned = { ...rec, deletedAt: Date.now() };
    this.sessions.delete(name);
    // A name can only be in one place. Binning over an existing binned record
    // of the same name replaces it — the volumes are keyed by NAME, so there
    // was only ever one copy of the data to point at anyway.
    this.bin.set(name, binned);
    this.save();
    return binned;
  }

  /**
   * Take it back out. Returns the restored record, or null.
   * @param {string} name
   */
  unbin(name) {
    const rec = this.bin.get(name);
    if (!rec) return null;
    const { deletedAt, ...restored } = rec;
    void deletedAt;
    this.bin.delete(name);
    this.sessions.set(name, /** @type {SessionRecord} */ (restored));
    this.save();
    return restored;
  }

  /** Drop a binned record without restoring it. @param {string} name */
  dropBinned(name) {
    const had = this.bin.delete(name);
    if (had) this.save();
    return had;
  }

  /**
   * What is in the bin, soonest to expire first.
   * @param {number} ttlMs
   */
  binned(ttlMs) {
    return [...this.bin.values()]
      .map((rec) => ({ ...rec, expiresAt: rec.deletedAt + ttlMs }))
      .sort((a, b) => a.expiresAt - b.expiresAt);
  }

  /**
   * Everything whose time is up.
   *
   * Returns the names rather than deleting anything itself: the volumes belong
   * to sessions.js, and a registry that shells out to podman is a registry
   * that cannot be tested without it.
   *
   * @param {number} ttlMs
   * @param {number} [now]
   */
  expiredFromBin(ttlMs, now = Date.now()) {
    return [...this.bin.values()].filter((rec) => now - rec.deletedAt >= ttlMs).map((rec) => rec.name);
  }

  /** Is this name spoken for, in either place? @param {string} name */
  taken(name) {
    return this.sessions.has(name) || this.bin.has(name);
  }

  /** Drop every record that is not currently running. Returns how many went. */
  clearFinished() {
    let n = 0;
    for (const [name, rec] of this.sessions) {
      if (rec.status !== 'running') {
        this.sessions.delete(name);
        n++;
      }
    }
    if (n) this.save();
    return n;
  }

  // --- uuid spool ---------------------------------------------------------
  // The SessionStart hook posts each conversation uuid to the hub's HTTP port.
  // When that post fails (hub restarting, port changed, curl missing) the hook
  // appends "name<TAB>cwd<TAB>uuid" here instead. Draining it on every
  // reconcile means a restart window costs latency, never a lost uuid — and a
  // lost uuid means an unresumable session, which is the one failure this
  // whole tool exists to prevent.
  /** @returns {number} records applied */
  drainSpool() {
    if (!existsSync(this.spoolFile)) return 0;
    let text = '';
    try {
      text = readFileSync(this.spoolFile, 'utf8');
      unlinkSync(this.spoolFile);
    } catch (e) {
      log.warn(`registry: could not drain spool: ${/** @type {Error} */ (e).message}`);
      return 0;
    }
    let applied = 0;
    for (const line of text.split('\n')) {
      const [name, cwd, uuid] = line.split('\t');
      if (!name || !uuid) continue;
      this.upsert(name, { uuid, ...(cwd ? { cwd } : {}) });
      applied++;
      log.info(`registry: spooled uuid for ${name} → ${uuid}`);
    }
    return applied;
  }

  /**
   * Append to the spool. Used by the hook's fallback path via the CLI, and by
   * anything else that has a uuid but cannot reach the running hub.
   * @param {{ spoolFile: string }} cfg
   * @param {{ name: string, cwd: string, uuid: string }} rec
   */
  static appendSpool(cfg, rec) {
    mkdirSync(path.dirname(cfg.spoolFile), { recursive: true });
    appendFileSync(cfg.spoolFile, `${rec.name}\t${rec.cwd}\t${rec.uuid}\n`);
  }
}
