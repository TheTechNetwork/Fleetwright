// The command registry: one text-in / text-out surface that every adapter
// shares.
//
// This is the portability seam. The web UI, the CLI and the fleet sidecar do
// not implement commands — they parse a line, call dispatch(), and render the
// reply. (Telegram did the same until it was archived; see docs/telegram.md.)
// A new surface on THIS box means writing an adapter that does those two
// things; it does not mean re-implementing "what does /start mean".
//
// IT IS ONE BOX'S REGISTRY. A surface for the whole fleet — the phones, the
// MCP server, a chat bot that answers for every host — does not come here: it
// speaks intents to the coordinator (src/fleet/protocol/intents.js), and the
// sidecar on each host turns those into a line for this file.
//
// Adding a command means adding one entry to COMMANDS below. Deliberately
// launcher-shaped for now — start/resume/stop/list/status — with the pane
// already readable via ctx.sessions.peek() when two-way driving is wanted.

/**
 * @typedef {object} Ctx
 * @property {import('../core/sessions.js').SessionManager} sessions
 * @property {import('../core/login.js').LoginFlow} login
 * @property {import('../config.js').Config} cfg
 * @property {string} actor        stable id of who is asking, e.g. "fleet:<email>"
 *   from the sidecar, or "web" from the console and the CLI on the box, which
 *   send none (older records also hold "cli" and "telegram:<id>"; see
 *   core/accounts.js for how each is read)
 * @property {string} [actorLabel] human name for logs/records
 * @property {'fleet'} [via]       set when the line arrived from the fleet — the
 *   sidecar's token, or the sidecar saying so — rather than from somebody on
 *   this box. Only ever narrows what a line may do: see fromFleet below
 * @property {string} [title]      prose a person wrote, carried as a FIELD rather
 *   than parsed out of the command line — see adapters/http.js
 * @property {string} [brief]      a sentence of context for the same reason
 * @property {string} [content]    a file's body, carried as a FIELD for a
 *   stronger version of the same reason: it has newlines and leading whitespace
 *   that matter, and it may be a shell script
 * @property {string} [task]       a new session's first message in words (protocol v7),
 *   carried as a FIELD for the reason `content` is: it is lines of prose
 * @property {string} [profile]    which task profile a new session starts on.
 *   A NAME, never the words: the content is a file on this box, and a caller
 *   that could supply it would be writing the instructions of an agent with
 *   root in a container. See src/core/profiles.js
 * @property {(() => import('../core/usage.js').UsageSnapshot|null)|null} [usage]
 *   what each linked account has left, as the hub's monitor last read it —
 *   attached to the Claude row of a person's connections listing
 * @property {typeof fetch} [fetch] stands in for the network, so a test can
 *   serve the changelog a release check reads; the real one otherwise
 * @property {(argv: string[], timeout: number) => { status: number|null, stdout: string, stderr: string }} [exec]
 *   stands in for spawning, so a test can script sudo's answer to the one
 *   unit the channel verb starts on an apt box; the real one otherwise
 * @property {string} [secret]     which named secret a new session may fetch.
 *   A NAME, never the value: the value is a file on this box the session reads
 *   at runtime over the hook socket, and a caller that could supply it would be
 *   handing a durable credential to that agent. See src/core/secret-store.js
 * @property {string} [message]    the words `/send` types into a running
 *   session (protocol 34), carried as a FIELD and never on the line: a line
 *   is split on spaces and logged, and a message is neither flags nor a log
 * @property {string} [messageId]  which send it is: the intent's id, so a
 *   retry is answered and not typed again
 * @property {string} [member]     the member a start runs as, by id, when it
 *   was started as one (docs/members.md). `actor` is then that member's account
 * @property {string} [memberName]  that member's name, for the record
 * @property {string} [memberRole]  and its role
 * @property {string} [startedBy]   who asked for a member's session, as `fleet:<address>`
 * @property {string} [taskId]      the fleet's task a start is work on, when it is (docs/tasks.md)
 * @property {string} [taskBranch]  and the branch that task's sessions are told
 * @property {string} [taskRepo]  and the repository that task is in, when it names one: what the session's checkpoints are pinned to
 * @property {string} [memberEngines]  the member's engines, in order, as the one line a start carries (docs/engines.md)
 * @property {string} [tree]        the tree a session is in, when its person let it start sessions (docs/session-trees.md)
 * @property {number} [treeDepth]   how far below its person's own session it is, for one started by a session
 * @property {string} [treeParent]  and the session that started it, as `<machine>/<name>`
 * @property {string} [ticket]     a coordinator-minted dispatch ticket, for
 *   `/provision`. A credential, so it travels as a field rather than on the
 *   command line — see src/core/redact.js for why that distinction exists
 * @property {string} [fleetName]  the name this box has in the fleet, as the
 *   sidecar says it with a reboot: held in the sidecar's own state directory,
 *   which this process cannot read
 * @property {string[]} [hostLabels] what the sidecar says this box is already
 *   labelled — FLEETWRIGHT_LABELS plus what the machine derived. Carried as a
 *   field because FLEETWRIGHT_LABELS is in the SIDECAR's environment and
 *   nothing here can read it, and `/labels` has to tell a label it stores from
 *   a fact it cannot remove
 * @property {string} [runnerRepo] the fleet's runner repository, as owner/repo.
 *   Delivered to this host on the coordinator's config frame, so no box is
 *   configured with it — see src/fleet/protocol/config-frame.js
 * @property {string} [coordinator] the origin this box is pinned to, which is
 *   what a runner is told to join. From this host's own configuration, never
 *   from anything the coordinator said about itself
 */

/**
 * @typedef {object} Button
 * @property {string} label   what the user sees
 * @property {string} command the command line tapping it runs
 */

/**
 * @typedef {object} Reply
 * @property {string} text                 plain text; adapters may format it
 * @property {import('../core/registry.js').SessionRecord[]} [sessions] structured payload for rich surfaces
 * @property {Array<{ name: string, kind: string, size: number }>} [entries] a
 *   directory listing, as data rather than as rendered text
 * @property {{ app: any, system: any, sandbox?: any }} [waiting] what is waiting for
 *   this box, as data: the app half, the OS half, and the session-image half,
 *   each naming its own subject
 * @property {string} [channel]   which releases this box installs
 * @property {string[]} [setLabels] the labels set on this box from an app, as
 *   data, so a screen re-renders from the reply instead of waiting for the next
 *   health frame
 * @property {{variant: string, image: string, pinned: boolean}} [sandbox] which
 *   image new sessions run in, as data — a picker parsed out of the prose would
 *   break the first time the prose improved
 * @property {boolean} [channelPinned] the environment is forcing it, so the app
 *   must not offer to change it
 * @property {Array<{ name: string, summary: string, chars: number }>} [profiles]
 *   the task profiles on this box, as data. A picker rendered from the rendered
 *   text would be a picker built by parsing column padding
 * @property {Array<{ name: string }>} [secrets]
 *   the named secrets on this box, by name only — never a value
 * @property {Button[]} [buttons]          offered choices — the web UI renders these as tappable
 *   (as Telegram did); the sidecar relays them, and no fleet client reads them yet
 * @property {boolean} [ok]
 * @property {{ catalogue: any[], connected: any[] }} [connections] what a picker needs, and never a token
 * @property {any} [check]                what a stored token can do, when asked
 * @property {any} [heldPlan]   the held-back plan as it is now, beside an
 *   `/upgrade --held` refused because it changed, so a phone can ask again
 */

import { existsSync } from 'node:fs';
import { DEFAULT_ENGINE, ENGINES, API_PROVIDERS, decodeEngines, enginesWords } from '../fleet/protocol/engines.js';
import { engineReport, writeOffLists, spawnEnginesSetting, writeSpawnEngines } from '../core/engine-box.js';
import { roomOf } from '../core/capacity.js';
import { describe } from '../core/login.js';
import { seal, SEAL_KEY_RE, SETUP_TOKEN_AAD } from '../fleet/seal.js';
import { Connections, catalogue, isProvider, verifyToken, PROVIDERS } from '../core/connectors.js';
import { readCredentialState, describeCredential } from '../core/claude-credential.js';
import { pickCredentialSource, sandboxImageStatus } from '../core/podman.js';
import { runUpdate, updateStatus, updateAvailable, canSelfRestart, restartSelf, refreshSandboxImageStep, notRunningYet } from '../core/update.js';
import { applyRelease, currentVersion, versionDrift } from '../core/release-apply.js';
import { armConfirmation, revertClaim } from '../core/update-confirm.js';
import { PROTOCOL_VERSION, LINK_ROLES, REPO_RE, RUNNER_HOST_RE, HELD_PLAN_RE, runnerImageProblem } from '../fleet/protocol/intents.js';
import { listSecretNames } from '../core/secret-store.js';
import { readChannel, writeChannel, pinnedByEnv, aptSuite, switchAptSuite } from '../core/channel.js';
import { readVariant, writeVariant, sessionImage, pinnedByEnv as sandboxPinned } from '../core/sandbox-variant.js';
import { hostOs, MAC_NO_SESSION_IMAGE, watchdogInstalled } from '../core/platform.js';
import { readLabels, addLabel, removeLabel, describeLabels } from '../core/labels.js';
import { autoLabels } from '../fleet/host/auto-labels.js';
import { manifestUrlFor } from '../core/release.js';
import { checkRelease } from '../core/release-check.js';
import { migrationReply, migrationState, healAfterRelease, helperState, describeHelper, MIGRATE_BIN } from '../core/migrate.js';
import { recordUpdateOutcome, readUpdateOutcome, describeUnfinished } from '../core/update-outcome.js';
import { log } from '../log.js';
import { Accounts, normaliseEmail, emailFromActor, rowForActor, HOST_ROW, operatorAccount } from '../core/accounts.js';
import { changeAllowed, changeLan } from '../core/egress-allowed.js';
import { heldFor, vaultToken, vaultBox, vaultClaudePeople } from '../core/vault-store.js';
import { runnerAuthKind, runnerAuthFor } from '../core/runner-login.js';
import { checkClaudeAuth, describeTokenCheck } from '../core/claude-token-check.js';
import { describeRunnerAuth } from '../core/runner-auth-words.js';
import { systemUpdates, describeSystemUpdates, describePackages, refreshPackageLists, runUpgrade, runPackageUpgrade, heldUpdates, describeHeld, runHeldUpgrade } from '../core/upgrades.js';
import { fetchNotes, describeNotes, changelogRepo } from '../core/changelog.js';
import { grantsOf, grantCommand } from '../core/grants.js';
import { reboot } from '../core/reboot.js';
import { identity as fleetIdentity, enrol as fleetEnrol, sidecarConfig } from '../core/fleet-identity.js';
import { readLogs, readSessionLogs, resolveSource, unitInstalled, LOG_SOURCES } from '../core/logs.js';
import { readHouseRules, describeHouseRules } from '../core/rules.js';
import { listFiles, readFile, writeFile, copyFile, deleteFile } from '../core/files.js';
import { dispatchRunner, cancelRunner, checkRunnerRepo, RUNNER_WORKFLOWS, DEFAULT_MINUTES, MAX_MINUTES } from '../core/runners.js';
import { checkRepoAccess } from '../core/repo-tokens.js';
import { checkLinkedRepo } from '../core/linked-repo-check.js';
import { archiveSession } from '../core/archive.js';
import { checkpointSession, checkpointsFact } from '../core/checkpoint.js';
import { checkpointFromWords, CHECKPOINT_MINUTES, CHECKPOINT_HOST_WHY } from '../fleet/protocol/checkpoint.js';
import { egg } from './eggs.js';

/**
 * Split a command line into its verb, positional arguments and flags.
 * Flags may appear anywhere, so `/new api --safe` and `/new --safe api` both
 * work — nobody should have to remember an order.
 *
 * A flag may also carry a VALUE — `--profile=reviewer` — and those land in
 * `values` rather than in `flags`. Deliberately `=` and not a following word:
 * `--profile reviewer` would make the value a positional argument, and `/new`
 * already has two of those, so the parser could not tell a profile from a
 * session name. One token, no ambiguity, and nothing about the existing flags
 * changes.
 *
 * `wordFlags` are the exception, and only for the command that names them:
 * a flag its usage writes with a word after it, `--image <image>`, takes the
 * next word as its value, as `--image=<image>` would. Left as a bare flag,
 * that word was a positional argument, and `/provision macos 60 --image
 * xcode-27`, the line the sidecar sends, started the newest image instead,
 * while `/provision macos --image xcode-27` read the image as the minutes and
 * was refused. A next word that is itself a flag is not taken, so `--image`
 * at the end of a line, or before another flag, stays a flag with no value.
 *
 * `dashWords` is for a command whose words may start with ONE dash, which is
 * `/labels -gpu`. Read as a flag, `-gpu` left the command no word at all, so
 * taking a label off from the app listed the labels instead. Two dashes are
 * still a flag there, which is how `/labels --help` keeps meaning help.
 *
 * @param {string} line
 * @param {{ dashWords?: boolean, wordFlags?: Set<string> }} [opts]
 * @returns {{ name: string, args: string[], flags: Set<string>, values: Map<string, string> }}
 */
export function parse(line, { dashWords = false, wordFlags = new Set() } = {}) {
  const parts = String(line || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return { name: '', args: [], flags: new Set(), values: new Map() };
  // Accept "/start", "start", and "/start@mybot" — Telegram's group form, kept for the next chat client.
  const name = parts[0].replace(/^\//, '').split('@')[0].toLowerCase();

  /** @type {string[]} */
  const args = [];
  /** @type {Set<string>} */
  const flags = new Set();
  /** @type {Map<string, string>} */
  const values = new Map();
  const isFlag = (/** @type {string|undefined} */ w) => w !== undefined && /^(?:--|-|—|–)[a-z]/i.test(w);
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    // ONE dash is enough, and so is a dash a phone keyboard has helpfully
    // rewritten. Telegram on iOS turns `--` into an em dash as you type it, so
    // `/update --restart` arrives as `/update —restart` and used to be read as
    // a positional argument — the flag silently did nothing, which is the worst
    // way for a flag to fail. Buttons were unaffected because their payload is
    // never typed, so this broke only for people typing the command.
    // A LETTER after the dash, not \w: otherwise `-5` is a flag called "5"
    // rather than a negative number, and `/logs -5` stops meaning anything.
    // The valued form first: `--profile=reviewer`. Same dash tolerance as
    // below, because the em-dash rewrite a phone keyboard performs does not
    // care which form was typed.
    const valued = /^(?:--|-|—|–)([a-z][\w-]*)=(.+)$/i.exec(part);
    if (valued) {
      values.set(valued[1].toLowerCase(), valued[2]);
      continue;
    }
    const flag = /^(?:--|-|—|–)([a-z][\w-]*)$/i.exec(part);
    if (flag && !(dashWords && /^-[^-]/.test(part))) {
      const named = flag[1].toLowerCase();
      if (wordFlags.has(named) && i + 1 < parts.length && !isFlag(parts[i + 1])) values.set(named, parts[++i]);
      else flags.add(named);
    } else args.push(part);
  }
  return { name, args, flags, values };
}

/**
 * Resolve the per-session permission override from flags.
 * Returns null when neither was given, meaning "use the global setting".
 * @param {Set<string>} flags
 * @returns {boolean|null}
 */
function permissionOverride(flags) {
  const safe = flags.has('safe') || flags.has('no-skip') || flags.has('prompt');
  const dangerous = flags.has('dangerous') || flags.has('skip') || flags.has('yolo');
  if (safe && dangerous) return null; // contradictory — fall back to the global setting
  if (safe) return false;
  if (dangerous) return true;
  return null;
}

/**
 * Did this line come from the fleet rather than from somebody at this box?
 *
 * Three ways to know, and any one is enough, because the answer is only ever
 * used to say no. The hub marks a request carrying the sidecar's token, and
 * the sidecar marks every line it builds from an intent — which covers a box
 * whose sidecar still holds the operator's token, and an intent the
 * coordinator sent with no actor (its admin token names nobody). A `fleet:`
 * actor is the third, for a sidecar from before it said so. Nothing on the box
 * sends any of the three, so the operator's own console and command line are
 * never mistaken for the fleet.
 *
 * @param {Ctx} ctx
 */
function fromFleet(ctx) {
  return ctx.via === 'fleet' || /^fleet(:|$)/.test(String(ctx.actor ?? ''));
}

/**
 * THE OPERATOR'S "ASK FIRST" IS A CEILING FOR THE FLEET.
 *
 * FLEETWRIGHT_SKIP_PERMISSIONS turned off is somebody with a shell on this box
 * deciding that its sessions stop and ask before each tool. Off is any
 * non-empty value other than 1, true, yes or on, in any case (config.js
 * `bool`; an empty one is unset, and unset bypasses), so the refusal says
 * "turned off" rather than quote a value the operator may never have written.
 *
 * `start` has carried `mode` since protocol v1, and nothing held a fleet start to that decision: a phone,
 * Siri, an agent over MCP or a held runner start that asked for `dangerous`
 * got `--dangerously-skip-permissions` on a box whose operator had turned it
 * off. Refused rather than quietly downgraded, because a session that asks
 * where the person expected one that does not is a session that hangs at its
 * first tool with nobody watching, and the reply is the only place to say why.
 *
 * The operator's own `/new --dangerous` at the box still works: it is the same
 * person overriding their own default, for one session.
 *
 * Asking for the box's default, or for `safe`, is never refused here.
 *
 * @param {Ctx} ctx
 * @param {boolean|null} skipPermissions  what the line asked for
 * @returns {string|null} the refusal, or null when the start may go ahead
 */
function permissionCeiling(ctx, skipPermissions) {
  if (skipPermissions !== true || ctx.cfg.skipPermissions || !fromFleet(ctx)) return null;
  return (
    'This box asks before each tool — its operator turned FLEETWRIGHT_SKIP_PERMISSIONS off — and a start from the fleet ' +
    'cannot bypass that. Start it with the box default, or with permission prompts on.'
  );
}

/**
 * A session's checkpoints, for /status: where they go and how often, and what
 * the last pass came to. Nothing known yet is said as that, never as fine.
 *
 * @param {import('../core/registry.js').SessionRecord} s
 */
function describeCheckpoint(s) {
  const every = s.checkpointEvery ?? CHECKPOINT_MINUTES.default;
  const where = `to ${s.checkpointBranch}${s.checkpointRepo ? ` in ${s.checkpointRepo}` : ''} every ${every} minutes${s.checkpointPublic ? ', public repository allowed' : ''}`;
  if (!s.checkpointAt) return `${where}. None taken yet.`;
  return `${where}. ${s.checkpointText || 'Nothing is known of the last one.'}`;
}

/**
 * Push a running session to its archive before something ends its container
 * — a stop, a forget, a purge — and say how it went, as a line for the reply.
 *
 * Only a RUNNING session with an archive: one that is already stopped was
 * pushed when it stopped, and there is no console left to read. Awaited,
 * because the point is that it happens before the container goes; bounded by
 * archive.js's own timeouts, and never a reason the stop does not happen.
 *
 * @param {Ctx} ctx @param {unknown} name @param {string} reason
 * @returns {Promise<string>} empty, or a newline and a sentence
 */
async function archiveBefore(ctx, name, reason) {
  const rec = ctx.sessions.registry.get(String(name || ''));
  if (!rec?.archive || rec.status !== 'running') return '';
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  const r = await Promise.race([
    archiveSession({
      cfg: ctx.cfg,
      registry: ctx.sessions.registry,
      name: rec.name,
      reason,
      ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}),
    }),
    // A STOP IS NOT HELD HOSTAGE to a slow GitHub. Past this the stop goes
    // ahead and says so; the push carries on and writes its outcome on the
    // record when it lands.
    new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, text: `The push to ${rec.archive} was still going after ${ARCHIVE_WAIT_MS / 1000} seconds, so this did not wait for it.` }),
        ARCHIVE_WAIT_MS,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
  return /** @type {any} */ (r)?.text ? `\n${/** @type {any} */ (r).text}` : '';
}

/**
 * One last checkpoint of a running session before something ends its
 * container (a stop, a forget, a purge), and how it went, as a line for the
 * reply. Beside the archive's push and inside the same wait: the work goes to
 * its own repository, the session to its owner's archive. Only a RUNNING
 * session started with a checkpoint branch; never a reason the stop does not
 * happen.
 *
 * @param {Ctx} ctx @param {unknown} name @param {string} reason
 * @returns {Promise<string>} empty, or a newline and a sentence
 */
async function checkpointBefore(ctx, name, reason) {
  const rec = ctx.sessions.registry.get(String(name || ''));
  if (!rec?.checkpointBranch || rec.status !== 'running') return '';
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  const r = await Promise.race([
    checkpointSession({
      cfg: ctx.cfg,
      registry: ctx.sessions.registry,
      name: rec.name,
      reason,
      budgetMs: ARCHIVE_WAIT_MS,
      ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}),
    }),
    new Promise((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, text: `The checkpoint to ${rec.checkpointBranch} was still going after ${ARCHIVE_WAIT_MS / 1000} seconds, so this did not wait for it.` }),
        ARCHIVE_WAIT_MS + 5000,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
  return /** @type {any} */ (r)?.text ? `\n${/** @type {any} */ (r).text}` : '';
}

/** How long a stop waits for a session's archive push. Under the sidecar's
 * five-minute command timeout with room for the stop itself. */
const ARCHIVE_WAIT_MS = 150_000;

/**
 * Tappable shortcuts for the sessions a command could act on. Capped, because
 * a chat client renders these as a keyboard and forty buttons is not a menu.
 * @param {import('../core/registry.js').SessionRecord[]} sessions
 * @param {(s: import('../core/registry.js').SessionRecord) => string} toCommand
 * @param {(s: import('../core/registry.js').SessionRecord) => string} toLabel
 * @returns {Button[]}
 */
function sessionButtons(sessions, toCommand, toLabel) {
  return sessions.slice(0, 8).map((s) => ({ label: toLabel(s), command: toCommand(s) }));
}

/**
 * How a session should read to a person.
 *
 * The name is the identity — a tmux target, a volume, what you type to resume —
 * and stays exactly as it is. The title is what the session is ABOUT, and is
 * the useful half once a box has six of them.
 * @param {import('../core/registry.js').SessionRecord} s
 */
function label(s) {
  // A TITLE IS A LABEL, NOT A TRANSCRIPT. Somebody pasted a whole task in as
  // one and the list rendered its first line — "cc-eli-diskreport · Please run
  // 'df -h' for overall disk usage, then run 'du -x…". The naming design is
  // recognition-not-recall; a paragraph defeats it.
  const title = s.title ? String(s.title).split('\n')[0].trim() : '';
  const short = title.length > 48 ? `${title.slice(0, 47)}…` : title;
  return short ? `${s.name} · ${short}` : s.name;
}

/**
 * How long ago, in the shortest form that is still true.
 *
 * A RETURNING USER'S FIRST QUESTION, and the list could not answer it: twelve
 * sessions, no dates, three of them called "disk usage report" with no way to
 * tell which attempt was real. The fact was in the record the whole time.
 *
 * @param {number|null|undefined} at
 */
function ago(at) {
  if (!at) return '';
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (secs < 90) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 90) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 36) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * How this run of a session has spent its time, as the `/status` line says it.
 *
 * Totals are closed time from the hub (src/core/activity.js advancePhases);
 * the open stretch is added here, from the clock of the process answering,
 * which is the same box's clock the totals were taken on. "Not reported" is
 * CANNOT TELL — an image older than the hooks, or a run that has said
 * nothing yet — and is never "worked 0m".
 *
 * @param {import('../core/activity.js').Phases|null|undefined} phases
 * @param {number} [now]
 */
function describePhases(phases, now = Date.now()) {
  if (!phases || typeof phases.since !== 'number') return 'not reported by this session';
  const open = phases.current === 'ended' ? 0 : Math.max(0, now - phases.currentSince);
  const t = { working: phases.workingMs, awaiting: phases.awaitingMs, ready: phases.readyMs };
  if (phases.current in t) t[/** @type {'working'|'awaiting'|'ready'} */ (phases.current)] += open;
  const parts = [`working ${span(t.working)}`];
  if (t.awaiting > 0) parts.push(`waiting on a person ${span(t.awaiting)}`);
  if (t.ready > 0) parts.push(`at its prompt ${span(t.ready)}`);
  return `${parts.join(', ')} (counted since ${ago(phases.since)})`;
}

/**
 * What a conversation has cost, in Claude Code's own figure.
 *
 * "At API prices" because that is what the figure is: on a Pro or Max
 * sign-in it is not what anybody is billed, and a dollar sign alone would
 * read as a bill. "At least" when Claude Code said some model had no known
 * price. Never computed here (src/core/spent.js).
 *
 * @param {import('../core/spent.js').Spent|null|undefined} spent
 */
function describeSpent(spent) {
  if (!spent) return 'not reported by Claude Code yet';
  const parts = [];
  if (typeof spent.usd === 'number') parts.push(`${spent.complete ? '' : 'at least '}$${spent.usd.toFixed(2)} at API prices`);
  if (typeof spent.outputTokens === 'number') parts.push(`${spent.outputTokens.toLocaleString('en-US')} tokens out`);
  if (!parts.length) return 'not reported by Claude Code yet';
  return `${parts.join(', ')}, as Claude Code counted it${spent.asOf ? ` ${ago(spent.asOf)}` : ''}`;
}

/** @param {number} ms */
function span(ms) {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'under a minute';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h}h ${mins % 60}m` : `${h}h`;
}

/**
 * What state a stopped session is in, as a word rather than a glyph.
 *
 * "Finished", "died" and "abandoned three weeks ago" shared one grey square.
 * The distinction decides whether somebody resumes it, reads it or bins it.
 *
 * @param {import('../core/registry.js').SessionRecord} s
 */
function restState(s) {
  if (s.status === 'error') return 'errored';
  if (!s.uuid) return 'no saved conversation';
  return 'stopped';
}

/**
 * Does this session actually bypass permission checks?
 * @param {Ctx} ctx
 * @param {import('../core/registry.js').SessionRecord} s
 */
function effectiveSkip(ctx, s) {
  return s.skipPermissions === null ? ctx.cfg.skipPermissions : s.skipPermissions;
}

/**
 * Name the mode every session is in, the box default included.
 *
 * This used to mark only the sessions that differed from the box, so the
 * common case stayed quiet. The common case is bypassed, out of the box: a
 * list of sessions all running commands without asking read as a list that
 * had not said. SEC-INJECT-3 in docs/security.md asks for the mode to be
 * legible, and the phones' start sheets already label the box default; this
 * is the same thing for anyone who asks in chat, by text or through Siri.
 * @param {Ctx} ctx
 * @param {import('../core/registry.js').SessionRecord} s
 */
function modeSuffix(ctx, s) {
  const word = effectiveSkip(ctx, s) ? 'permissions bypassed' : 'permission prompts on';
  const isDefault = s.skipPermissions === null || s.skipPermissions === ctx.cfg.skipPermissions;
  return `  (${word}${isDefault ? ', box default' : ''})`;
}

/**
 * @param {string|undefined} word
 * @returns {'summary'|'full'|null}
 */
function parseResumeChoice(word) {
  const w = String(word || '').toLowerCase();
  if (w === 'summary' || w === 'summarised' || w === 'summarized' || w === '1') return 'summary';
  if (w === 'full' || w === 'all' || w === '2') return 'full';
  return null;
}

/**
 * The refusal a link made on this box gets, or null where one may be made.
 *
 * NOTHING IS LINKED ON A VAULT BOX (vault-store.js, "A VAULT BOX"). Its own
 * command line, local web page and chat run as the approver
 * FLEETWRIGHT_OPERATOR names, on what that person keeps in their vault
 * (accounts.js, operatorAccount), or as nobody when it names nobody, so a
 * token or a Claude login linked here would be used by nobody, and would be
 * the second copy of somebody's credential that the vault exists to end. Said
 * where the link would have been made, with where it is made instead.
 * Forgetting one already here (`unlink`, `/login logout`, `/accounts remove`)
 * still works: that is how the copies go.
 *
 * `row` is whose link it would be. Only the box's own row is refused: a fleet
 * person's, made through the fleet, is the coordinator's to refuse.
 *
 * @param {Ctx} ctx @param {string|symbol|null} row
 * @returns {{ ok: false, text: string }|null}
 */
function vaultLinkRefusal(ctx, row) {
  if (row !== HOST_ROW || !vaultBox(ctx.cfg)) return null;
  const host = ctx.cfg.hostname || 'This box';
  return {
    ok: false,
    text: `${host} takes every credential from the vault of somebody who approved it, so nothing is linked on it — `
      + `keep it under You › Credentials in the app or on the vault page in a browser, and approve ${ctx.cfg.hostname || 'this machine'}.`,
  };
}

/**
 * What is connected on this box, for the person asking, plus what could be.
 *
 * ONE PLACE THAT KNOWS ABOUT BOTH KINDS OF CREDENTIAL. Claude is an OAuth
 * login the CLI drives in a pane; GitHub and Cloudflare are tokens a person
 * mints on a page. `src/core/connectors.js` deliberately knows only about the
 * second kind — it is a table of token providers and should stay one — so the
 * merge happens here, where the login flow is also in scope.
 *
 * Never contains a token. The catalogue is public information (a URL and a
 * list of scopes), `connected` is metadata, and `pending` is an authorization
 * URL that has just been handed to the person who asked for it.
 *
 * @param {Ctx} ctx
 * @param {{ url?: string|null }} [pending]  a Claude login waiting for its code
 */
function connectionsPayload(ctx, pending = {}, { host = false } = {}) {
  const email = emailFromActor(ctx.actor);
  // Which row is being ASKED about. `--host` is the box's own; otherwise it is
  // whoever is asking, and `rowForActor` is what keeps "I cannot tell who this
  // is" from resolving to the shared row.
  const row = host ? HOST_ROW : rowForActor(ctx.actor);
  const store = new Connections(ctx.cfg.stateDir);
  /** @type {Array<Record<string, any>>} */
  const connected = row === null ? [] : store.list(row);

  // WHAT THE VAULT GAVE THIS BOX FOR THIS PERSON, where nothing linked here
  // covers it. A box approved from a phone holds the person's GitHub and
  // Cloudflare without any link made on it, and the broker hands them to a
  // session the same way (src/core/vault-store.js, "A link on the box
  // wins"). This listing used to say only what was linked here, so the
  // coordinator counted every vault-only box as not having the credential,
  // and a phone said "not on rpi-7550 — connect again to include it" about a
  // box whose journal said it was holding exactly that. A copy a session
  // would get is a connection; `vault: true` says which kind, because the
  // vault's is renewed in the minter and has no permissions to report, so
  // `missing` is null (cannot tell) and not an empty list. The box's own row
  // has no vault: a vault is a person's.
  if (!host && email) {
    const held = heldFor(ctx.cfg, email);
    const now = Date.now();
    for (const [provider, item] of Object.entries(held?.items || {})) {
      if (!isProvider(provider) || connected.some((c) => c.provider === provider)) continue;
      if (item.expiresAt !== null && item.expiresAt <= now) continue;
      connected.push({
        provider,
        label: PROVIDERS[/** @type {keyof typeof PROVIDERS} */ (provider)].label,
        // The vault records whose GitHub sign-in it holds; for Cloudflare it
        // records nothing an account could be named from.
        account: provider === 'github' && held?.login ? held.login : null,
        updatedAt: Number(held?.at) || 0,
        missing: null,
        needsReconnect: false,
        vault: true,
      });
    }
    connected.sort((a, b) => String(a.provider).localeCompare(String(b.provider)));
  }

  // Claude's row. For a member it is "have you linked your own account"; for
  // an actor with no email it is the box's own login, which is the same
  // question asked of the same box.
  const claudeAccount = email && !host
    ? (new Accounts(ctx.cfg.stateDir).credentialPathFor(email) ? email : null)
    : (ctx.login.status().loggedIn ? (ctx.login.status().email ?? 'this box') : null);
  if (claudeAccount) {
    // WHAT THIS ACCOUNT HAS LEFT, on the account's own row. An account is a
    // person's, not a machine's: the same address linked on three boxes is one
    // plan with one five-hour window, so the answer belongs here — where a
    // person looks at their own credentials — and not on each host's frame,
    // where it was first put and drawn three times over. The host asks the
    // endpoint (src/core/usage.js) because the token lives here; the row is
    // where the answer is read. Null is CANNOT TELL: the check is off, has
    // not run yet, or this is an older hub.
    const snapshot = (() => {
      try {
        return ctx.usage?.() ?? null;
      } catch {
        return null;
      }
    })();
    const mine = snapshot?.accounts?.find((a) => a.account === claudeAccount) ?? null;
    connected.unshift({
      provider: 'claude',
      label: 'Claude',
      account: claudeAccount,
      updatedAt: 0,
      usage: mine ? { checkedAt: snapshot?.checkedAt ?? null, windows: mine.usage, why: mine.why } : null,
    });
  }

  return {
    catalogue: [
      {
        provider: 'claude',
        label: 'Claude',
        // No static page to send anybody to: the authorization URL is minted
        // by the CLI, per attempt, in a pane on this box. `pending.url` is
        // that URL once a flow has been started, and null the rest of the
        // time — which is the honest answer, not a missing field.
        url: pending.url ?? null,
        hint: 'Opens a Claude sign-in. The page is generated by this box for this attempt, and the code goes back to the same box.',
        env: [],
      },
      // Named after the PERSON, not the box: a token now goes to every host,
      // so the box is not what identifies it — and identifying it is what
      // makes the old one findable when somebody replaces it.
      ...catalogue(email || ctx.cfg.hostname),
    ],
    connected,
  };
}

/**
 * What a session started right now would actually get, and whether it works.
 *
 * This used to be `describe(ctx.login.status())`, which answers a DIFFERENT
 * QUESTION than the one anybody asks it. `claude auth status` reports on the
 * box's own home directory. A session does not run out of the box's home
 * directory — it runs out of a copy taken at volume creation, possibly of a
 * completely different account, and the report can say "logged in" while every
 * session on the machine comes up logged out.
 *
 * That is the shape this repo keeps hitting: true where it was written,
 * quietly false one layer up. Here it cost an evening of restarting sessions
 * on a box whose status command said it was fine.
 *
 * So all three layers are reported, in the order they fail:
 *
 *   1. the box's own login, which is what a shared-account session inherits
 *   2. the FILE that would be copied, and how long it has left
 *   3. who it belongs to, because a linked account and the shared one fail
 *      independently and only one of them is what `auth status` was reading
 *
 * AND A FOURTH, where nothing is linked: what a session runs on instead — a
 * kept `claude setup-token`, a token from the person's vault, or a runner
 * repository's API key — asked of the API with one real request, because none
 * of those has a file that says whether it still works (claude-token-check.js).
 *
 * @param {any} ctx
 * @returns {Promise<string>}
 */
async function verifyClaude(ctx) {
  const auth = ctx.login.status();
  // WHICH MACHINE, FIRST. Claude is per machine and this reply is read on a
  // phone, under a fleet-wide row, after a Test that went to one box. Every
  // "this box" below meant a machine the screen never named.
  const lines = ctx.cfg.hostname ? [`On ${ctx.cfg.hostname}:`, describe(auth)] : [describe(auth)];
  // A LOGIN IN FLIGHT IS NOT A LOGGED-OUT BOX, and for a while this surface
  // could not tell you which you were looking at. `status()` used to answer
  // about whichever link flow was in progress, so a member linking their own
  // account made the whole machine report itself signed out — and the registry
  // turned that into "claude is not logged in on this host" and stopped
  // scheduling to it. Saying so is what makes that five seconds to diagnose
  // rather than an afternoon.
  if (ctx.login.isPending?.()) {
    lines.push('A login is in progress on this box right now. That is separate from the status above.');
  }
  const picked = pickCredentialSource(ctx.cfg, ctx.actor);
  const mine = picked.account !== 'shared';
  if (!picked.source) {
    // NOTHING LINKED HERE, AND SOMETHING ELSE WILL CARRY THE SESSION: said as
    // what will happen, then tested, because "not linked" would send somebody
    // to link what they already kept — and a kept token that was revoked was
    // reported as nothing at all while every session on the runner stopped
    // at "401 OAuth access token is invalid".
    // The person the pick named when it is a vault token: on a vault box,
    // the operator, for somebody on the box itself (accounts.js).
    const auth = runnerAuthFor(ctx.cfg, emailFromActor(ctx.actor) ?? (picked.tokenFile ? picked.account : null));
    if (auth && auth.kind !== 'linked') {
      lines.push('');
      lines.push(`A session you start on ${ctx.cfg.hostname} runs on ${
        auth.kind === 'key'
          ? 'the runner repository’s API key'
          : auth.login
            ? `the Claude login ${auth.login} keeps for runners`
            : 'the Claude login from your vault'
      }, since none is linked here.`);
      lines.push(describeTokenCheck(auth, await checkClaudeAuth(auth, { fetchImpl: ctx.fetchImpl ?? globalThis.fetch })));
      return lines.join('\n');
    }
  }
  if (!picked.source) {
    // WHOSE ACCOUNT IS MISSING, in their own words. The box has no Claude
    // account of its own any more (docs/one-account-per-person.md), so this is
    // reached whenever the person asking has not linked one — or, for a local
    // surface, whenever the operator cannot be worked out. Both are one step
    // from fixed and the step differs, so the reason has to travel.
    lines.push('');
    lines.push(`A session you start on ${ctx.cfg.hostname} would not get a Claude account: ${picked.why ?? 'none is linked here'}.`);
    // THE MACHINE NAMED: kept once in the vault, and on this machine once
    // they approve it, so saying which one is the second half of the remedy.
    lines.push(`Keep your Claude login under You › Credentials in the app, and approve ${ctx.cfg.hostname} from its page.`);
    return lines.join('\n');
  }
  const state = readCredentialState(picked.source);
  // THE CONTRADICTION, NAMED. Two independent readings of the same box: what
  // the CLI says, and what is actually in the file a session gets. When they
  // disagree the interesting fact is the disagreement itself — and which way
  // round it goes says which of the two to go and look at.
  if (auth.loggedIn === false && state.state === 'fresh') {
    lines.push('');
    // Said calmly. This reaches a phone, and a shouted sentence about a
    // fault that does not stop anything reads as an alarm.
    lines.push(
      'The Claude command on this box reports signed out, but the credential file sessions use is valid and '
      + 'unexpired. That is a fault in the report, not the credential: sessions here will work, and restarting '
      + 'fleetwright clears it.',
    );
  }
  // FROM A VAULT, for everybody on a vault box, the operator included (a
  // fleet person's login is only ever a vault's, and only a vault box has
  // one): "linked" would send somebody to link what they keep in their vault,
  // which a vault box refuses.
  const kept = vaultBox(ctx.cfg);
  lines.push('');
  lines.push(
    kept
      ? `A session you start would run on the Claude login ${picked.account} keeps in their vault.`
      : mine
        ? `A session you start would run on YOUR linked account (${picked.account}).`
        : 'A session you start would run on the shared account for this box.',
  );
  lines.push(describeCredential(state, kept ? `${picked.account}’s vault login` : mine ? 'your linked account' : "this box's credential"));
  if (state.state === 'expired' && !state.refreshable) {
    lines.push(
      kept
        ? 'The vault renews it and gives this box the new one on its next pass; if it stays expired, sign in to Claude again under You › Credentials.'
        : mine
          ? 'Connect Claude again to replace it — until then your sessions come up logged out.'
          : 'Run /login on this box to replace it — until then new sessions come up logged out.',
    );
  }
  // WHEN SOMETHING WILL HAPPEN, which is the question this screen was actually
  // being asked. Reported from a real box: "one of the hosts only has 6 hours
  // left, want to see if it gets bumped to 8 — a test doesn't do it from the
  // app." Nothing was wrong and nothing was going to happen, and the screen
  // gave no way to know that.
  //
  // A CREDENTIAL WITH HOURS LEFT IS NOT A PROBLEM TO BE SOLVED. An OAuth
  // client renews near expiry, not on request, so a token cannot be topped up
  // early by asking harder — and a screen that offers a Test button next to an
  // expiry invites exactly that reading.
  lines.push('');
  lines.push(renewalPlan(ctx, state));
  // The resumed-session case, which is the one that went wrong: a session
  // takes a copy at volume creation and used to keep it forever. It no longer
  // does, and saying so is the difference between trusting a resume and
  // forgetting a week of work to get a fresh one.
  //
  // And a session can never renew the BOX's credential, which is the other
  // half of that report — "starting a new session doesn't renew Claude". It
  // cannot: a sandboxed session works on a copy inside its own volume, so any
  // refresh the CLI does in there updates the copy and never the original.
  lines.push('Resuming a session refreshes its copy from whichever account it began on. A session can never renew '
    + "this box's own credential — it works on a copy in its volume.");
  return lines.join('\n');
}

/**
 * What the box will do about this credential, and when.
 *
 * @param {any} ctx
 * @param {import('../core/claude-credential.js').CredentialState} state
 */
function renewalPlan(ctx, state) {
  const every = ctx.cfg.credentialKeepaliveMs;
  if (!every) return 'Automatic renewal is switched off on this box (FLEETWRIGHT_CREDENTIAL_KEEPALIVE_MS=0).';
  if (state.state === 'unknown') {
    return 'This box checks hourly, but cannot act on a credential it cannot read.';
  }
  const left = state.expiresAt === null ? null : state.expiresAt - Date.now();
  if (left !== null && left > RENEW_WITHIN_MS) {
    const until = Math.round((left - RENEW_WITHIN_MS) / 60_000);
    return `Nothing to do yet. This box will start trying about ${humaniseMinutes(until)} from now, when there is `
      + 'less than four hours left. A token with hours on it cannot be topped up early — the CLI renews near '
      + 'expiry, not when asked.';
  }
  return 'This box is in the window where it tries to renew, hourly, and will use a one-shot prompt if the free '
    + 'check does not move it.';
}

/** Four hours, matching src/core/keepalive.js. */
const RENEW_WITHIN_MS = 4 * 3_600_000;

/** @param {number} minutes */
function humaniseMinutes(minutes) {
  if (minutes < 60) return `${Math.max(minutes, 1)} minutes`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? 'an hour' : `${hours} hours`;
}

/**
 * The bin, as a person reads it.
 *
 * Leads with WHEN IT GOES, not when it was forgotten: "three days left" is the
 * fact somebody is deciding on, and "forgotten on Tuesday" makes them do the
 * arithmetic themselves.
 *
 * @param {Array<{ name: string, title?: string|null, expiresAt: number }>} bin
 */
function describeBin(bin) {
  const now = Date.now();
  return bin
    .map((rec) => {
      const left = rec.expiresAt - now;
      const days = Math.floor(left / 86_400_000);
      const hours = Math.floor(left / 3_600_000);
      const when = days >= 1 ? `${days} day${days === 1 ? '' : 's'} left` : hours >= 1 ? `${hours}h left` : 'goes within the hour';
      return `  ${rec.name}${rec.title ? ` — ${rec.title}` : ''} (${when})`;
    })
    .join('\n');
}

/**
 * Whether a session started here could do anything, in one line.
 *
 * `login.status().loggedIn` is about the BOX's own Claude account, which under
 * one-account-per-person is normally absent and normally fine. Reporting that
 * as "NOT LOGGED IN" is the single most expensive string this project has
 * shipped: two independent beta testers read it, concluded the fleet was
 * broken, and one of them nearly stopped there while `start` worked.
 *
 * @param {any} ctx
 */
function describeAccounts(ctx) {
  // ON A VAULT BOX NOTHING LINKED HERE IS USED (vault-store.js, "A VAULT
  // BOX"): a session runs on the Claude login its starter keeps in their
  // vault, the box's own command line's included, so the count that means
  // something is of those. Counting the linked ones here would say a session
  // could run on an account no session is given.
  if (vaultBox(ctx.cfg)) {
    let n;
    try {
      n = vaultClaudePeople(ctx.cfg);
    } catch (e) {
      return `could not read what the vault gave this box (${/** @type {Error} */ (e).message})`;
    }
    // A runner has its answer with no vault login too, as below.
    const runner = n ? null : describeRunnerAuth(runnerAuthKind(ctx.cfg));
    if (runner) return runner;
    const operator = operatorAccount(ctx.cfg);
    const local = operator.email ? `this box’s own command line runs as ${operator.email}` : `this box’s own command line runs as nobody: ${operator.why}`;
    return n
      ? `${n} ${n === 1 ? 'person’s vault gives' : 'people’s vaults give'} this box a Claude login — a session runs as whoever starts it; ${local}`
      : `NOBODY’S VAULT GIVES THIS BOX A CLAUDE LOGIN — sessions started here cannot do anything; ${local}`;
  }
  // THIS READ A PROPERTY NOTHING EVER SET, and therefore always answered
  // "nobody". `ctx.accounts` appears in no ctx anywhere — every other command
  // builds the store the way the line below does — so
  //
  //     ctx.accounts?.list?.() ?? []
  //
  // was `[]` on every box, on every call, since it was written. The optional
  // chaining is what hid it: a dependency that was never supplied and a
  // directory with nothing in it produce the same value, so the sentence read
  // as a finding rather than as a missing wire.
  //
  // Found from the outside, by two answers disagreeing: `status` said "nobody
  // has linked a personal account" while `health` on the same box said two
  // were linked. Health was right — it reads the same store, correctly, in
  // http.js — and the disagreement is the only reason anybody looked.
  let linked;
  try {
    linked = new Accounts(ctx.cfg.stateDir).list();
  } catch (e) {
    // AND A STORE THAT CANNOT BE READ IS NOT AN EMPTY ONE. Saying "nobody has
    // linked an account" because a directory refused is the confident half of
    // a question that was not answered — and it is the sentence that tells
    // somebody their working box cannot start sessions.
    return `could not read the linked accounts (${/** @type {Error} */ (e).message})`;
  }
  if (linked.length) {
    return `${linked.length} account${linked.length === 1 ? '' : 's'} linked — a session runs as whoever starts it`;
  }
  // A RUNNER HAS AN ANSWER WITH NOBODY LINKED (core/runner-auth-words.js): its
  // owner's kept login or its repository's key. The sentence below told the
  // owner of a runner whose session was already running that it could not do
  // anything.
  const runner = describeRunnerAuth(runnerAuthKind(ctx.cfg));
  if (runner) return runner;
  const auth = ctx.login.status();
  if (auth.loggedIn) {
    return `the box itself is signed in as ${auth.email || 'an account it cannot name'}, but nobody has linked a personal account`;
  }
  return 'NOBODY HAS LINKED AN ACCOUNT — sessions started here cannot do anything. Link one with `/login for <email>`';
}

/**
 * The one case where switching the channel changes nothing, said out loud.
 *
 * `manifestUrlFor` derives the other channel's address from the configured one
 * by recognising GitHub's two release paths. A box pointed at a MIRROR matches
 * neither, so the address does not move and the switch is decided entirely by
 * whatever `prerelease` flag that mirror's manifest happens to carry. That is a
 * real difference in behaviour, and a person who is not told about it would
 * reasonably believe their box had changed channel.
 *
 * @param {any} cfg
 * @param {string} channel
 */
function addressNote(cfg, channel) {
  if (!cfg.releaseManifest) return '';
  const target = manifestUrlFor(cfg.releaseManifest, channel);
  if (target.derived) return `\n\nUpdates come from ${target.url}`;
  return (
    `\n\nFLEETWRIGHT_RELEASE_MANIFEST is ${cfg.releaseManifest}, which is not one of GitHub's ` +
    'two release addresses, so this box fetches the same manifest on either channel. ' +
    "What it installs then depends on that manifest's own prerelease flag."
  );
}

/**
 * `short` is a few words for a chat client's "/" menu, shown inline beside the
 * command as it autocompletes — `help` is the longer text for /help. Nothing
 * live reads it today: the one client that did was Telegram, which is archived,
 * and the menu it built from this field went with it to
 * archive/telegram/telegram.js. It stays because it is a property of the
 * command rather than of any client, and the next chat surface needs exactly it.
 *
 * `usage` is also the contract a line is held to before anything runs
 * (refusal, below): every `--flag` it names is one the command takes, and a
 * usage that names no word means the command takes none. A flag it writes
 * with a word after it (`--image <image>`) takes that word as its value, in
 * either spelling (parse()'s `wordFlags`). `unlisted` is a flag
 * the command takes that is not offered to a person, because a button or the
 * sidecar sends it. `dashWords` is parse()'s option of that name.
 * `secretWords` is a command whose words can be a credential (a token, a
 * sign-in code, a key), which a refusal does not repeat. Those commands take
 * dashWords too, because base64url starts with a dash one time in 64, and a
 * key read as a flag was a word the command never got.
 *
 * @type {Record<string, { aliases?: string[], usage: string, help: string, short?: string, unlisted?: string[], dashWords?: boolean, secretWords?: boolean, run: (ctx: Ctx, args: string[], flags: Set<string>, values: Map<string, string>) => Promise<Reply>|Reply }>}
 */
export const COMMANDS = {
  help: {
    aliases: ['commands', '?'],
    usage: '/help',
    short: 'List every command',
    help: 'Show this list.',
    run: (ctx) => ({ ok: true, text: helpText(ctx) }),
  },

  new: {
    // `start` is here for the web UI and CLI, where it is the natural word.
    // Telegram reserves a bare /start as the bot-intro command, so its adapter
    // mapped that one case to /help — see archive/telegram/telegram.js.
    aliases: ['start', 'launch', 'run'],
    usage: '/new [name] [path] [--safe|--dangerous] [--profile=<name>] [--secret=<name>] [--archive=<owner/repo>] ' +
      '[--checkpoint-branch=<branch>] [--checkpoint-every=<minutes>] [--checkpoint-public=yes]',
    // The other spellings permissionOverride reads, and the fleet's boxSecrets.
    unlisted: ['no-skip', 'prompt', 'skip', 'yolo', 'box-secrets'],
    short: 'Start a new Claude session',
    help:
      'Start a new session. --safe keeps permission prompts on for this one session. ' +
      '--profile=<name> gives it something to do — /profiles lists what this box has — and the app ' +
      'and the fleet can hand it a task in words instead. ' +
      'Without either the session comes up idle, waiting for a person. ' +
      '--secret=<name> lets it fetch that named secret at runtime (fleet-secret <name>); ' +
      'the value stays on this box. --archive=<owner/repo> pushes it to that private repository, ' +
      'on a branch of its own, before it stops and every ten minutes while it runs. ' +
      '--checkpoint-branch=<branch> commits what changed in its git checkout and pushes it to that branch of ' +
      'the checkout’s own GitHub repository every --checkpoint-every (15m when left out; 5m to 4h), and once ' +
      'more when it is stopped: never to main or the repository’s default branch, and never forced. ' +
      '--checkpoint-public=yes lets that be a public repository, where anyone can read what is pushed.',
    run: async (ctx, args, flags, values) => {
      const [name, cwd] = args;
      const skipPermissions = permissionOverride(flags);
      // Before anything else is looked at, so a refused start has touched
      // nothing on the box.
      const ceiling = permissionCeiling(ctx, skipPermissions);
      if (ceiling) return { ok: false, text: ceiling };
      // ONE TOKEN, HELD TO GITHUB'S NAMING RULES, like the protocol holds it:
      // the fleet sends the starter's archive as `--archive=owner/repo`, and a
      // value that is not a repository is refused rather than stored.
      const archive = values?.get('archive') ?? null;
      if (archive !== null && !REPO_RE.test(archive)) {
        return { ok: false, text: 'An archive is a repository, written owner/repo.' };
      }
      const boxSecrets = boxSecretsFlag(values);
      if (boxSecrets === undefined) return { ok: false, text: BOX_SECRETS_WORDS };
      // A CHECKPOINT SETTING (protocol 35, src/core/checkpoint.js), read from
      // the words on the line and held to what the protocol holds a start's
      // to, before anything is started: the fleet sends what a person signed,
      // and a line typed here is checked by the same function.
      /** @type {{ checkpointBranch: string, checkpointEvery?: number, checkpointPublic?: 'yes' }|null} */
      let checkpoint = null;
      if (values?.has('checkpoint-branch') || values?.has('checkpoint-every') || values?.has('checkpoint-public')) {
        const read = checkpointFromWords({
          branch: values.get('checkpoint-branch'),
          ...(values.has('checkpoint-every') ? { every: values.get('checkpoint-every') } : {}),
          ...(values.has('checkpoint-public') ? { public: values.get('checkpoint-public') } : {}),
        });
        if (!read.ok) return { ok: false, text: read.text };
        const can = checkpointsFact(ctx.cfg);
        if (can.checkpoints === false) return { ok: false, text: `${CHECKPOINT_HOST_WHY[/** @type {keyof typeof CHECKPOINT_HOST_WHY} */ (can.checkpointsWhy)] ?? 'This machine cannot push checkpoints.'} Nothing was started.` };
        checkpoint = read.params;
      }
      // title and brief arrive as FIELDS on the context, never parsed out of
      // the command line. A title is prose with spaces in it, and putting prose
      // into a line that is then split is the same mistake `answer` taking an
      // ordinal exists to avoid — it looks bounded and is not.
      // THE MEMBER'S ENGINES (docs/engines.md), read from the one line the
      // fleet sent and held to the rules a member's own list is.
      let engines = null;
      if (typeof ctx.memberEngines === 'string') {
        const read = decodeEngines(ctx.memberEngines);
        if (!read.ok) return { ok: false, text: `The engines this start names do not read: ${read.text}` };
        engines = read.engines;
      }
      const r = await ctx.sessions.start({
        name,
        cwd,
        actor: ctx.actor,
        skipPermissions,
        engines,
        title: ctx.title ?? null,
        brief: ctx.brief ?? null,
        // Typed as `--profile=x`, or supplied as a field by the fleet. The
        // NAME: sessions.start reads the content off this box.
        profile: values?.get('profile') ?? ctx.profile ?? null,
        // THE WORDS, v7: a field beside the command, never parsed out of it —
        // a task is lines of prose and the command line is split on spaces.
        task: typeof ctx.task === 'string' && ctx.task.trim() ? ctx.task : null,
        // Typed as `--secret=x`, or supplied as a field by the fleet. The NAME
        // only, and grants this session permission to fetch that secret's value
        // at runtime — the value lives in the store on this box and is read
        // there. See src/core/secret-store.js.
        secret: values?.get('secret') ?? ctx.secret ?? null,
        archive,
        boxSecrets,
        // ON THE RECORD FROM ITS FIRST WRITE, and so handed to the start
        // rather than added once it has answered. A start answers after the
        // pane is up, and for Claude Code after its Remote Control link has
        // been waited for; a session whose first engine stopped inside that
        // time was handed to its next engine from a record that named no
        // task and no member.
        onRecord: {
          // AS A MEMBER (docs/members.md): `actor` is the member's account,
          // so the session is the member's, on its sign-ins, by everything
          // above. What the record adds is which member, and who asked for
          // it, which is what lets that person and the member's managers
          // see and stop it.
          ...(typeof ctx.member === 'string'
            ? { member: ctx.member, memberName: ctx.memberName ?? null, memberRole: ctx.memberRole ?? null, startedBy: ctx.startedBy ?? null }
            : {}),
          // ON A TASK (docs/tasks.md): the id and the branch, which is what
          // lets the watcher say which task a session coming back to its
          // prompt was work on, and read the result it wrote.
          ...(typeof ctx.taskId === 'string' ? { taskId: ctx.taskId, taskBranch: ctx.taskBranch ?? null } : {}),
          // IN A TREE (docs/session-trees.md): which one, how deep and who
          // started it, which the sidecar checked against what the person
          // signed before it sent the start. The record is what the hub
          // later reads to say whether this session may ask the fleet for
          // sessions of its own, and which tree its asks are in: from here,
          // never from anything the session says.
          ...(typeof ctx.tree === 'string'
            ? { tree: ctx.tree, treeDepth: typeof ctx.treeDepth === 'number' ? ctx.treeDepth : null, treeParent: ctx.treeParent ?? null }
            : {}),
          // ITS CHECKPOINT SETTING, fixed here for the life of the session:
          // nothing the session does changes where its checkpoints go or
          // whether a public repository is allowed. A start on a task pins
          // the repository too, to the one the task names, so the first
          // checkout the session makes is not what decides it.
          ...(checkpoint
            ? {
                checkpointBranch: checkpoint.checkpointBranch,
                checkpointEvery: checkpoint.checkpointEvery ?? CHECKPOINT_MINUTES.default,
                checkpointPublic: checkpoint.checkpointPublic === 'yes',
                ...(typeof ctx.taskId === 'string' && typeof ctx.taskRepo === 'string' && REPO_RE.test(ctx.taskRepo) ? { checkpointRepo: ctx.taskRepo } : {}),
              }
            : {}),
        },
      });
      let text = r.message;
      if (r.ok && archive) text += `\nIt is pushed to ${archive}, on a branch of its own, before it stops and every ten minutes while it runs.`;
      if (r.ok && checkpoint) {
        const every = checkpoint.checkpointEvery ?? CHECKPOINT_MINUTES.default;
        text += `\nIts git checkout is committed and pushed to ${checkpoint.checkpointBranch} every ${every} minutes, and once more when it is stopped.` +
          (checkpoint.checkpointPublic === 'yes'
            ? ' A public repository is allowed: anyone can read what is pushed there.'
            : ' A public repository is refused.');
      }
      // SAID EITHER WAY, the box default included. A start that took the
      // default used to add nothing, and the default is bypassed unless the
      // operator turned it off, so the start that said least was the one that
      // runs commands without asking. Siri, chat and text starts send no mode
      // unless one is chosen, so for them this sentence is the only place it
      // is said.
      if (r.ok) {
        const skip = skipPermissions === null ? ctx.cfg.skipPermissions : skipPermissions;
        const isDefault = skipPermissions === null || skipPermissions === ctx.cfg.skipPermissions;
        text += skip
          ? '\nPermission checks are BYPASSED for this session: it runs commands without asking.'
          : '\nPermission prompts are ON for this session: it stops and asks before it runs a command.';
        if (isDefault) text += ' That is this box\'s default.';
      }
      // SAID EITHER WAY, because the two outcomes need different sentences and
      // the silent one is the one that cost two beta reports. A session with a
      // profile is working; a session without one is waiting, and "waiting"
      // read as "working" is how somebody comes back in an hour to an empty log.
      if (r.ok) {
        const profile = values?.get('profile') ?? ctx.profile ?? null;
        const task = typeof ctx.task === 'string' && ctx.task.trim();
        // An engine behind the runner has no Remote Control to open
        // (docs/engines.md), so an idle one is not sent to it.
        const noLink = Boolean(engines && engines[0].engine !== DEFAULT_ENGINE);
        text += task
          ? '\nStarted on the task it was given — it has its first message already.'
          : profile
            ? `\nStarted on the "${profile}" profile — it has its first message already.`
            : noLink
              ? '\nIT STARTED IDLE. Nothing has been asked of it, and this engine has no Remote Control to ask it through. ' +
                'Stop it and start it with a task, or --profile=<name> (see /profiles).'
              : '\nIT STARTED IDLE. Nothing has been asked of it yet: open Remote Control, or start it with ' +
                'a task, or --profile=<name> (see /profiles).';
      }
      return { ok: r.ok, text, sessions: r.session ? [r.session] : undefined };
    },
  },

  profiles: {
    aliases: ['profile'],
    usage: '/profiles',
    short: 'Task profiles this box can start a session on',
    help:
      'List the task profiles on this host. Each is a file — start a session on one with ' +
      '/new --profile=<name>, and the session comes up with that file as its first message ' +
      'instead of idle. Adding one means putting a file on this box, which needs a shell here. ' +
      'This also reports the house rules a box gives every session, when it has any.',
    run: (ctx) => {
      const have = ctx.sessions.profiles.list();
      // THE OTHER HALF OF THE SAME QUESTION. "What does this box put into a
      // session" has two answers — the first message, and the standing rules —
      // and a person asking one is asking both. Reported here rather than in a
      // verb of its own because there is nothing to choose: house rules either
      // exist on the box or do not.
      //
      // Null when there is no rules file at all, and then nothing is said. A
      // line reading "no house rules" on every box that has never heard of
      // them is a line about a feature nobody is using.
      const rules = describeHouseRules(readHouseRules(ctx.cfg));
      const also = rules ? `\n\n${rules}` : '';
      if (!have.length) {
        return {
          ok: true,
          text:
            'No task profiles on this box, so every session here starts idle.\n' +
            `Add one as ${ctx.cfg.profileDir}/<name>.md — its content becomes the session's first message.` +
            also,
          // EMPTY, NOT ABSENT. "This host has none" and "this host does not
          // know the verb" are different answers and a picker has to tell them
          // apart — null is cannot-tell, [] is nothing.
          profiles: [],
        };
      }
      // The name first and left-aligned: it is the thing that gets typed back.
      const width = Math.max(...have.map((p) => p.name.length));
      const lines = have.map((p) => `${p.name.padEnd(width)}  ${p.summary}`);
      return {
        ok: true,
        text: `${have.length} profile${have.length === 1 ? '' : 's'} on this box:\n${lines.join('\n')}${also}`,
        // AS DATA TOO. An app rendering a picker from the text above would be
        // parsing column padding, and the padding is there for a terminal.
        profiles: have,
        // Tappable, because the whole point is that choosing one is easier than
        // typing a task — and a list you have to retype is a list.
        buttons: have.slice(0, 8).map((p) => ({ label: p.name, command: `/new --profile=${p.name}` })),
      };
    },
  },

  secrets: {
    aliases: ['secret'],
    usage: '/secrets',
    short: 'Named secrets this box can grant a session',
    help:
      'List the named secrets on this host, by NAME only — never their values. Grant one to a session ' +
      'with /new --secret=<name>, and it can fetch that value at runtime (fleet-secret <name>) without the ' +
      'value ever entering its environment. Adding one means putting a file on this box, which needs a ' +
      'shell here — which is what stops a coordinator from choosing what a session may read.',
    run: (ctx) => {
      const names = listSecretNames(ctx.cfg.secretsDir);
      if (!names.length) {
        return {
          ok: true,
          text:
            'No named secrets on this box.\n' +
            `Add one as ${ctx.cfg.secretsDir}/<name> — its contents become the value a session granted ` +
            '`--secret=<name>` can fetch. Keep it out of version control, or seal it with systemd-creds.',
          // EMPTY, NOT ABSENT — the same distinction profiles draws: [] is
          // "this box holds none", a missing key is "too old to know the verb".
          secrets: [],
        };
      }
      return {
        ok: true,
        text: `${names.length} named secret${names.length === 1 ? '' : 's'} on this box:\n${names.join('\n')}`,
        // AS DATA, names only. The coordinator tags each with its hostId so a
        // picker knows which box holds which — the value is never here.
        secrets: names.map((name) => ({ name })),
        buttons: names.slice(0, 8).map((name) => ({ label: name, command: `/new --secret=${name}` })),
      };
    },
  },

  channel: {
    usage: '/channel [stable|rolling]',
    short: 'Which releases this box installs',
    help:
      'Ask with no argument to see which channel this box is on. `stable` takes published releases; ' +
      '`rolling` takes the newest build of main, on every merge. Changing it updates nothing by ' +
      'itself — it decides what the next update is allowed to be.',
    run: (ctx, args) => {
      const [wanted] = args;
      // ON AN APT BOX THE CHANNEL IS THE SUITE on its sources line: stable for
      // a box installed from the package, rolling for a machine made from an
      // image built from main (vm-image.js). The line is root's, so moving it
      // is a unit the upgrade grant lets the hub start (channel.js,
      // switchAptSuite); without the grant it is pinned, and says so, so the
      // picker does not render a choice that is refused.
      if (ctx.cfg.releaseSource === 'apt') {
        const suite = aptSuite(/** @type {any} */ (ctx.cfg));
        const pinned = pinnedByEnv(ctx.cfg);
        if (!wanted) {
          return {
            ok: true,
            text:
              (suite === 'rolling'
                ? 'This box takes Fleetwright from apt’s rolling suite: the newest build of main, on every merge.'
                : 'This box takes Fleetwright from apt’s stable suite: published releases only, each one once its rollout is complete.') +
              (pinned
                ? `\n\nChanging suite needs the upgrade grant on this box: ${grantCommand('upgrades', 'on')}`
                : ''),
            channel: suite,
            channelPinned: pinned,
          };
        }
        const r = switchAptSuite(ctx.cfg, wanted, ctx.exec ? { exec: ctx.exec } : {});
        return {
          ok: r.ok,
          text: r.message,
          channel: r.channel ?? suite,
          channelPinned: pinnedByEnv(ctx.cfg),
        };
      }
      const current = readChannel(ctx.cfg);
      if (!wanted) {
        const pinned = pinnedByEnv(ctx.cfg);
        return {
          ok: true,
          text:
            `This box is on the ${current} channel.\n` +
            (current === 'rolling'
              ? 'It takes the newest build of main, on every merge.'
              : 'It takes published releases only.') +
            // SAID WHEN IT CANNOT BE CHANGED, rather than letting somebody
            // discover it by trying. An operator setting this in the
            // environment has said something deliberate; the app should not
            // look like it disagrees.
            (pinned ? '\n\nSet in this box\'s environment, so it cannot be changed from here.' : ''),
          channel: current,
          channelPinned: pinned,
        };
      }
      const r = writeChannel(ctx.cfg, wanted);
      return {
        ok: r.ok,
        text: r.ok ? `${r.message}${addressNote(ctx.cfg, wanted)}` : r.message,
        ...(r.ok ? { channel: r.channel, channelPinned: false } : { channel: current, channelPinned: pinnedByEnv(ctx.cfg) }),
      };
    },
  },

  sandbox: {
    usage: '/sandbox [minimal|browser|engines|browser-engines]',
    short: 'Which image new sessions run in',
    help:
      'Ask with no argument to see which image this box runs sessions in. `minimal` has no browser and ' +
      'is the default; `browser` is the same image with Chromium in it, about 400MB larger; `engines` ' +
      'has Codex and OpenCode beside Claude Code, and `browser-engines` has both. Running sessions keep ' +
      'the image they started in — this decides what the next one gets.',
    run: (ctx, args) => {
      const [wanted] = args;
      // A MAC RUNS NO SESSION CONTAINER (src/core/platform.js), so there is
      // no image for a session to run in and nothing for this to switch. The
      // coordinator still sends the verb and the fleet's tools still offer
      // it; answered here, refused when asked to change something, and never
      // reported as done. No `sandbox` in the reply: there is none to describe,
      // and the health frame already says null for it.
      if (hostOs() === 'darwin') {
        return wanted
          ? { ok: false, text: `${MAC_NO_SESSION_IMAGE} Nothing was changed.` }
          : { ok: true, text: MAC_NO_SESSION_IMAGE };
      }
      const describe = () => ({
        variant: readVariant(ctx.cfg),
        image: sessionImage(ctx.cfg),
        pinned: sandboxPinned(ctx.cfg),
      });
      if (!wanted) {
        const now = describe();
        return {
          ok: true,
          text:
            `New sessions on this box run in ${now.image}.\n` +
            (now.variant === 'browser'
              ? 'That image has Chromium in it.'
              : now.variant === 'minimal'
                ? 'That image has no browser. Switch to `browser` if a session needs one.'
                : now.variant === 'engines'
                  ? 'That image has Codex and OpenCode beside Claude Code, and no browser.'
                  : now.variant === 'browser-engines'
                    ? 'That image has Chromium, and Codex and OpenCode beside Claude Code.'
                    // NONE OF OURS, SAID AS ITS OWN ANSWER rather than rounded to
                    // the default. A box pointed at its own image is not "minimal",
                    // and telling somebody it is would be a screen reporting a state
                    // it does not know.
                    : 'That is not one of the published variants, so this box is on an image somebody chose.') +
            (now.pinned ? '\n\nFLEETWRIGHT_SANDBOX_IMAGE names it outright and it is not one of the published variants, so there is nothing to switch between from here.' : ''),
          sandbox: now,
        };
      }
      const r = writeVariant(ctx.cfg, wanted);
      return {
        ok: r.ok,
        // THE PULL IS NOT DONE HERE, and the message says so rather than
        // leaving somebody to find out when a session takes four minutes to
        // start. Pulling 400MB inside a command that is meant to answer a phone
        // would block the reply past every timeout between here and the app —
        // ensureSandboxImage already fetches on first use, which is where the
        // waiting belongs and where there is already a message about it.
        text: r.ok ? `${r.message}\nThe image is fetched when the next session needs it, which takes a few minutes the first time.` : r.message,
        sandbox: describe(),
      };
    },
  },

  // WHICH ENGINES THIS BOX'S ADMINS TURNED OFF (v25, docs/engines.md). The
  // image decides what can run; this narrows it. Who may change it is the
  // coordinator's to check, from who administers the box, as for `sandbox`.
  boxengines: {
    usage: '/boxengines [--engines=codex,opencode] [--providers=openrouter,ai-gateway] [--spawn-engines=claude-code,codex=<model>]',
    short: 'Which engines and API providers this box turns off',
    help:
      'Ask with no argument to see what is turned off. `--engines=` with a comma list of codex and opencode ' +
      'replaces the engines turned off, and `--providers=` with openrouter and ai-gateway the API providers; ' +
      'either with nothing after the = turns none off. A list left out is left as it was. What a box can run ' +
      'at all is its image’s (`/sandbox`). `--spawn-engines=` sets what sessions started by sessions run on when ' +
      'they land here, as an engines line like a member’s, and with nothing after the = leaves it to the fleet.',
    run: (ctx, args, _flags, values) => {
      // `--engines=codex` arrives as a value; `--engines=`, which turns none
      // off, has nothing after the = for parse() to call a value and arrives
      // as an argument, read here.
      /** @type {{ engines?: string, providers?: string }} */
      const lists = {};
      for (const key of /** @type {const} */ (['engines', 'providers'])) if (values?.has(key)) lists[key] = String(values.get(key));
      // WHAT SESSIONS STARTED BY SESSIONS RUN ON HERE (v26,
      // docs/session-trees.md): the admins' own word, which wins over the
      // fleet's setting for a child that lands on this box. `""` leaves it
      // to the fleet. A line of engines, read here like a member's.
      /** @type {string|undefined} */
      let spawnEngines = values?.has('spawn-engines') ? String(values.get('spawn-engines')) : undefined;
      for (const arg of args) {
        const m = /^--(engines|providers|spawn-engines)=$/.exec(String(arg));
        if (!m) return { ok: false, text: `"${String(arg).slice(0, 40)}" is not --engines=, --providers= or --spawn-engines=. Nothing was changed.` };
        if (m[1] === 'spawn-engines') spawnEngines = '';
        else lists[/** @type {'engines'|'providers'} */ (m[1])] = '';
      }
      // Read before anything is written, so a line that is not engines
      // changes nothing at all: checkEngines' own sentence.
      const unread = spawnEngines ? decodeEngines(spawnEngines) : null;
      if (unread && !unread.ok) {
        const now = engineReport(ctx.cfg);
        return {
          ok: false,
          text: `${unread.text} Nothing was changed.`,
          enginesOff: now.enginesOff ?? [], apiProvidersOff: now.apiProvidersOff ?? [], spawnEngines: spawnEnginesSetting(ctx.cfg),
        };
      }
      // NOT THE ENGINES OF AN IMAGE OF THE OPERATOR'S OWN: those are the
      // operator's setting alone (engine-box.js), so a list written here
      // would answer ok, change nothing, and take effect unasked the day the
      // box moved to a published image. Refused, and nothing written; its
      // API providers are still turned off and on here.
      //
      // AND NOT WHILE IT CANNOT TELL WHICH IMAGE IT IS ON, which reads the
      // same in the report (no image engines) and is said as what it is.
      if (lists.engines !== undefined && engineReport(ctx.cfg).enginesImage === null) {
        const now = engineReport(ctx.cfg);
        let known = true;
        try {
          readVariant(ctx.cfg);
        } catch {
          known = false;
        }
        return {
          ok: false,
          text: known
            ? 'This box runs sessions in an image of its operator’s own, whose engines come from its operator’s setting on the box, so they are not turned off or on from here. Nothing was changed.'
            : 'This box cannot tell which image it runs sessions in right now, so it changes no engine. Nothing was changed.',
          enginesOff: now.enginesOff ?? [], apiProvidersOff: now.apiProvidersOff ?? [], spawnEngines: spawnEnginesSetting(ctx.cfg),
        };
      }
      const asked = lists.engines !== undefined || lists.providers !== undefined;
      /** @type {{ ok: true } | { ok: false, message: string }} */
      let wrote = asked ? writeOffLists(ctx.cfg, lists) : { ok: true };
      if (wrote.ok && spawnEngines !== undefined) wrote = writeSpawnEngines(ctx.cfg, spawnEngines);
      const r = engineReport(ctx.cfg);
      // `spawnEngines` beside them: `""` not set here, null cannot tell.
      const off = { enginesOff: r.enginesOff ?? [], apiProvidersOff: r.apiProvidersOff ?? [], spawnEngines: spawnEnginesSetting(ctx.cfg) };
      if (wrote.ok === false) return { ok: false, text: `${wrote.message} Nothing was changed.`, ...off };
      // CANNOT TELL IS SAID, never "nothing is off".
      if (r.enginesOff === null || r.apiProvidersOff === null) {
        return { ok: false, text: 'This box cannot read what its admins turned off, so it runs Claude Code alone until it can. Its operator looks at engines-off and providers-off in its state directory.', ...off };
      }
      const names = (/** @type {string[]} */ ids) => ids.map((id) => ENGINES[/** @type {keyof typeof ENGINES} */ (id)]?.says ?? API_PROVIDERS[/** @type {keyof typeof API_PROVIDERS} */ (id)]?.says ?? id).join(' and ');
      const runs = (r.engines ?? []).map((id) => ENGINES[/** @type {keyof typeof ENGINES} */ (id)]?.says ?? id).join(', ');
      return {
        ok: true,
        text:
          `${off.enginesOff.length ? `Turned off here: ${names(off.enginesOff)}.` : 'No engine is turned off here.'} ` +
          `${off.apiProvidersOff.length ? `API providers turned off: ${names(off.apiProvidersOff)}.` : 'No API provider is turned off.'}\n` +
          `New sessions here run ${runs}. Running sessions keep what they started with.` +
          `${off.spawnEngines === null ? '\nThis box cannot read what its admins set for sessions started by sessions, so it starts none until it can.'
            : off.spawnEngines ? `\nSessions started by sessions that land here run on ${enginesWords(/** @type {any} */ (decodeEngines(off.spawnEngines)).engines)}.`
              : ''}`,
        ...off,
      };
    },
  },

  // A SITE ALLOWED FROM A PHONE (protocol 31, docs/egress.md "Allowing a
  // site from the phone"), or taken off again. The sidecar builds this line
  // only from a request the asking person signed (sidecar.js #egressAllow),
  // and `me` is that person: the actor, never a parameter. Written down
  // (egress-allowed.js), then put on the lists of every person it reaches
  // whose sessions are running, whose proxies read them again.
  egressallow: {
    usage: '/egressallow --site=example.com --kind=https|http --scope=me|machine --op=add|remove',
    short: 'Allow a site for sessions here, or stop allowing it',
    help:
      'Puts one site on the lists this box’s proxies read, or takes it off: for your own sessions here ' +
      '(--scope=me) or for everybody’s (--scope=machine), over HTTPS (--kind=https, port 443) or plain HTTP ' +
      '(--kind=http, port 80). Sessions already running reach a site added within a few seconds, and a ' +
      'connection to one taken off is closed. A name, never an address, matched whole.',
    run: async (ctx, _args, _flags, values) => {
      const email = emailFromActor(ctx.actor);
      const r = await changeAllowed(ctx.cfg, {
        site: values?.get('site'), kind: values?.get('kind'), scope: values?.get('scope'), op: values?.get('op'), email,
      });
      if (!r.ok) return { ok: false, code: r.code, text: r.text };
      if (!r.changed) return { ok: true, text: r.text };
      // SAID AS IT IS (C-5): a proxy that could not read its lists again is
      // named, and the change is not claimed as reached where it was not.
      const applied = await ctx.sessions.egressAllowedChanged(r.tag);
      if (applied.failed.length) {
        return {
          ok: false,
          code: 'egress_not_applied',
          text: `${r.text.replace(/ Sessions already running reach it within a few seconds\.$/, '')} It is written down, and reaches running sessions when their proxy can read it: ${applied.failed[0]}`,
        };
      }
      return { ok: true, text: r.text };
    },
  },

  // WHETHER SESSIONS HERE MAY REACH THIS MACHINE'S OWN NETWORK (protocol 33,
  // docs/egress.md "The machine's own network"): the one switch. The sidecar
  // builds this line only from a request whoever runs the box signed, and on
  // a box that pins its admins one of them (sidecar.js #egressAllow,
  // pinned-admins.js isBoxWide). Written down (egress-allowed.js), then every
  // person's proxy with a session running reads it again, in place.
  egresslan: {
    usage: '/egresslan --to=on|off',
    short: 'Let sessions here reach this machine’s own network, or stop',
    help:
      'Whether every session here may reach this machine’s own network through its proxy: its LAN (10/8, ' +
      '172.16/12, 192.168/16), carrier-grade NAT and Tailscale addresses (100.64/10), and IPv6 unique local ' +
      'addresses. Off unless this is turned on. Running sessions see the change within a few seconds, and ' +
      'turning it off closes any connection open to such an address.',
    run: async (ctx, _args, _flags, values) => {
      const r = await changeLan(ctx.cfg, { to: values?.get('to') });
      if (!r.ok) return { ok: false, code: r.code, text: r.text };
      if (!r.changed) return { ok: true, text: r.text };
      // SAID AS IT IS (C-5), as for a site: a proxy that could not read it
      // again is named, and the change is not claimed where it did not land.
      const applied = await ctx.sessions.egressAllowedChanged(null);
      if (applied.failed.length) {
        return {
          ok: false,
          code: 'egress_not_applied',
          text: `${r.text.replace(/ Sessions already running reach it within a few seconds\.$/, '').replace(/, and a connection to it that was open is closed\.$/, '.')} It is written down, and reaches running sessions when their proxy can read it: ${applied.failed[0]}`,
        };
      }
      return { ok: true, text: r.text };
    },
  },

  labels: {
    usage: '/labels [+label|-label]',
    dashWords: true,
    short: 'The labels this box carries',
    help:
      'Labels are how work is aimed: `tag: gpu` on a start, and the scheduler filters before it ranks. ' +
      '`/labels +gpu` adds one, `/labels -gpu` takes it off. Labels the machine derives about itself, and ' +
      'ones from FLEETWRIGHT_LABELS, are listed but cannot be removed from here.',
    run: (ctx, args) => {
      // WHAT THIS BOX ALREADY CARRIES FROM ELSEWHERE, so an add can decline to
      // shadow a fact and a remove can say where the label actually comes from.
      // The sidecar puts the real list here; without one this is empty, which
      // is honest — fleetwright on its own does not know the fleet's labels.
      const given = Array.isArray(ctx.hostLabels) ? ctx.hostLabels : [];
      // WHICH OF THOSE THE MACHINE DERIVED. Computed here rather than sent,
      // because fleetwright owns the configuration auto-labels reads — the two
      // agree by construction instead of by both being kept up to date.
      // Anything given that is not derived came from FLEETWRIGHT_LABELS.
      const auto = autoLabels(ctx.cfg);
      const env = given.filter((l) => !auto.includes(l));
      const known = [...new Set([...given, ...auto])];
      const [arg] = args;
      const answer = (/** @type {{ok: boolean, message: string, labels: string[]}} */ r) => ({
        ok: r.ok,
        text: r.message,
        // The set as DATA, so an app re-renders from the reply rather than
        // waiting for the next health frame — the stale-cache bug the sidecar's
        // post-mutation refresh already exists for, closed a second way.
        setLabels: r.labels,
      });
      if (!arg) {
        const set = readLabels(ctx.cfg);
        const all = describeLabels({ auto, env, set });
        return {
          ok: true,
          text: all.length
            ? `This box has ${all.length} ${all.length === 1 ? 'label' : 'labels'}:\n` +
              all.map((/** @type {{name: string, source: string}} */ l) => `  ${l.name}  (${l.source === 'set' ? 'set here' : l.source === 'env' ? 'FLEETWRIGHT_LABELS' : 'from the machine'})`).join('\n')
            : 'This box has no labels, so only work that names it by host can land here.',
          setLabels: set,
        };
      }
      // `+gpu` and `-gpu`, because a bare word would have to mean one of them
      // and whichever it meant would be wrong half the time.
      if (arg.startsWith('+')) return answer(addLabel(ctx.cfg, arg.slice(1), known));
      if (arg.startsWith('-')) return answer(removeLabel(ctx.cfg, arg.slice(1), known));
      return { ok: false, text: 'Say `/labels +gpu` to add one or `/labels -gpu` to take it off. `/labels` on its own lists them.' };
    },
  },

  resume: {
    aliases: ['continue'],
    usage: '/resume <name> [summary|full]',
    unlisted: ['box-secrets'],
    short: 'Resume a stopped session',
    help: 'Bring a stopped session back with its conversation intact.',
    run: async (ctx, args, _flags, values) => {
      if (!args[0]) {
        // No name given: offer the ones that can actually be resumed rather
        // than making someone go and read /list first.
        const resumable = ctx.sessions.list().filter((s) => s.status !== 'running' && s.uuid);
        if (!resumable.length) return { ok: false, text: 'Nothing to resume. /list shows what exists.' };
        return {
          ok: false,
          text: 'Which session?',
          buttons: sessionButtons(resumable, (s) => `/resume ${s.name}`, (s) => s.name),
        };
      }
      const choice = parseResumeChoice(args[1]);
      if (args[1] && !choice) {
        return { ok: false, text: `"${args[1]}" is not a resume mode. Use "summary" or "full".` };
      }
      const boxSecrets = boxSecretsFlag(values);
      if (boxSecrets === undefined) return { ok: false, text: BOX_SECRETS_WORDS };
      const r = await ctx.sessions.resume({ name: args[0], actor: ctx.actor, choice, boxSecrets });
      // When the session parks at the dialog, turn the two options into taps.
      const waiting = ctx.sessions.awaitingChoice.has(args[0]);
      return {
        ok: r.ok,
        text: r.message,
        sessions: r.session ? [r.session] : undefined,
        buttons: waiting
          ? [
              { label: 'Resume from summary', command: `/resume ${args[0]} summary` },
              { label: 'Resume full session', command: `/resume ${args[0]} full` },
            ]
          : undefined,
      };
    },
  },

  stop: {
    aliases: ['kill', 'close'],
    usage: '/stop <name>',
    short: 'Stop a running session',
    help: 'Stop a session. Its conversation is kept so /resume still works.',
    run: async (ctx, args) => {
      if (!args[0]) {
        const running = ctx.sessions.running();
        if (!running.length) return { ok: false, text: 'Nothing is running.' };
        return {
          ok: false,
          text: 'Which session?',
          buttons: sessionButtons(running, (s) => `/stop ${s.name}`, (s) => s.name),
        };
      }
      // ARCHIVED FIRST, while the container still holds what it made. The
      // stop goes ahead whatever the push says, and the reply carries both.
      const [archived, checkpointed] = await Promise.all([archiveBefore(ctx, args[0], 'stop'), checkpointBefore(ctx, args[0], 'stop')]);
      const r = ctx.sessions.stop({ name: args[0], actor: ctx.actor });
      return { ok: r.ok, text: `${r.message}${checkpointed}${archived}`, sessions: r.session ? [r.session] : undefined };
    },
  },

  list: {
    aliases: ['ls', 'sessions', 'ps'],
    usage: '/list',
    short: 'Show all sessions',
    help: 'Show every session — running and resumable.',
    run: (ctx) => {
      const all = ctx.sessions.list();
      if (!all.length) {
        return { ok: true, text: 'No sessions yet. Start one with /new [name].', sessions: [] };
      }
      const running = all.filter((s) => s.status === 'running');
      const rest = all.filter((s) => s.status !== 'running');
      const lines = [`${running.length}/${sessionLimit(ctx, running.length)} running on ${ctx.cfg.hostname}`, ''];
      for (const s of running) {
        const since = ago(s.createdAt);
        lines.push(
          `▶ ${label(s)}${modeSuffix(ctx, s)}` +
            `${since || s.createdBy ? `\n   ${[since && `started ${since}`, s.createdBy].filter(Boolean).join(' · ')}` : ''}` +
            `${s.rcUrl ? `\n   ${s.rcUrl}` : ''}`,
        );
      }
      if (rest.length) {
        lines.push('', 'Resumable:');
        for (const s of rest) {
          // WHO, WHEN AND WHAT STATE — all three already in the record, none of
          // them on the screen where somebody chooses. A returning user found
          // their own session only because past-them happened to put their name
          // in it; three others shared a title and a glyph.
          // `updatedAt`, not an invented lastActivityAt: it is the last time the
          // record changed, which is the closest thing to "when did this stop
          // mattering". stoppedAt is more precise when present.
          const facts = [restState(s), ago(s.stoppedAt || s.updatedAt || s.createdAt), s.createdBy]
            .filter(Boolean)
            .join(' · ');
          lines.push(`◼ ${label(s)}${facts ? `\n   ${facts}` : ''}`);
        }
      }
      // One tap per session: stop what's running, resume what isn't.
      const buttons = [
        ...sessionButtons(running, (s) => `/stop ${s.name}`, (s) => `Stop ${s.name}`),
        ...sessionButtons(
          rest.filter((s) => s.uuid),
          (s) => `/resume ${s.name}`,
          (s) => `Resume ${s.name}`,
        ),
      ].slice(0, 10);
      return { ok: true, text: lines.join('\n'), sessions: all, buttons };
    },
  },

  status: {
    aliases: ['info'],
    usage: '/status [name]',
    short: 'Hub health, or one session',
    help: 'Hub health, or details for one session.',
    run: (ctx, args) => {
      if (!args[0]) {
        const all = ctx.sessions.list();
        const running = all.filter((s) => s.status === 'running').length;
        const auth = ctx.login.status();
        return {
          ok: true,
          text: [
            `fleetwright on ${ctx.cfg.hostname}`,
            // CAPACITY, AND NOT A HEADCOUNT. This said "N known" beside the
            // running figure, and the two are not the same kind of fact: how
            // full a box is belongs to the box, and how many sessions exist on
            // it is a count of PEOPLE'S WORK. This box does not know who is
            // asking — that is deliberate, and it is why the visibility filter
            // lives at the coordinator — so a number it cannot scope to a
            // person must not be one it publishes.
            //
            // It leaked through the coordinator to any member: `/list` is
            // filtered to your own sessions and this line said how many more
            // there were. Nothing could act on the difference; it only said
            // that other people were here.
            //
            // `/list` answers "what is there" for whoever may see it.
            `${running}/${sessionLimit(ctx, running)} sessions running`,
            `workdir: ${ctx.cfg.workdir}`,
            // NOT `loggedIn`. The box having no Claude account of its own is
            // the ORDINARY state under one-account-per-person; reporting it as
            // "NOT LOGGED IN — run /login" told a beta tester the fleet was
            // dead while sessions started fine. What matters is whether anybody
            // has linked an account, because that is what a session runs as.
            `claude: ${describeAccounts(ctx)}`,
          ].join('\n'),
        };
      }
      // view(), not get(): the record plus what is known about it right now —
      // the phases and the cost below are not on the record, and this reply is
      // what fleet_status, fleet_await and a Telegram chat all read.
      const s = ctx.sessions.view(args[0]);
      if (!s) return { ok: false, text: `No session named "${args[0]}".` };
      const lines = [
        `${label(s)} — ${s.status}`,
        `cwd: ${s.cwd}`,
        `permissions: ${effectiveSkip(ctx, s) ? 'bypassed (--dangerously-skip-permissions)' : 'prompts enabled'}` +
          (s.skipPermissions === null ? ' [global default]' : ' [set for this session]'),
        `conversation: ${s.uuid || 'none recorded (cannot be resumed)'}`,
        s.rcUrl ? `remote control: ${s.rcUrl}` : null,
        s.detail ? `last: ${s.detail}` : null,
        s.createdBy ? `started by: ${s.createdBy}` : null,
        s.status === 'running' ? `time: ${describePhases(/** @type {any} */ (s).phases)}` : null,
        `cost: ${describeSpent(/** @type {any} */ (s).spent)}`,
        s.checkpointBranch ? `checkpoints: ${describeCheckpoint(s)}` : null,
      ].filter(Boolean);
      return { ok: true, text: /** @type {string[]} */ (lines).join('\n'), sessions: [s] };
    },
  },

  // --- the workspace --------------------------------------------------------
  //
  // Five commands rather than one with a subcommand, matching the five verbs
  // for the same reason: `mutating` has to be true of the destructive ones and
  // false of the others, and a single command cannot be both.
  files: {
    usage: '/files <name> [path]',
    short: "List a directory in a session's workspace",
    help: 'One level of a session workspace. Paths are relative to its root; leave the path off for the root.',
    run: (ctx, args) => {
      if (!args[0]) return { ok: false, text: 'Usage: /files <name> [path]' };
      const r = listFiles(ctx.cfg, args[0], args[1] || '.', ctx.sessions.get?.(args[0]) ?? null);
      // ENTRIES TRAVEL AS A FIELD, not only inside the prose. An app that
      // recovered them by parsing the rendered list would break the first time
      // the wording changed — the same argument that put the authorization URL
      // in a field rather than in the message (see connect, above).
      return { ok: r.ok, text: r.text, entries: r.entries };
    },
  },

  readfile: {
    usage: '/readfile <name> <path>',
    short: "Read a text file from a session's workspace",
    help: 'Text only, and bounded. A binary file or one over 256KB is refused rather than dumped.',
    run: (ctx, args) => {
      if (!args[0] || !args[1]) return { ok: false, text: 'Usage: /readfile <name> <path>' };
      const r = readFile(ctx.cfg, args[0], args[1], ctx.sessions.get?.(args[0]) ?? null);
      return { ok: r.ok, text: r.text };
    },
  },

  writefile: {
    usage: '/writefile <name> <path>',
    short: "Write a file in a session's workspace",
    help:
      'The content travels as a field beside the command, not as an argument — a file has newlines and ' +
      'leading whitespace that matter. Replaces whatever was there.',
    run: (ctx, args) => {
      if (!args[0] || !args[1]) return { ok: false, text: 'Usage: /writefile <name> <path>' };
      if (typeof ctx.content !== 'string') {
        return { ok: false, text: 'No content was sent. /writefile takes the file body as a field, not an argument.' };
      }
      const r = writeFile(ctx.cfg, args[0], args[1], ctx.content, ctx.sessions.get?.(args[0]) ?? null);
      return { ok: r.ok, text: r.text };
    },
  },

  copyfile: {
    usage: '/copyfile <name> <path> <to>',
    short: "Copy a file or directory within a session's workspace",
    help: 'Both ends are confined to the workspace: a copy is a write, and a write that lands outside is the same problem as a read that starts outside.',
    run: (ctx, args) => {
      if (!args[0] || !args[1] || !args[2]) return { ok: false, text: 'Usage: /copyfile <name> <path> <to>' };
      const r = copyFile(ctx.cfg, args[0], args[1], args[2], ctx.sessions.get?.(args[0]) ?? null);
      return { ok: r.ok, text: r.text };
    },
  },

  deletefile: {
    usage: '/deletefile <name> <path>',
    short: "Delete a file or directory from a session's workspace",
    help: 'Not recoverable. /forget takes the whole workspace and keeps it for seven days; this takes part of it and keeps nothing.',
    run: (ctx, args) => {
      if (!args[0] || !args[1]) return { ok: false, text: 'Usage: /deletefile <name> <path>' };
      const r = deleteFile(ctx.cfg, args[0], args[1], ctx.sessions.get?.(args[0]) ?? null);
      return { ok: r.ok, text: r.text };
    },
  },

  answer: {
    usage: '/answer <name> <1-9> [promptId]',
    short: 'Answer a prompt a session is waiting on',
    help: 'Select one of the numbered options the session is showing. Never free text — see docs/plan.md.',
    run: async (ctx, args) => {
      const [name, choice, promptRef] = args;
      if (!name || !choice) return { ok: false, text: 'Usage: /answer <name> <1-9> [promptId]' };
      const option = Number(choice);
      if (!Number.isInteger(option) || option < 1 || option > 9) {
        return { ok: false, text: 'The choice must be a number from 1 to 9 — one of the options shown.' };
      }
      const r = ctx.sessions.answer(name, option, promptRef || null);
      return { ok: r.ok, text: r.message };
    },
  },

  // A MESSAGE, TYPED INTO A SESSION THAT IS ALREADY RUNNING (protocol 34).
  //
  // The owner's words: "types a text message into a running session's
  // prompt, as if a person typed it." The line names the session and says
  // whether to interrupt; THE WORDS ARE A FIELD (`ctx.message`), and a word
  // after the name is refused rather than read as part of them. Otherwise
  // `/send build rm -rf` would be a way to put text on a line that every
  // surface logs and that parse() splits into flags. `answer` above stays an
  // ordinal: it picks an option this box published, and this does not.
  //
  // WHO MAY is not asked here, as it is not for `answer`: the fleet's
  // coordinator decides whose session it is, and this box's sidecar checks
  // that again against its own records before the line reaches this file.
  send: {
    usage: '/send <name> [--interrupt]',
    short: 'Type a message into a running session',
    help:
      'Types the message into the session’s prompt as its next instructions. A session at its prompt is typed to now; one that is working ' +
      'is not interrupted, and the message waits in line until it is back at its prompt. Nothing is typed into a question. ' +
      '--interrupt presses Esc first, which stops what it is doing. The words travel beside the command, never on it.',
    run: async (ctx, args, flags) => {
      const [name, ...more] = args;
      if (!name) return { ok: false, text: 'Usage: /send <name> [--interrupt]' };
      if (more.length) {
        return { ok: false, code: 'bad_params', text: 'The message is sent beside the command, not on it: /send takes a session’s name and nothing after it. Nothing was sent.' };
      }
      if (typeof ctx.message !== 'string' || !ctx.message.trim()) {
        return { ok: false, code: 'bad_params', text: 'No message was sent. /send takes the words as a field, not an argument.' };
      }
      const r = await ctx.sessions.send({ name, text: ctx.message, actor: ctx.actor, id: ctx.messageId ?? null, interrupt: flags.has('interrupt') });
      return {
        ok: r.ok,
        text: r.message,
        ...(r.code ? { code: r.code } : {}),
        ...(r.sent ? { sent: r.sent } : {}),
        ...(typeof r.position === 'number' ? { position: r.position } : {}),
        ...(typeof r.queuedMessages === 'number' ? { queuedMessages: r.queuedMessages } : {}),
        ...(typeof r.interrupted === 'boolean' ? { interrupted: r.interrupted } : {}),
        ...(r.why ? { why: r.why } : {}),
        // Which message it was (protocol 36), as its events say it.
        ...(typeof r.messageId === 'string' ? { messageId: r.messageId } : {}),
      };
    },
  },

  forget: {
    usage: '/forget <name>',
    short: 'Stop a session and put it in the bin',
    help: 'Stop a session and take it out of the list. Recoverable with /restore for seven days, ' +
      'because this used to be the one action here with no undo.',
    run: async (ctx, args) => {
      if (!args[0]) return { ok: false, text: 'Which session? Try /forget <name>.' };
      const [archived, checkpointed] = await Promise.all([archiveBefore(ctx, args[0], 'forget'), checkpointBefore(ctx, args[0], 'forget')]);
      const r = ctx.sessions.forget({ name: args[0] });
      return { ok: r.ok, text: `${r.message}${checkpointed}${archived}` };
    },
  },

  restore: {
    usage: '/restore <name>',
    short: 'Bring a forgotten session back',
    help: 'Take a session out of the bin. Its conversation and workspace were never deleted, so it ' +
      'comes back exactly as it was and can be resumed.',
    run: (ctx, args) => {
      if (!args[0]) {
        // The list IS the answer to "which one?", so give it rather than a
        // usage line somebody then has to go and satisfy.
        const bin = ctx.sessions.binned();
        if (!bin.length) return { ok: false, text: 'The bin is empty.' };
        return { ok: false, text: `Which one?\n${describeBin(bin)}` };
      }
      const r = ctx.sessions.restoreFromBin({ name: args[0] });
      return { ok: r.ok, text: r.message };
    },
  },

  purge: {
    usage: '/purge <name>',
    short: 'Delete a session for good',
    help: 'Delete the conversation and the workspace now, with no recovery. This is what /forget used to do.',
    run: async (ctx, args) => {
      if (!args[0]) return { ok: false, text: 'Which session? Try /purge <name>.' };
      const [archived, checkpointed] = await Promise.all([archiveBefore(ctx, args[0], 'purge'), checkpointBefore(ctx, args[0], 'purge')]);
      const r = ctx.sessions.purge({ name: args[0] });
      return { ok: r.ok, text: `${r.message}${checkpointed}${archived}` };
    },
  },

  bin: {
    aliases: ['trash'],
    usage: '/bin',
    short: 'What is still recoverable',
    help: 'Sessions that have been forgotten but not yet deleted, soonest to expire first.',
    run: (ctx) => {
      const bin = ctx.sessions.binned();
      return bin.length
        ? { ok: true, text: describeBin(bin) }
        : { ok: true, text: 'The bin is empty. /forget puts a session here rather than deleting it.' };
    },
  },

  // --- Claude account ------------------------------------------------------

  accounts: {
    aliases: ['account'],
    usage: '/accounts [remove <email>]',
    short: 'Which people have linked their own Claude account',
    help: 'Linked accounts are seeded into the sessions that person starts; everyone else uses the shared one. Link with /login for <email>.',
    run: async (ctx, args) => {
      const store = new Accounts(ctx.cfg.stateDir);
      if ((args[0] || '').toLowerCase() === 'remove') {
        const email = normaliseEmail(args[1]);
        if (!email) return { ok: false, text: 'Usage: /accounts remove <email>' };
        return store.remove(email)
          // THERE IS NO SHARED ACCOUNT TO FALL BACK TO. This said there was,
          // which was true until docs/one-account-per-person.md and is now the
          // opposite of what happens: unlinking is what STOPS somebody being
          // able to start a session, and a message promising a fallback sends
          // them off to discover that at the worst moment.
          ? {
            ok: true,
            text:
              `Unlinked ${email}. They cannot start sessions on this box until they connect an account again — `
              + 'there is no shared one to fall back to. Sessions already running keep what they were seeded with.',
          }
          : { ok: false, text: `${email} has no linked account.` };
      }
      const linked = store.list();
      // ON A VAULT BOX THE LIST IS OF COPIES NOBODY USES, and saying it is
      // the list of who can start a session would be the opposite of true.
      if (vaultBox(ctx.cfg)) {
        return {
          ok: true,
          text: linked.length
            ? `Linked here, and not used:\n${linked.map((e) => `  ${e}`).join('\n')}\n\n`
              + 'This box takes every Claude login from the vaults of the people who approved it, so a session runs on '
              + 'what its starter keeps there. Remove these with /accounts remove <email>.'
            : 'Nothing is linked here. This box takes every Claude login from the vaults of the people who approved it.',
        };
      }
      return {
        ok: true,
        // THE SHARED FALLBACK NO LONGER EXISTS. Both sentences here described
        // it, months after one-account-per-person removed it — so this command
        // told people every session was covered while the coordinator on the
        // same box refused to place work for exactly the opposite reason. Two
        // components, one machine, contradictory stories, and a beta tester
        // stuck between them.
        text: linked.length
          ? `Linked accounts:\n${linked.map((e) => `  ${e}`).join('\n')}\n\n` +
            'A session runs on the account of whoever starts it. Anybody not on this list cannot start one here.'
          : 'Nobody has linked an account on this box, so no session started here can do anything yet.\n' +
            'Link one with:  /login for <email>   (or `fleetwright login for <email>` on the box itself)',
      };
    },
  },

  login: {
    aliases: ['auth'],
    usage: '/login [console|status|cancel|logout|for <email>]',
    short: 'Log this box into Claude',
    help: 'Log this box into a Claude account without SSH. Bare /login starts the subscription flow. ' +
      '/login for <email> links THAT PERSON\u2019S account instead \u2014 the box stays on its own login, ' +
      'and sessions they start run on theirs.',
    run: async (ctx, args) => {
      const sub = (args[0] || '').toLowerCase();
      if (sub === 'status') return { ok: true, text: describe(ctx.login.status()) };
      // A LOGIN STARTED HERE IS A LINK, whether for a named person or for the
      // box, whose own login is adopted as a linked account when the service
      // starts (accounts.js, adoptBoxAccount). Cancel and logout still work.
      if (sub !== 'cancel' && sub !== 'logout') {
        const refused = vaultLinkRefusal(ctx, HOST_ROW);
        if (refused) return refused;
      }
      if (sub === 'for') {
        // Linking a person, not logging in the box. Same OAuth, same pasted
        // code \u2014 but the credential lands in the accounts store under their
        // email, in an isolated CLAUDE_CONFIG_DIR, and the box login is never
        // touched. docs/accounts.md.
        const email = normaliseEmail(args[1]);
        if (!email) return { ok: false, text: 'Usage: /login for <email> \u2014 the address they sign the FLEET in with.' };
        const r = await ctx.login.start({ actor: ctx.actor, linkFor: email });
        return {
          ok: r.ok,
          text: r.ok ? `Linking a Claude account for ${email}.\n${r.message ?? ''}` : r.message,
          // THE URL AS A FIELD, not only inside the prose. An app that had to
          // find it by scraping the message would break the first time the
          // wording changed — and this particular string is the one a person
          // is about to hand their Claude password to, so it is the last
          // thing that should be recovered by regex.
          connections: connectionsPayload(ctx, { url: r.url ?? null }),
        };
      }
      if (sub === 'cancel') return { ok: true, text: ctx.login.cancel().message };
      if (sub === 'logout') {
        const r = ctx.login.logout();
        return { ok: r.ok, text: r.message };
      }
      const current = ctx.login.status();
      if (current.loggedIn && sub !== 'force' && sub !== 'console') {
        return {
          ok: true,
          text: `${describe(current)}\n\nAlready logged in. /login force to replace it, or /login logout first.`,
        };
      }
      const r = await ctx.login.start({
        actor: ctx.actor,
        mode: sub === 'console' ? 'console' : 'claudeai',
      });
      return { ok: r.ok, text: r.message, connections: connectionsPayload(ctx, { url: r.url ?? null }) };
    },
  },

  // --- Other credentials ---------------------------------------------------

  connect: {
    usage: '/connect [github|cloudflare] [--host]',
    short: 'Connect a GitHub or Cloudflare token',
    help:
      'Opens the provider\u2019s own token page with the right scopes pre-ticked. You create the token, ' +
      'on your account, and paste it back with /link. Nothing of ours sits in the middle of that page, ' +
      'and you can revoke it from the same place at any time.',
    run: async (ctx, args, flags) => {
      const host = ctx.cfg.hostname;
      const which = (args[0] || '').toLowerCase();
      const boxRow = flags?.has('host') === true;
      // THE SAME ANSWER FOR BOTH SURFACES. Chat reads the prose; an app reads
      // `connections` and renders a picker from it — which is why the
      // catalogue travels rather than being hardcoded in two mobile clients.
      // A provider added to the table appears in both apps with no app change,
      // which is the entire reason the verbs are connect/link/unlink and not
      // github/cloudflare.
      const structured = connectionsPayload(ctx, {}, { host: boxRow });
      // THE LISTING STILL ANSWERS: it says what is here, which is what a
      // person tidying a vault box up needs to see. Asking for a token page
      // to make one is the link.
      if (which) {
        const refused = vaultLinkRefusal(ctx, boxRow ? HOST_ROW : rowForActor(ctx.actor));
        if (refused) return refused;
      }
      if (!which) {
        const have = new Map(structured.connected.map((c) => [c.provider, c]));
        return {
          ok: true,
          connections: structured,
          text: catalogue(host)
            .map((c) => {
              const it = have.get(c.provider);
              return `${c.label}: ${it ? `connected${it.account ? ` as ${it.account}` : ''}${it.vault ? ' (from your vault)' : ''}` : 'not connected'}\n  /connect ${c.provider}`;
            })
            .join('\n'),
        };
      }
      const found = structured.catalogue.find((c) => c.provider === which);
      if (!found) {
        return { ok: false, text: `No provider called "${which}". Try /connect on its own to see the list.` };
      }
      return {
        ok: true,
        connections: structured,
        text:
          `Create a ${found.label} token here:\n${found.url}\n\n${found.hint}\n\n` +
          `Then send it back: /link ${found.provider} <token>\n` +
          `It is checked against ${found.label} before it is stored, and exported to new sessions as ${found.env.join(' and ')}.`,
      };
    },
  },

  link: {
    usage: '/link <provider> <token> [--host]',
    secretWords: true,
    dashWords: true,
    short: 'Store a token from /connect',
    help: 'Verifies the token with the provider before storing it, so a typo fails here rather than four hours into a session. ' +
      '--host stores it as the BOX\u2019s token, which every session on this machine gets; without it the token is yours alone.',
    run: async (ctx, args, flags) => {
      const provider = (args[0] || '').toLowerCase();
      // args[1] and nothing else. A token has no spaces, and joining the rest
      // would silently accept a paste that picked up half the page.
      const secret = (args[1] || '').trim();
      if (!provider || !secret) return { ok: false, text: 'Usage: /link <provider> <token>' };
      if (args.length > 2) {
        return { ok: false, text: 'That looks like more than a token \u2014 paste just the token itself.' };
      }
      if (!isProvider(provider)) {
        return { ok: false, text: `No provider called "${provider}". Try /connect on its own to see the list.` };
      }
      // WHOSE ROW. `--host` is the box's shared one, which the coordinator
      // gates on admin; anything else is the caller's own, and an actor whose
      // identity cannot be resolved gets a refusal rather than the shared row.
      // Decided before the token is sent to the provider, so a refusal does
      // not cost a check against GitHub first.
      const boxRow = flags?.has('host') === true;
      const row = boxRow ? HOST_ROW : rowForActor(ctx.actor);
      if (row === null) {
        return { ok: false, text: 'Could not tell whose credential this is, so nothing was stored.' };
      }
      const refused = vaultLinkRefusal(ctx, row);
      if (refused) return refused;
      const checked = await verifyToken(provider, secret);
      if (!checked.ok) return { ok: false, text: checked.message };
      const store = new Connections(ctx.cfg.stateDir);
      const saved = store.save(row, provider, secret, checked.account ?? null, checked.granted ?? null);
      return {
        ok: saved.ok,
        text: `${checked.message}\n${saved.message}`,
        // §7: one round trip per action. A client that has to ask again to
        // find out whether the thing it just did worked is a client that
        // shows a stale screen for one refresh interval.
        connections: connectionsPayload(ctx, {}, { host: boxRow }),
      };
    },
  },

  verify: {
    aliases: ['test'],
    usage: '/verify <provider> [--host]',
    short: 'Check a stored token still works',
    help:
      'Asks the provider what the stored token can actually do. A token can be revoked, expire, or have '
      + 'its permissions narrowed long after it was stored, and nothing here would know until a session failed.',
    run: async (ctx, args, flags) => {
      const provider = (args[0] || '').toLowerCase();
      if (!provider) return { ok: false, text: 'Usage: /verify <provider>' };
      if (provider === 'claude') return { ok: true, text: await verifyClaude(ctx) };
      const row = flags?.has('host') === true ? HOST_ROW : rowForActor(ctx.actor);
      if (row === null) return { ok: false, text: 'Could not tell whose credential to check.' };
      const r = await new Connections(ctx.cfg.stateDir).check(row, provider);
      if (!r.ok) return { ok: false, text: r.message };
      const lines = [r.message];
      if (r.granted?.length) lines.push(`\nIt has: ${r.granted.join(', ')}`);
      if (r.missing?.length) lines.push(`It is missing: ${r.missing.join(', ')}`);
      else if (r.missing) lines.push('Nothing it is asked for is missing.');
      else if (!r.granted) lines.push(`\n${PROVIDERS[provider]?.label ?? provider} does not report what a token was granted.`);
      return { ok: true, text: lines.join('\n'), check: r };
    },
  },

  renew: {
    usage: '/renew <provider> <client-id> <refresh-token>',
    secretWords: true,
    dashWords: true,
    short: 'Let this box keep a connection alive by itself',
    help:
      'An OAuth access token from GitHub or Cloudflare is not renewed by being used — it is replaced '
      + 'by an exchange that needs that provider\u2019s client secret. This stores what that exchange '
      + 'needs, in a file no session is given, and the box renews on its own from then on.',
    run: async (ctx, args) => {
      // The fourth argument is the client secret an older coordinator still
      // sends. It is READ AND DISCARDED: it belongs in the sidecar's memory,
      // delivered on the config frame, not in a file on this box.
      const [provider, clientId, refresh] = args;
      // The two providers whose tokens renew by exchange. Not `isProvider`,
      // which would admit claude — a provider with no refresh tokens and
      // nothing this file could do with one.
      if (!['github', 'cloudflare'].includes(provider) || !clientId || !refresh) {
        return { ok: false, text: 'Usage: /renew <github|cloudflare> <client-id> <refresh-token>' };
      }
      const row = rowForActor(ctx.actor);
      // Fails closed. There is no row to write to, so nothing is written —
      // rather than falling back to one other people read.
      if (row === null) return { ok: false, text: 'Could not tell whose connection this is, so nothing was stored.' };
      // What keeps a link alive is part of the link.
      const refused = vaultLinkRefusal(ctx, row);
      if (refused) return refused;
      const store = new Connections(ctx.cfg.stateDir);
      const saved = store.saveRenewal(row, provider, { clientId, refresh });
      if (!saved.ok) return { ok: false, text: saved.message };
      // NOT RENEWED HERE. The token that arrived with this connection is
      // minutes old and has its full eight hours; spending an exchange now
      // would rotate the refresh token for nothing. The timer picks it up when
      // there is something to gain.
      return { ok: true, text: saved.message, connections: connectionsPayload(ctx, {}, { host: false }) };
    },
  },

  unlink: {
    usage: '/unlink <provider> [--host]',
    short: 'Forget a stored token',
    help: 'Removes it from this box. It stays live on your account until you revoke it with the provider.',
    run: async (ctx, args, flags) => {
      const provider = (args[0] || '').toLowerCase();
      if (!provider) return { ok: false, text: 'Usage: /unlink <provider>' };
      const boxRow = flags?.has('host') === true;
      const row = boxRow ? HOST_ROW : rowForActor(ctx.actor);
      if (row === null) return { ok: false, text: 'Could not tell whose credential this is, so nothing was removed.' };
      const r = new Connections(ctx.cfg.stateDir).remove(row, provider);
      return { ok: r.ok, text: r.message, connections: connectionsPayload(ctx, {}, { host: boxRow }) };
    },
  },

  runnerrepo: {
    usage: '/runnerrepo <owner/repo>',
    short: 'Check a repository as a place to start temporary machines from',
    help:
      'Asks GitHub, with YOUR GitHub connection on this box, whether a repository can start runners for you: '
      + 'that it is public, that the Fleetwright GitHub App reaches it with Actions write, and which runner '
      + 'workflows it carries. Changes nothing. See docs/runner-central.md.',
    run: async (ctx, args) => {
      const repo = String(args[0] || '');
      if (!repo) return { ok: false, text: 'Usage: /runnerrepo <owner/repo>' };
      // WHOSE GITHUB, resolved exactly as `provision` resolves it and for the
      // same reason: the answer is about what THIS PERSON's connection can do
      // there, and the box's own row would answer for somebody else.
      const row = rowForActor(ctx.actor);
      if (row === null || row === HOST_ROW) {
        return { ok: false, text: 'Could not tell whose GitHub connection to check with.' };
      }
      // FROM THEIR VAULT, as everything of a fleet person's is (vault-store.js).
      const token = vaultToken(ctx.cfg, row, 'github');
      if (!token) {
        return {
          ok: false,
          text:
            'Your vault gives this box no GitHub sign-in, and the check is made with your own. '
            + 'Keep GitHub in your vault under You › Credentials, approve this box, and check again.',
          // AS DATA as well as prose: a coordinator with several boxes asks
          // the next one when this is the only reason, rather than reading it
          // out of the sentence.
          needsConnection: 'github',
        };
      }
      const check = await checkRunnerRepo({ repo, token });
      // THE ANSWER AS DATA, beside the sentence. A screen shows public,
      // installed and the platforms as three rows, and a row that had to parse
      // "can start linux, macos machines" out of prose would break the day the
      // sentence is reworded.
      return { ok: check.ok, text: check.message, runnerRepo: check };
    },
  },

  linkrepo: {
    usage: '/linkrepo <archive|runners|templates> <owner/repo>',
    short: 'Check a repository for one role of a linked repository',
    help:
      'Asks GitHub, with YOUR GitHub connection on this box, whether a repository fits a role: an archive '
      + 'has to be private and writable, runners public with the runner workflows, templates readable. '
      + 'Changes nothing; linking is done from the app. See docs/linked-repos.md.',
    run: async (ctx, args) => {
      const [role = '', repo = ''] = args.map(String);
      if (!LINK_ROLES.includes(role) || !repo) return { ok: false, text: `Usage: /linkrepo <${LINK_ROLES.join('|')}> <owner/repo>` };
      // WHOSE GITHUB, as `runnerrepo` resolves it: the answer is about what
      // THIS PERSON's connection can do there.
      const row = rowForActor(ctx.actor);
      if (row === null || row === HOST_ROW) {
        return { ok: false, text: 'Could not tell whose GitHub connection to check with.' };
      }
      // FROM THEIR VAULT, as everything of a fleet person's is (vault-store.js).
      const token = vaultToken(ctx.cfg, row, 'github');
      if (!token) {
        return {
          ok: false,
          text:
            'Your vault gives this box no GitHub sign-in, and the check is made with your own. '
            + 'Keep GitHub in your vault under You › Credentials, approve this box, and check again.',
          // As data, so a coordinator with several boxes asks the next one.
          needsConnection: 'github',
        };
      }
      const check = await checkLinkedRepo({ role, repo, token, ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}) });
      return { ok: check.ok, text: check.message, linkedRepo: check };
    },
  },

  checkpoint: {
    usage: '/checkpoint <name>',
    short: 'Commit and push a session’s checkout to its checkpoint branch now',
    help:
      'Commits what changed in the session’s git checkout and pushes it to the branch it was started with '
      + '(/new --checkpoint-branch=<branch>), now rather than on its interval. Never to main or the repository’s '
      + 'default branch, never forced, and files that look like credentials are left out. See docs/checkpoints.md.',
    run: async (ctx, args) => {
      const name = String(args[0] || '');
      if (!name) return { ok: false, text: 'Which session? Try /checkpoint <name>.' };
      const rec = ctx.sessions.registry.get(name);
      if (!rec) return { ok: false, text: `No session named "${name}".` };
      if (!rec.checkpointBranch) return { ok: false, text: `"${name}" has no checkpoint branch: it was started without one, and one is not added later.` };
      const r = await checkpointSession({ cfg: ctx.cfg, registry: ctx.sessions.registry, name, reason: 'asked', ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}) });
      return { ok: r.ok !== false, text: r.text };
    },
  },

  archive: {
    usage: '/archive <name>',
    short: 'Push a session to its archive now',
    help:
      'Pushes the session to the private archive repository its owner linked, on its own branch: the '
      + 'console, the transcript where this box can read it, and what changed in the workspace. It happens '
      + 'by itself before a stop and every ten minutes; this is for now. See docs/linked-repos.md.',
    run: async (ctx, args) => {
      const name = String(args[0] || '');
      if (!name) return { ok: false, text: 'Which session? Try /archive <name>.' };
      const rec = ctx.sessions.registry.get(name);
      if (!rec) return { ok: false, text: `No session named "${name}".` };
      if (!rec.archive) return { ok: false, text: `"${name}" has no archive: it was started by somebody with none linked.` };
      const r = await archiveSession({ cfg: ctx.cfg, registry: ctx.sessions.registry, name, reason: 'asked', ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}) });
      return { ok: r.ok, text: r.text };
    },
  },

  githubaccess: {
    usage: '/githubaccess <owner/repo>',
    short: 'Say what your GitHub connection here can do in one repository',
    help:
      'Asks GitHub, with YOUR GitHub connection on this box, whose account it is and whether it can read or push '
      + 'to a repository. Answers with facts, never the token. The sidecar asks this before it mints a runner a '
      + 'token for that repository, so the token cannot exceed you. See docs/runner-central.md.',
    run: async (ctx, args) => {
      const repo = String(args[0] || '');
      if (!repo) return { ok: false, text: 'Usage: /githubaccess <owner/repo>' };
      // WHOSE CONNECTION, resolved as runnerrepo resolves it: the person the
      // verified actor names, never the box's shared row, because the answer
      // decides what somebody else's runner may be handed.
      const row = rowForActor(ctx.actor);
      if (row === null || row === HOST_ROW) {
        return { ok: false, text: 'Could not tell whose GitHub connection to check with.' };
      }
      // FROM THEIR VAULT, as everything of a fleet person's is (vault-store.js).
      const token = vaultToken(ctx.cfg, row, 'github');
      if (!token) {
        return {
          ok: false,
          text: 'Your vault gives this box no GitHub sign-in, and a runner\u2019s token is checked against your own.',
          needsConnection: 'github',
        };
      }
      const access = await checkRepoAccess({ repo, token });
      // AS DATA, and only these fields: an id, a login, a name and two
      // booleans. The shape is what guarantees the token is not among them.
      return {
        ok: access.ok,
        text: access.message,
        githubAccess: access.ok
          ? { userId: access.userId, login: access.login, repo: access.repo, pull: access.pull, push: access.push }
          : null,
      };
    },
  },

  provision: {
    usage: '/provision <macos|windows|linux|android> [minutes] [--image <image>]',
    short: 'Ask for a temporary machine that joins the fleet',
    help:
      'Dispatches a workflow in the fleet\u2019s runner repository, which brings up a GitHub Actions runner that '
      + 'enrols itself as an ephemeral host for the minutes you name and is destroyed when the job ends. It is '
      + 'dispatched with YOUR GitHub connection on this box \u2014 so it can only start a workflow you could have '
      + 'started yourself, and the runner belongs to you. See docs/runner-central.md.',
    run: async (ctx, args, flags, values) => {
      // `--image <image>` anywhere after the platform, so the minutes stay
      // optional and positional as they always were. parse() takes the word
      // after it as the value, because the usage above writes one there;
      // `--image` with nothing after it is a flag with none.
      const image = values?.get('image') ?? (flags?.has('image') ? '' : null);
      const platform = (args[0] || '').toLowerCase();
      if (!Object.hasOwn(RUNNER_WORKFLOWS, platform)) {
        return {
          ok: false,
          text: `Usage: /provision <${Object.keys(RUNNER_WORKFLOWS).join('|')}> [minutes] [--image <image>]`,
        };
      }
      const imageProblem = image === '' ? 'Name the image after --image.' : runnerImageProblem(platform, image);
      if (imageProblem) return { ok: false, text: imageProblem };
      const minutes = args[1] === undefined ? DEFAULT_MINUTES : Number(args[1]);
      if (!Number.isFinite(minutes) || minutes < 5 || minutes > MAX_MINUTES) {
        return { ok: false, text: `Minutes must be a number between 5 and ${MAX_MINUTES}.` };
      }

      // THE THREE THINGS THAT DO NOT COME FROM THE COMMAND LINE, and each is
      // refused separately because they send somebody to three different
      // places.
      //
      // The REPOSITORY is the fleet's, delivered on the coordinator's config
      // frame — an operator sets it once and no box is configured.
      if (!ctx.runnerRepo) {
        return {
          ok: false,
          text:
            'This fleet has no runner repository, so there is nowhere to start a machine. An operator sets '
            + 'FLEETWRIGHT_RUNNER_REPO on the coordinator and every host learns it on the next connect.',
        };
      }
      // The TICKET is minted by the coordinator at the moment somebody asks,
      // and is what tells the fleet whose runner this will be. A command typed
      // on this box has none, and that is not a gap to paper over: the whole
      // ownership design is that the fleet knows who asked BEFORE the job
      // exists, and nothing typed here can establish that.
      if (!ctx.ticket) {
        return {
          ok: false,
          text:
            'A runner is attributed to the person who asked for it, and the ticket that does that is minted by '
            + 'the coordinator. Ask through the app or the MCP server (`fleet_provision`) rather than on the box \u2014 '
            + 'or press Run workflow in the runner repository yourself, which uses the runner token instead.',
        };
      }
      // And WHICH FLEET the runner should join, which this box knows about
      // itself and the coordinator is not asked for.
      if (!ctx.coordinator) {
        return { ok: false, text: 'This box does not know its own coordinator URL, so it cannot tell a runner where to join.' };
      }

      // WHOSE GITHUB. `rowForActor` and never a parameter, exactly as
      // `connect me` resolves: the moment a caller can name the row, "start me
      // a runner" becomes "spend somebody else's GitHub connection".
      //
      // The box's own row is refused rather than used as a fallback. A runner
      // belongs to a person, the shared row belongs to the machine, and
      // falling back would attribute a machine to whoever happens to have
      // connected GitHub for the box.
      const row = rowForActor(ctx.actor);
      if (row === null || row === HOST_ROW) {
        return {
          ok: false,
          text: 'Could not tell whose GitHub connection to dispatch with, so nothing was started.',
        };
      }
      // FROM THEIR VAULT, as everything of a fleet person's is (vault-store.js).
      const token = vaultToken(ctx.cfg, row, 'github');
      if (!token) {
        return {
          ok: false,
          text:
            'Your vault gives this box no GitHub sign-in, and a runner is dispatched with your own. '
            + 'Keep GitHub in your vault under You › Credentials, approve this box, and ask again \u2014 nothing needs restarting.',
          // As data, for the same reason as `runnerrepo`'s: nothing was
          // dispatched, so a coordinator may safely ask the next box.
          needsConnection: 'github',
        };
      }

      const r = await dispatchRunner({
        repo: ctx.runnerRepo,
        platform,
        minutes,
        image,
        ticket: ctx.ticket,
        coordinator: ctx.coordinator,
        token,
      });
      if (!r.ok) return { ok: false, text: r.message };
      return {
        ok: true,
        // SAYS WHAT WILL HAPPEN NEXT, because nothing else will. The dispatch
        // returns long before the machine exists — GitHub has to find hardware,
        // boot it, install tmux and the CLI, and only then does the host appear
        // — so a reply that said "started" would be read as "ready" by the
        // agent that asked, which would then look for a host that is still
        // being built.
        text:
          `Asked GitHub to start a ${platform} runner${r.image ? ` on ${r.image}` : ''} from ${ctx.runnerRepo} (${r.workflow} on ${r.ref}) for `
          + `${r.minutes} minutes. It is not here yet: runners take a few minutes to boot, and it will appear in `
          + '`status` as a temporary host owned by you. Anything it runs is lost when it goes, so collect what you '
          + 'need before then.',
      };
    },
  },

  endrunner: {
    usage: '/endrunner <owner/repo> <run> [runner]',
    short: 'End a runner of yours now, by cancelling its Actions run',
    help:
      'Cancels a GitHub Actions run with YOUR GitHub connection on this box, which ends the runner that run is: '
      + 'it leaves the fleet when its job ends, and every session on it goes with it. The coordinator names the run, '
      + 'from the runner\u2019s enrolment, and asks this only for the runner\u2019s owner. See docs/runner-central.md.',
    run: async (ctx, args) => {
      const [repo = '', run = '', runner = ''] = args.map(String);
      // EACH ONE SHAPED HERE as well as by the protocol: two of them go into a
      // URL on GitHub's API, and this registry is reachable from anything on
      // the box that can type a command.
      if (!REPO_RE.test(repo) || !/^\d{1,20}$/.test(run) || (runner && !RUNNER_HOST_RE.test(runner))) {
        return { ok: false, text: 'Usage: /endrunner <owner/repo> <run> [runner]' };
      }
      // WHOSE GITHUB, as `provision` resolves it and for the same reason: the
      // run is cancelled as the person who asked, never as the box's own row,
      // which belongs to whoever connected GitHub for the machine.
      const row = rowForActor(ctx.actor);
      if (row === null || row === HOST_ROW) {
        return { ok: false, text: 'Could not tell whose GitHub connection to cancel the run with, so nothing was asked of GitHub.' };
      }
      // FROM THEIR VAULT, as everything of a fleet person's is (vault-store.js).
      const token = vaultToken(ctx.cfg, row, 'github');
      if (!token) {
        return {
          ok: false,
          text:
            'Your vault gives this box no GitHub sign-in, and a runner is ended with your own. '
            + 'Keep GitHub in your vault under You › Credentials, approve this box, and ask again \u2014 nothing needs restarting.',
          // AS DATA, as `provision`'s is: nothing was asked of GitHub, so a
          // coordinator with several boxes asks the next one.
          needsConnection: 'github',
        };
      }
      const r = await cancelRunner({ repo, run, token, ...(ctx.fetch ? { fetchImpl: ctx.fetch } : {}) });
      if (!r.ok) return { ok: false, text: r.message };
      const which = runner ? `${runner}\u2019s run (${run} in ${repo})` : `run ${run} in ${repo}`;
      return {
        ok: true,
        // WHAT GITHUB SAID AND NOTHING MORE (C-5). Taking the cancel is not
        // the machine being gone, so it is said as asked and taken, with when
        // it goes; a run that was not running was not cancelled by this.
        text: r.state === 'ended'
          ? `${runner ? which : `Run ${run} in ${repo}`} had already ended, so there was nothing to cancel. It leaves the fleet as its job finishes, if it has not already.`
          : `Asked GitHub to cancel ${which} with your GitHub connection, and GitHub took it. It goes within about a minute, and every session on it goes with it.`,
      };
    },
  },

  code: {
    usage: '/code <value>',
    secretWords: true,
    dashWords: true,
    short: 'Send back the login code',
    help: 'Send back the authorization code from the /login page.',
    run: async (ctx, args) => {
      if (!args[0]) return { ok: false, text: 'Paste the code: /code <value>' };
      // WHO is sending it. Only the actor that started the flow may finish it
      // — otherwise a fleet member can complete the admin's box login with
      // their own authorization code, and every session on this machine
      // afterwards runs on an account they control.
      const r = await ctx.login.submitCode(args.join(''), ctx.actor);
      return { ok: r.ok, text: r.message, connections: connectionsPayload(ctx) };
    },
  },

  setuptoken: {
    usage: '/setuptoken [--login] [<code> <reply-key>]',
    secretWords: true,
    dashWords: true,
    short: 'Make a Claude login for somebody\'s vault on this box',
    help:
      'Runs `claude setup-token` here for somebody without a computer to run it on, or with --login the whole '
      + '`claude auth login` sign-in, which Remote Control needs. With no arguments it starts and answers with the '
      + 'sign-in page. With the code that page shows and a P-256 public key, it answers with what it made sealed to '
      + 'that key, so only whoever holds the private half can read it. Nothing is kept here.',
    run: async (ctx, args, flags) => {
      // A WHOLE SIGN-IN for the vault (login.js, startVaultSignIn): sealed the
      // same way, under the same purpose, as `signIn` where a token is `token`.
      if (flags.has('login')) {
        if (!args.length) {
          const r = await ctx.login.startVaultSignIn({ actor: ctx.actor });
          return { ok: r.ok, text: r.message, ...(r.url ? { url: r.url } : {}) };
        }
        const [code, reply] = args;
        if (!code || !SEAL_KEY_RE.test(String(reply || ''))) return { ok: false, text: 'Usage: /setuptoken --login <code> <reply-key>' };
        const r = await ctx.login.finishVaultSignIn(code, ctx.actor);
        if (!r.ok || !r.signIn) return { ok: false, text: r.message };
        const sealed = await seal({ to: reply, aad: SETUP_TOKEN_AAD, payload: { v: 1, signIn: r.signIn } });
        return {
          ok: true,
          text: `Signed in to Claude on ${ctx.cfg.hostname || 'this box'}. It went back sealed to whoever asked, and this box kept no copy.`,
          sealed,
        };
      }
      if (!args.length) {
        const r = await ctx.login.startSetupToken({ actor: ctx.actor });
        return { ok: r.ok, text: r.message, ...(r.url ? { url: r.url } : {}) };
      }
      const [code, reply] = args;
      // A KEY TO SEAL TO, OR NOTHING IS TYPED. The token is a person's whole
      // subscription for a year; a finish with no key would have to answer it
      // in the clear, through every relay between here and the phone.
      if (!code || !SEAL_KEY_RE.test(String(reply || ''))) {
        return { ok: false, text: 'Usage: /setuptoken <code> <reply-key>' };
      }
      const r = await ctx.login.finishSetupToken(code, ctx.actor);
      if (!r.ok || !r.token) return { ok: false, text: r.message };
      const sealed = await seal({ to: reply, aad: SETUP_TOKEN_AAD, payload: { v: 1, token: r.token } });
      return {
        ok: true,
        text: `Made a Claude token on ${ctx.cfg.hostname || 'this box'}. It went back sealed to whoever asked, and this box kept no copy.`,
        sealed,
      };
    },
  },

  logs: {
    aliases: ['log', 'journal'],
    usage: '/logs [hub|coordinator|sidecar|<session>] [lines]',
    // What the sidecar sends a session's name as (see run, below).
    unlisted: ['session'],
    short: 'Recent service or session logs',
    help: 'The last lines of a service log, or of a session — /logs <name> shows what that session printed. '
      + 'Defaults to the session manager, 40 lines.',
    run: (ctx, args, _flags, values) => {
      // Either order, because nobody remembers which comes first.
      const words = args.filter(Boolean);
      const lines = words.map(Number).find((n) => Number.isFinite(n) && n > 0) ?? null;

      // `--session=<name>` IS A SESSION AND NOTHING ELSE. The sidecar sends a
      // fleet `logs <name>` this way, because the coordinator has already
      // checked that the name is the asker's own session, and read as a bare
      // word a session called `hub` or `sidecar` was the service journal:
      // everybody's work on the box, which a member may not read (seventh
      // audit). A name with no such session here is said to be one.
      const named = values?.get('session');
      if (named !== undefined) {
        if (!ctx.sessions.get?.(named)) return { ok: false, text: `There is no session called "${named}" on this machine.` };
        const r = readSessionLogs(ctx.cfg, named, lines ?? 60, ctx.sessions.get?.(named) ?? null);
        return { ok: r.ok, text: r.text };
      }
      const source = words.find((w) => resolveSource(w)) ?? null;

      // A SESSION NAME beats a service name, and is checked against the
      // registry rather than guessed at: anything that names a real session
      // is a session, a service word included.
      const sessionWord = words.find((w) => !Number.isFinite(Number(w)) && ctx.sessions.get?.(w));
      if (sessionWord) {
        const r = readSessionLogs(ctx.cfg, sessionWord, lines ?? 60, ctx.sessions.get?.(sessionWord) ?? null);
        return { ok: r.ok, text: r.text };
      }

      const unknown = words.find((w) => !resolveSource(w) && !Number.isFinite(Number(w)));
      if (unknown) {
        return {
          ok: false,
          text: `"${unknown}" is not a service I can read. Try: ${Object.keys(LOG_SOURCES).join(', ')}.`,
          buttons: logButtons(ctx),
        };
      }

      const r = readLogs(ctx.cfg, { source, lines });
      // The other services are one tap away, since "why did that fail" is
      // rarely answered by exactly one of them.
      return { ok: r.ok, text: r.text, buttons: logButtons(ctx, r.source) };
    },
  },

  update: {
    // NOT 'upgrade': that is a command of its own, further down, and having it
    // as an alias here too means the lookup table is decided by declaration
    // order. It happens to resolve the right way today — `upgrade` is defined
    // after `update`, so it overwrites — and if anybody reordered this object,
    // /upgrade would quietly start restarting the service instead of
    // installing system packages.
    aliases: ['pull'],
    usage: '/update [--check|--restart]',
    // The button's spelling of --restart (migrate.js, and an apt box's).
    unlisted: ['apply'],
    short: 'Pull the latest code',
    help:
      'Pull the latest code onto this box. --check says whether there is any and changes nothing; ' +
      '--restart applies it immediately (sessions are left running).',
    run: async (ctx, _args, flags) => {
      const status = updateStatus(ctx.cfg);

      // A BOX APT OWNS IS UPDATED BY APT. It is packaged like any other, and
      // the difference is who moves `current`: the deb's postinst, run by an
      // apt upgrade. Fetching a manifest here would install a release apt has
      // not been given yet — every stable release reaches apt only once its
      // rollout is complete — and the next apt upgrade would then move the box
      // back. So this reports apt's answer and points at the one door that
      // updates such a box. The image is still refreshed: it is not part of
      // the package, and nothing else on an apt box pulls it.
      if (status.packaged && ctx.cfg.releaseSource === 'apt') {
        // ASK APT AFTER APT HAS FETCHED. The candidate is read from the
        // package lists, and a person typing /update is asking now, not as
        // of this morning. An apply skips it: the version it installs was
        // named by the check that offered the button.
        if (!(flags.has('restart') || flags.has('apply'))) refreshPackageLists(ctx.cfg, { force: true });
        const r = await checkRelease(ctx.cfg);
        const owner = `${status.dir} is installed from apt, so apt is what updates it.`;
        // APPLY MEANS THE PACKAGE, ALONE. This used to hand the person to
        // /upgrade — the system updates — which moved every package waiting to
        // move this one. The package has a unit of its own now; the system
        // unit holds it for its run; the two buttons move disjoint sets.
        if ((flags.has('restart') || flags.has('apply')) && r.available) {
          const p = runPackageUpgrade(ctx.cfg, { actor: ctx.actor, version: r.available });
          return { ok: p.ok, text: `${owner}\n\n${p.text}` };
        }
        const image = flags.has('check') ? null : await refreshSandboxImageStep(ctx.cfg);
        const imageNote = noteImage(ctx.cfg, image);
        return {
          ok: r.ok,
          text: `${owner}\n\n${r.message}${imageNote}`,
          // Only when there is something to install AND this box may install
          // it from here: without the grant the apply can only explain itself.
          buttons: r.available && ctx.cfg.systemUpgrade ? [{ label: `Install ${r.available}`, command: '/update --apply' }] : undefined,
        };
      }

      // A PACKAGED BOX UPDATES BY MANIFEST, not by pull. Branching here rather
      // than inside runUpdate keeps the git path exactly as it was — the
      // fallback docs/packaging.md relies on to move boxes one at a time is
      // only a fallback if it is untouched.
      if (status.packaged) {
        if (!ctx.cfg.releaseManifest) {
          return {
            ok: false,
            text:
              `${status.dir} is a release.\n\n` +
              'Re-run the installer as root with FLEETWRIGHT_RELEASE_MANIFEST=<manifest URL> and /update will fetch from it.\n' +
              'Root moves a box only to an address the installer recorded, never to one in /etc/fleetwright.env.',
          };
        }
        // READ NOW, not at startup: the point of the channel verb is that it
        // changes without restarting the service.
        const channel = readChannel(ctx.cfg);
        // AND THE CHANNEL MOVES THE ADDRESS. The two channels are two URLs —
        // `releases/latest/download` skips prereleases by GitHub's definition —
        // so filtering the manifest without moving the address would leave a
        // box that had switched taking stable builds and reporting otherwise.
        const target = manifestUrlFor(ctx.cfg.releaseManifest, channel);
        // What `current` points at BEFORE the swap — the release a trial would
        // fall back to. Read now, because applyRelease moves the symlink.
        const before = currentVersion(ctx.cfg.installDir);
        const r = await applyRelease({
          installDir: ctx.cfg.installDir,
          manifestUrl: target.url,
          protocol: PROTOCOL_VERSION,
          channel,
          // THE HOSTNAME, because fleetwright does not read the sidecar's env and
          // so does not know FLEETWRIGHT_HOST_ID. It is the same value in the
          // ordinary case — that variable defaults to os.hostname() — and what
          // a rollout needs is only that it is stable per machine.
          hostKey: ctx.cfg.hostname,
          dryRun: flags.has('check'),
          ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
        });
        // AN EXPLICIT RESTART ON A BOX ALREADY CURRENT IS STILL A RESTART, as
        // it is on the git path (runUpdate). It used to answer "already on
        // main-209" and do nothing, which is the one answer that cannot fix
        // the case it is asked in: the release is on disk, and a service that
        // started before it landed (the sidecar, most often) is still running
        // the one before. Seen as a hypervisor setup that handed no token back
        // because the sidecar running it predated the hand-off, on a box that
        // reported itself up to date.
        //
        // AND IT IS THE HEAL, NOT THE BARE RESTART. The marker a restart
        // writes brings the sidecar's process over, but on a packaged Linux
        // box that process does not run this tree: it runs root's copy of a
        // release (install.sh, refresh_sidecar_store), and launch.mjs picks
        // the copy of `current` only when root has made one. Nothing this
        // process can do makes one; the release's installer, run by the
        // helper, is what does. So this answered "the sidecar follows" and the
        // sidecar came back on the copy it had: seen on a box whose root copy
        // was v0.4.16 while `current` was main-1507.
        //
        // EVERY TIME, NOT ONLY WHEN ROOT'S COPY IS BEHIND. The store is
        // world-readable, so this could ask launch.mjs's question itself (is
        // there <store>/releases/<current>/lib/fleetwright-sidecar.mjs?). It
        // does not, because that is a second copy of launch.mjs's choice and
        // of a path that is the installer's to pick (FLEETWRIGHT_SIDECAR_BASE),
        // and either one drifting is a reply that says the sidecar follows
        // when it does not. The heal costs one verified download on a restart
        // somebody asked for, and on a box already on the manifest's release
        // it changes nothing that is right: the helper runs that release's
        // installer with --repair (its HEAL=yes branch), which re-copies the
        // live version into root's store and removes nothing. Drift in the
        // units, hook and sudoers is put back on the way, the same staleness.
        //
        // Without the helper it is still a restart, and the reply is
        // healAfterRelease's: root's copy stays on the release it has.
        if (flags.has('restart') && r.ok && !r.changed && r.reason === 'current') {
          const head = currentVersion(ctx.cfg.installDir);
          const lead = `${r.message}\n\nNothing new to fetch, so this restarts onto the release already here`;
          // Undecided until the heal has run, as on the apply below: /updates
          // must not show the last heal's verdict as this one's.
          recordUpdateOutcome(ctx.cfg.stateDir, { repair: null });
          const heal = healAfterRelease({ logger: log, head, actor: ctx.actor ?? null, stateDir: ctx.cfg.stateDir ?? null });
          if (heal.scheduled) {
            return {
              ok: true,
              text: `${lead}, by way of its installer: where the sidecar runs root’s copy of a release, that is the only thing that brings the copy up to ${head ?? 'this one'}.\n\n${heal.text}`,
            };
          }
          const restarted = restartSelf({ head, actor: ctx.actor ?? null, stateDir: ctx.cfg.stateDir ?? null });
          return { ok: restarted.ok, text: `${lead}.\n\n${heal.text}\n\n${restarted.message}` };
        }
        // The same two-step as the git path: the code lands, then somebody
        // decides when to restart. A release that restarted the box the moment
        // it downloaded would apply itself while sessions were mid-answer.
        //
        // LANDED covers a release an earlier /update put on disk and nothing
        // restarted onto (applyRelease's `on-disk`): the restart that follows
        // is the same apply, trial and heal included, and not the bare
        // restart of a box already current below it.
        const landed = r.ok && (r.changed || r.reason === 'on-disk');
        const applied = landed && (flags.has('restart') || flags.has('apply'));
        if (applied) {
          // PUT IT ON TRIAL before restarting onto it. The box now has this long
          // to reach its coordinator or it puts `before` back on its own — the
          // answer to "updating would disconnect it, and it could not tell you
          // afterwards": it does not need to tell you, it reverts. A no-op when
          // commit-confirm is off or there is nothing to fall back to.
          // For a release already on disk, `current` already names it, so the
          // one to fall back to is the one this process runs.
          const trial = armConfirmation(ctx.cfg, { from: r.reason === 'on-disk' ? (r.was ?? before) : before, to: r.version ?? '' });
          // SAID ONLY WHERE THE WATCHDOG IS. Arming writes a record; what
          // reverts is install/fleetwright-confirm on its clock, and a box
          // without it (a Mac before it had one, an install that could not
          // lay it) was told something would put the release back when
          // nothing would. revertClaim decides; platform.js looks.
          const trialNote = revertClaim(trial, { watchdog: watchdogInstalled() });
          // Root's half of the update — units, hook, sudoers, the helper —
          // rides the release from here: the helper runs the release's own
          // installer with --repair and restarts the services itself. Only
          // when it cannot does this process restart on its own.
          // With what the marker needs: the version that just landed, who
          // asked, and where the siblings look for it.
          // The repair is not known until the heal has run, after this reply
          // has left; marked undecided now so /updates does not report the
          // verdict of the update before this one as this one's.
          recordUpdateOutcome(ctx.cfg.stateDir, { repair: null });
          const heal = healAfterRelease({ logger: log, head: r.version ?? null, actor: ctx.actor ?? null, stateDir: ctx.cfg.stateDir ?? null });
          // A RELEASE ALREADY ON DISK IS SAID TO BE, WITH WHAT HAPPENS TO IT.
          // A box asked `fleetwright update --restart` after an update and
          // answered "Installed main-1517 (was main-1507)" a second time: the
          // hub running was main-1507, from before applyRelease looked at
          // `current`, and it downloaded and installed the same release again.
          // It no longer does, and its sentence (this process still runs the
          // old one) is the one for an update that stops there; this one does
          // not stop there, so it says nothing was fetched and that it restarts
          // onto it — only where something will restart it.
          const lead = (/** @type {boolean} */ restarts) => (r.reason === 'on-disk'
            ? `${r.version} is already on disk, so nothing was downloaded again${restarts ? `; this restarts onto it from ${r.was ?? 'the release this process runs'}` : ''}.`
            : r.message);
          if (heal.scheduled) return { ok: true, text: `${lead(true)}${trialNote}\n\n${heal.text}` };
          const restarted = restartSelf();
          return { ok: restarted.ok, text: `${lead(restarted.restarting)}${trialNote}\n\n${heal.text}\n\n${restarted.message}` };
        }
        // THE IMAGE IS NOT PART OF THE RELEASE, and this path used to act as
        // though it were. The session image is published by its own workflow to
        // a moving tag, so "already on main-137" says nothing about the bytes a
        // session will run — and because `runUpdate` returns at `updateStatus`
        // on a packaged box, the step that pulls it only ever ran on checkouts.
        // Release-installed hosts could therefore never refresh it from here.
        //
        // Not on --check: that answers "is there anything" without changing the
        // box, and a pull is a change.
        const image = flags.has('check') ? null : await refreshSandboxImageStep(ctx.cfg);
        const imageNote = noteImage(ctx.cfg, image);
        // WHAT TO RUN, AND WHAT IT MOVES, said where it is true: the helper
        // that runs the release's installer is what refreshes root's half.
        const pending = landed
          ? `\n\n${notRunningYet({ was: r.was ?? null, refreshesRoot: existsSync(MIGRATE_BIN) })}`
          : '';
        return {
          ok: r.ok,
          text: `${r.message}${pending}${imageNote}`,
          buttons: landed && canSelfRestart() ? [{ label: 'Restart to apply', command: '/update --restart' }] : undefined,
        };
      }

      // A CHECKOUT THAT COULD STOP BEING ONE. Before anything git happens: if
      // this box can be moved onto packaged releases, that IS the update, and
      // pulling would be a step in the direction we are leaving.
      //
      // The decision is migrationReply's, not this file's — it was four returns
      // deep here and unreachable by any test, which the coverage gate said out
      // loud the first run after it landed.
      if (!status.packaged && ctx.cfg.releaseManifest) {
        const reply = migrationReply(ctx.cfg, status, await checkRelease(ctx.cfg), {
          apply: flags.has('restart') || flags.has('apply'),
          check: flags.has('check'),
        });
        if (reply) return reply;
      }

      if (!status.ok) return { ok: false, text: status.message ?? 'Could not read the checkout.' };

      // --check answers "is there anything" without changing the box, which is
      // what a notification wants and what somebody asks before deciding to
      // restart a machine with sessions running on it.
      if (flags.has('check')) {
        const avail = updateAvailable(ctx.cfg, { force: true });
        if (!avail.ok) return { ok: true, text: `${status.dir} (${status.branch})\n\n${avail.message}` };
        return {
          ok: true,
          text:
            `${status.dir} (${status.branch})\n\n` +
            (avail.behind
              ? `${avail.behind} commit${avail.behind === 1 ? '' : 's'} behind ${avail.upstream}. /update to pull.`
              : 'Up to date.'),
          buttons: avail.behind ? [{ label: 'Update now', command: '/update' }] : undefined,
        };
      }

      const restart = flags.has('restart') || flags.has('apply');
      const r = await runUpdate(ctx.cfg, { restart, actor: ctx.actor });

      // Offer the restart as a tap rather than making someone remember a flag.
      // Only when there is something to apply and we can actually do it.
      const buttons =
        r.ok && r.changed && !r.restarting && canSelfRestart()
          ? [{ label: 'Restart to apply', command: '/update --restart' }]
          : undefined;

      // SAID ONCE, WHEN IT MATTERS. On a packaged box an update refreshes what
      // the installer generates; on a checkout it cannot, soundly — root would
      // be running a script the service user can rewrite — so a pull that
      // brought installer changes leaves them for a person with a shell. And
      // the sentence must not then tell that person to do the unsound thing:
      // it printed `sudo <checkout>/install/install.sh --repair`, the very
      // script this comment says root must not run (upgrades.js, repairCommand).
      const checkoutNote =
        r.ok && r.changed
          ? '\n\nThis box is a checkout, so what the installer generates — units, hook, sudoers — is not refreshed by an update. ' +
            `Not from ${status.dir}, whose every file the service user can rewrite: run the installer with --repair from a copy only root can write, ` +
            (ctx.cfg.releaseManifest
              ? 'or move this box onto packaged releases with sudo /usr/local/sbin/fleetwright-migrate, where every update does it from a checked copy.'
              : 'such as a fresh clone of this commit.')
          : '';

      return { ok: r.ok, text: `${status.dir} (${status.branch})\n\n${r.message}${checkoutNote}`, buttons };
    },
  },

  updates: {
    usage: '/updates',
    // The app's Check, which asks apt for fresh lists (sidecar.js).
    unlisted: ['fresh'],
    short: 'What is waiting for this box',
    help:
      'Both kinds at once: this software, and the operating system. They are ' +
      'different questions with different answers, and a screen that shows one ' +
      'of them next to the other without saying which is which contradicts itself.',
    run: async (ctx, _args, flags) => {
      const status = updateStatus(ctx.cfg);

      // THE LISTS FIRST, BEFORE EITHER HALF. On a box apt owns the app half
      // is apt's candidate, which is only as new as the package lists, and
      // this refresh used to run after that question had been answered: a
      // Check on the afternoon 0.4.1 was published said "0.4.0 is the newest
      // in apt, as of the last time this box fetched its package lists" for
      // hours, and the row beside it drew nothing waiting. Rate-limited
      // inside for the sidecar's fifteen-minute poll; `--fresh` is the app's
      // Check, which is somebody asking now and gets apt asked now. A no-op
      // when the box has not been given permission — in which case both
      // halves are measured against whatever the lists last said, and their
      // sentences say so rather than reporting a reassuring zero.
      refreshPackageLists(ctx.cfg, { force: flags.has('fresh') });

      // THE APP HALF, and which question it is depends on how this box was
      // installed. A release compares versions against a manifest; a checkout
      // counts commits. Neither answer is available on the other kind of box,
      // which is why `appBehind` has been null on every packaged host since
      // packaging existed.
      let app;
      if (status.packaged) {
        const r = await checkRelease(ctx.cfg);
        const helper = helperState({ installRoot: ctx.cfg.installDir });
        // WHAT THIS PROCESS RUNS, beside what is on disk. The check above
        // compares the disk with the manifest, and "already on main-209" was
        // all it said on a box running something older (versionDrift).
        const drift = versionDrift(ctx.cfg.installDir);
        app = {
          kind: 'release',
          // The release this hub loaded, when it is not the one on disk.
          ...(drift ? { running: drift.running } : {}),
          // TRI-STATE, AND NULL IS A REAL VALUE. `Boolean(r.available)` reports
          // "cannot tell" as "nothing waiting", which is the reassuring half of
          // an unanswered question — the exact failure the `appPending` field
          // was added to remove, and it would have come back the moment the
          // sidecar started reading its health from this reply instead of
          // computing its own.
          //
          // READ FROM A FIELD, NOT FROM THE WORDING. This asked whether the
          // message matched /could not check/, which is the same mistake as
          // parsing a directory listing out of rendered prose: it made the
          // answer depend on a sentence somebody could reword. It did not
          // match the layout refusal — "…is not a release layout, so there is
          // no symlink to swap" — so a box that CANNOT update reported that
          // nothing was waiting, over the top of the refusal saying why. A
          // beta host on v0.2.3 showed exactly that pair.
          //
          // `configured: false` is a box that does not know where its releases
          // come from; `ok: false` is one that asked and got no usable answer.
          // Neither of those is up to date.
          //
          // A PROTOCOL-HELD RELEASE IS NOT PENDING, and not cannot-tell either.
          // checkRelease answers `ok: false` for it (nothing to install), which
          // would render as null — the reassuring shape of an unanswered
          // question. It is answered: the newest release cannot be taken, so
          // there is nothing newer this host could, and it is up to date to the
          // latest compatible version. That is `false`, said as data so a row
          // does not have to read it out of the prose.
          pending: r.reason === 'protocol' ? false : r.ok !== true ? null : Boolean(r.available),
          available: r.available,
          // Travels for the same reason `configured` does: the health frame's
          // release block is the app's only account of this check, and a block
          // that cannot say whether the check worked cannot be rendered
          // honestly.
          ok: r.ok,
          // CARRIED, BECAUSE `available: null` IS TWO DIFFERENT ANSWERS.
          // checkRelease answers null both for "nothing waiting" and for
          // "could not reach GitHub", and only `configured` and `message`
          // tell them apart. Dropping this here is what let a box that had
          // never successfully checked render as "up to date".
          configured: r.configured,
          // ROOT'S HALF, beside the release check it belongs to. A box whose
          // helper the installer never refreshed takes every update and
          // refreshes nothing root owns, and a Check that said "up to date"
          // over that was the same sentence this verb was rewritten to stop
          // saying. Compared against the tree this hub runs, without root;
          // null is cannot tell and adds nothing to the text.
          helper,
          text: [
            r.message,
            drift ? `This hub is still running ${drift.running}; ${drift.onDisk} is on disk and starts when it restarts (/update --restart).` : '',
            describeHelper(helper, ctx.cfg),
          ].filter(Boolean).join('\n\n'),
        };
      } else if (status.ok && ctx.cfg.releaseManifest && migrationState(ctx.cfg, status, await checkRelease(ctx.cfg)).can) {
        // A CHECKOUT THAT COULD STOP BEING ONE. Counting commits here while
        // /update offers to move the box onto packaged releases would be two
        // answers about the same question disagreeing — which is the exact
        // defect this verb was written to remove, reintroduced one screen over.
        const m = migrationState(ctx.cfg, status, await checkRelease(ctx.cfg));
        app = { kind: 'migratable', pending: true, text: m.message };
      } else if (status.ok) {
        // FORCED. The health frame reports from a cache refreshed every fifteen
        // minutes, which is right for a frame sent every fifteen seconds and
        // wrong for somebody pressing a button labelled Check. They are asking
        // now.
        const avail = updateAvailable(ctx.cfg, { force: true });
        app = {
          kind: 'checkout',
          pending: Boolean(avail.ok && avail.behind),
          behind: avail.ok ? avail.behind : null,
          text: !avail.ok
            ? avail.message
            : avail.behind
              ? `${avail.behind} commit${avail.behind === 1 ? '' : 's'} behind ${avail.upstream}.`
              : 'Fleetwright is up to date.',
        };
      } else {
        app = { kind: 'unknown', pending: false, text: status.message ?? 'Could not read the install.' };
      }

      // THE OS HALF, from the lists refreshed above.
      const s = systemUpdates();
      const summary = describeSystemUpdates(s);
      // THE NAMES, beside the count. "1 package can be upgraded" reached a
      // phone and the person holding it asked, reasonably, which one — and the
      // only answer was a shell. The list is data for a row that wants it and
      // prose for the reply that is read as prose; the row's own sentence
      // stays the count, because forty names in a fleet list is not a fleet
      // list.
      const packages = describePackages(s);
      // WHICH OF THEM APPLY LEAVES. rpi-7550's phone said "1 package can be
      // upgraded" over an Apply system upgrade that could never install it:
      // apt keeps back a package whose new version needs another installed
      // or removed, and the button runs the upgrade that keeps it back. The
      // count stays (the package IS upgradable); beside it, which ones Apply
      // leaves and what upgrading them would take, with the plan's id a phone
      // sends back once the person has seen it. Only asked when something is
      // waiting: nothing listed is nothing held. `held: null` is cannot tell
      // and is never rendered as none.
      const heldNow = !s.supported ? { held: null, plan: null } : s.count ? heldUpdates() : { held: [], plan: null };
      const heldLine = describeHeld(heldNow.held, heldNow.plan, { canApply: Boolean(ctx.cfg.systemUpgrade) });
      const system = {
        supported: s.supported,
        pending: Boolean(summary),
        count: s.count,
        packages: s.packages,
        // CARRIED, because the sidecar's health frame is built from this reply
        // now rather than from its own computation — and this is the one field
        // that was only ever computed there. A box needing a reboot would
        // otherwise stop saying so the moment the two paths became one.
        rebootRequired: s.rebootRequired,
        held: heldNow.held,
        heldPlan: heldNow.plan,
        // The row's sentence, honest too: the sidecar carries this text into
        // the health frame, so a fleet list says which of the count its Apply
        // will not move.
        text: !s.supported
          ? `No package information here (${s.reason ?? 'unsupported'}).`
          : (summary ? `${summary}${heldNow.held?.length ? ` · ${heldNow.held.length} held back` : ''}` : 'No system packages are waiting.'),
      };

      // WHAT THE UPDATE CONTAINS, for the one kind of box that has a version to
      // look up. A phone that says "0.3.1 is waiting" beside an Apply button
      // is asking somebody to take a release on the strength of its number;
      // the notes are the rest of the sentence. Fetched from the tag, cached
      // per version, and a fetch that fails says so rather than showing
      // nothing — "there are no notes" and "the notes could not be reached"
      // are different answers, and only one of them is about the release.
      //
      // `notes` is null for CANNOT TELL and an empty list for asked-and-none,
      // the same tri-state as `pending` above and for the same reason.
      let notesLine = '';
      /** @type {Array<{ version: string, date: string, body: string }> | null | undefined} */
      let notes;
      if (app.kind === 'release' && app.available) {
        const from = currentVersion(ctx.cfg.installDir);
        const r = await fetchNotes(ctx.cfg, { installed: from, available: app.available }, { fetch: ctx.fetch });
        notes = r.ok ? r.notes : null;
        notesLine = r.ok ? describeNotes(r.notes, { repo: changelogRepo(ctx.cfg) }) : r.message ?? '';
      }

      // THE SESSION IMAGE, the third thing that updates and the one that used to
      // say nothing. It is a moving dependency — the entrypoint, the credential
      // seeding and the trust flags all live inside it — and on a `:latest` tag
      // its bytes can change under the same name. It no longer changes on its
      // OWN (the background re-pull is off by default now); it moves when you
      // run an update, the same deliberate moment as the app and the OS. Naming
      // it here is the C-5 rule applied to the updater itself.
      const img = sandboxImageStatus(ctx.cfg);
      const sandbox = {
        image: img.image,
        mutable: img.mutable,
        pinned: img.pinned,
        digest: img.digest,
        text:
          img.image === null
            ? 'Cannot tell which image sessions run here.'
            : img.mutable
              ? `Sessions run ${img.image}${img.digest ? ` (currently ${img.digest})` : ''} — a moving tag, so an ` +
                'update can change its bytes under the same name. Pin it to a digest to freeze that too.'
              : `Sessions run ${img.image}${img.digest ? ` (${img.digest})` : ''}, pinned — it changes only when you do.`,
      };

      // WHAT THE LAST UPDATE LEFT UNDONE, from the record it wrote
      // (update-outcome.js): a session image that was not refreshed, a root
      // repair sudo refused. Each of those used to be a sentence in a reply
      // that had already scrolled away, under a flag that said ok; this is
      // the line that keeps saying it until an update finishes the step, and
      // it goes first because "up to date" below it is only true of the code.
      const incomplete = describeUnfinished(readUpdateOutcome(ctx.cfg.stateDir));

      return {
        ok: true,
        // EACH LINE NAMES ITS SUBJECT. The bug this verb exists for was two
        // true sentences with no subjects, rendered next to each other.
        //
        // THE DETAILS COME AFTER THE THREE LINES, not inside them: the summary
        // is read top to bottom in three glances, and a package list or a
        // changelog in the middle of it would put the session image below
        // forty lines of something else.
        text:
          (incomplete ? `${incomplete}\n\n` : '') +
          `Fleetwright: ${app.text}\nOperating system: ${system.text}\nSession image: ${sandbox.text}` +
          (packages ? `\n\nWaiting for the operating system: ${packages}` : '') +
          (heldLine ? `\n\n${heldLine}` : '') +
          (notesLine ? `\n\n${notesLine}` : ''),
        // And as DATA, so a row can render a state rather than parse a
        // sentence — the same rule as `profiles`, `entries` and `channel`.
        // `notes` joins the app half only when there was a release to ask
        // about: absent is "not that kind of box", null is "asked and could
        // not tell", a list is the answer.
        // WHAT THIS BOX ALLOWS FROM CHAT, beside what is waiting: the apps
        // draw Apply update, Apply system upgrade and Reboot, and a button for
        // an action the box refuses is the fault C-2 names. The sidecar
        // carries this into the health frame.
        // `incomplete` is the sentence above as data — null when the last
        // update finished what it recorded, or there is no record — so the
        // sidecar's frame can carry it and a machine's row can stop saying
        // "up to date" over a step that did not happen.
        waiting: { app: notes === undefined ? app : { ...app, notes }, system, sandbox, grants: grantsOf(ctx.cfg), incomplete },
      };
    },
  },

  upgrade: {
    aliases: ['sysupdate'],
    usage: '/upgrade [--apply|--held <plan id>]',
    unlisted: ['yes'],
    short: 'System packages on this box',
    help:
      'What the operating system has waiting, and — if it has been turned on — ' +
      'apply it. Separate from /update, which is this app rather than the box. ' +
      '--held <plan id> upgrades the packages --apply leaves, by the plan /updates showed, and only while it is still that plan.',
    run: (ctx, _args, flags, values) => {
      // THE PACKAGES APPLY LEAVES, by the plan a person was shown. Typed as
      // `--held <id>` (what the sidecar builds) or `--held=<id>`.
      const heldId = values?.get('held');
      if (flags.has('held') || values?.has('held')) {
        // ONE REQUEST IS ONE PLAN SOMEBODY AGREED TO. With --apply as well it
        // would be two upgrades, one of which nobody was shown.
        if (flags.has('apply') || flags.has('yes')) {
          return { ok: false, text: '--apply and --held are two different upgrades. Send one: --apply for everything waiting, --held <plan id> for the held-back packages.' };
        }
        if (!heldId || !HELD_PLAN_RE.test(heldId)) {
          return { ok: false, text: '--held needs the plan id /updates showed: sixteen hex digits.' };
        }
        const r = runHeldUpgrade(ctx.cfg, heldId, { actor: ctx.actor });
        return { ok: r.ok, text: r.text, ...(r.heldPlan !== undefined ? { heldPlan: r.heldPlan } : {}) };
      }
      if (flags.has('apply') || flags.has('yes')) {
        const r = runUpgrade(ctx.cfg, { actor: ctx.actor });
        return { ok: r.ok, text: r.text };
      }
      // Somebody is waiting for this answer, so refresh before giving it —
      // rate-limited inside, and a no-op when it is not permitted.
      refreshPackageLists(ctx.cfg);
      const s = systemUpdates();
      if (!s.supported) return { ok: true, text: `No package information here (${s.reason ?? 'unsupported'}).` };
      const summary = describeSystemUpdates(s);
      // NAMES ITS SUBJECT. This said "The box is up to date." — a sentence
      // about apt, with no subject, rendered by the app directly above a line
      // reading "1 commit behind". Both were true and the screen contradicted
      // itself, which is worse than either being wrong: whichever one somebody
      // believes, the other taught them not to trust the screen.
      //
      // /upgrade is the operating system. /update is this software. The reply
      // has to say which one it just looked at.
      if (!summary) return { ok: true, text: 'No system packages are waiting. (This is the OS, not Fleetwright — /update checks that.)' };

      return {
        ok: true,
        text: `${summary}\n\n${describePackages(s)}\n\n/upgrade --apply to install them.`,
        buttons: ctx.cfg.systemUpgrade ? [{ label: 'Install updates', command: '/upgrade --apply' }] : undefined,
      };
    },
  },

  reboot: {
    usage: '/reboot [pin] [hostname]',
    short: 'Reboot this box',
    help:
      'Reboot the machine. Three confirmations, each asking for something ' +
      'different: the command, a one-time PIN, and the hostname typed out. ' +
      'Every running session dies — a reboot takes the tmux server with it.',
    run: async (ctx, args) => {
      const running = (await ctx.sessions.list()).filter((s) => s.status === 'running').map((s) => s.name);
      // THE NAME THE APPS SHOW, so the confirmation they send is accepted;
      // reboot.js says why the name matters. The sidecar says it with the
      // reboot (http.js, `fleetName`), because the name the coordinator
      // assigned is kept in the sidecar's state directory, which is 0700 and
      // the sidecar's own: read from here it was not there, the lookup fell
      // back to the kernel hostname, and a box called RPI-7550-ARM refused
      // every reboot its phone confirmed as rpi-7550. Read from the sidecar's
      // config only when no sidecar said it (a command typed on this box). A
      // box that knows neither keeps the kernel hostname alone.
      let fleetName = typeof ctx.fleetName === 'string' && ctx.fleetName ? ctx.fleetName : null;
      if (!fleetName) {
        try { fleetName = sidecarConfig().hostId ?? null; } catch { /* a checkout with no sidecar config: hostname alone */ }
      }
      const r = reboot(ctx.cfg, args, { actor: ctx.actor, sessions: running, fleetName });
      // THE COUNTS AS DATA, so a screen can size its own ceremony rather than
      // reading a number out of the sentence. An empty host asks for a
      // fingerprint; a host with work on it asks for the pin the box issued.
      return { ok: r.ok, text: r.text, ...(r.reboot ? { reboot: r.reboot } : {}) };
    },
  },

  enroll: {
    aliases: ['enrol', 'join'],
    usage: '/enroll <pin>',
    short: 'Join this box to a fleet',
    help:
      'Join this box to its coordinator with a six-digit pin. Mint the pin in ' +
      'the app; it is good for ten minutes and works once. The pin buys one ' +
      'exchange — this box generates its own key and never sends the private half.',
    run: async (ctx, args) => {
      const r = await fleetEnrol(args[0] || '', { actor: ctx.actor });
      return { ok: r.ok, text: r.text };
    },
  },

  identity: {
    aliases: ['fleet'],
    usage: '/identity',
    short: "Show this box's fleet identity",
    help:
      "Show this box's host id, its key fingerprint, and whether the " +
      'coordinator currently accepts it. The fingerprint is what you compare ' +
      'against the one the app shows for this host.',
    run: async () => {
      const r = await fleetIdentity();
      return { ok: r.ok, text: r.text };
    },
  },

  whoami: {
    usage: '/whoami',
    short: 'Show the id the hub sees you as',
    help:
      'Show the id this hub sees you as — the actor it records on sessions you start: ' +
      '`web` from the console or `fleetwright` on the box, `fleet:<email>` through the fleet.',
    run: (ctx) => ({ ok: true, text: `You are: ${ctx.actor}` }),
  },
};

/**
 * One button per service this box actually has, minus the one being shown.
 * Offering a unit that is not installed is offering a button that answers
 * "no log entries" — which looks like a broken service rather than an absent
 * one.
 * @param {Ctx} ctx
 * @param {string} [current]
 * @returns {Button[]}
 */
function logButtons(ctx, current) {
  return Object.entries(LOG_SOURCES)
    .filter(([key, { unit }]) => key !== current && unitInstalled(ctx.cfg, unit))
    .map(([key, { what }]) => ({ label: `Logs: ${what}`, command: `/logs ${key}` }));
}

/** name or alias → canonical command name */
const LOOKUP = (() => {
  /** @type {Record<string, string>} */
  const m = {};
  for (const [name, def] of Object.entries(COMMANDS)) {
    m[name] = name;
    for (const a of def.aliases || []) m[a] = name;
  }
  return m;
})();

/** @param {Ctx} ctx */
export function helpText(ctx) {
  const lines = [`fleetwright on ${ctx.cfg.hostname}`, ''];
  for (const [name, def] of Object.entries(COMMANDS)) {
    if (name === 'help') continue;
    if (!ctx.cfg.loginEnabled && (name === 'login' || name === 'code')) continue;
    lines.push(`${def.usage}\n   ${def.help}`);
  }
  return lines.join('\n');
}

/**
 * The canonical name a typed command word resolves to, or null. What dispatch
 * uses, exported so the HTTP gate on the sidecar's token judges the same word
 * dispatch will run — an alias the gate did not know would otherwise be a way
 * round it.
 * @param {string} name  as parse() returns it: no slash, lower-cased
 * @returns {string|null}
 */
export function canonicalCommand(name) {
  return LOOKUP[name] ?? null;
}

/**
 * What `--box-secrets=yes|no` says, which the fleet adds to `/new` and
 * `/resume` (protocol v14's `boxSecrets`): whether this box's own named
 * secrets may answer the session, decided by the coordinator from who
 * administers the box. Null when it is not there, which sessions.js reads as
 * no for somebody the fleet started and leaves alone for somebody on the box;
 * undefined for any other word, which is refused rather than guessed at.
 *
 * @param {Map<string, string>|undefined} values
 * @returns {boolean|null|undefined}
 */
function boxSecretsFlag(values) {
  const said = values?.get('box-secrets');
  if (said === undefined) return null;
  return said === 'yes' ? true : said === 'no' ? false : undefined;
}

const BOX_SECRETS_WORDS = '--box-secrets is yes or no.';

/**
 * The flags a command takes: every one its usage names, and its unlisted ones.
 * @param {{ usage: string, unlisted?: string[] }} def
 */
function flagsOf(def) {
  return new Set([...[...def.usage.matchAll(/--([a-z][\w-]*)/g)].map((m) => m[1]), ...(def.unlisted ?? [])]);
}

/**
 * The flags a command's usage writes with a word after them (`--image
 * <image>`, `--held <plan id>`), which parse() reads as taking that word.
 * @param {{ usage: string }} def
 */
function wordFlagsOf(def) {
  return new Set([...def.usage.matchAll(/--([a-z][\w-]*)\s+<[^>]*>/g)].map((m) => m[1]));
}

/**
 * How many words a line may carry for this command: any number when its usage
 * names a word, and otherwise none. A flag's own word is not one of them:
 * parse() has already made it the flag's value.
 *
 * @param {{ usage: string }} def
 */
function wordsAllowed(def) {
  const rest = def.usage
    .replace(/^\/\S+/, '')
    .replace(/--[a-z][\w-]*(?:=\S*|\s+<[^>]*>)?/g, '')
    .replace(/[[\]|\s]/g, '');
  return rest ? Infinity : 0;
}

/**
 * HELP, OR A LINE THE COMMAND DOES NOT UNDERSTAND, AND NOTHING RUNS.
 *
 * Every command used to ignore what it did not read, so `fleetwright update
 * --help` and `fleetwright update ?` were `fleetwright update`: on a real box,
 * root asking what the command does downloaded and installed a release. A
 * flag nobody reads, or a word a command that takes none, is a person asking
 * for something else, and doing the one thing they did not ask for is the
 * worst answer to it. So `--help`, `-h` or `?` anywhere answers with the usage
 * and the help, and anything else the usage does not name is refused with
 * them. Both before the command runs, here, for every command and every
 * surface: the CLI asks this too before a line leaves it (bin/fleetwright),
 * so a newer command line never hands an older hub a line it would act on.
 *
 * @param {string} typed  the command word as typed, which the refusal names
 * @param {{ usage: string, help: string, unlisted?: string[], secretWords?: boolean }} def
 * @param {{ args: string[], flags: Set<string>, values: Map<string, string> }} line
 * @returns {Reply|null}  null when the line may run
 */
export function refusal(typed, def, { args, flags, values }) {
  const usage = `Usage: ${def.usage}\n${def.help}`;
  if (flags.has('help') || flags.has('h') || values.has('help') || args.includes('?')) return { ok: true, text: usage };
  const takes = flagsOf(def);
  // `--engines=` is a flag with an empty value, which parse() leaves among
  // the words because a value is one character or more (boxengines reads it
  // there): a flag all the same, held to the same list.
  const empty = args.flatMap((w) => /^--([a-z][\w-]*)=$/.exec(w)?.[1] ?? []);
  const words = args.filter((w) => !/^--[a-z][\w-]*=$/.test(w));
  const unknown = [...new Set([...flags, ...values.keys(), ...empty])].filter((f) => !takes.has(f)).map((f) => `--${f}`);
  const extra = words.slice(wordsAllowed(def)).map((w) => `\u201c${w}\u201d`);
  const not = [...unknown, ...extra];
  if (!not.length) return null;
  const list = def.secretWords ? 'one of the words it was given' : not.length === 1 ? not[0] : `${not.slice(0, -1).join(', ')} or ${not.at(-1)}`;
  return { ok: false, text: `${typed} does not take ${list}, so nothing was done.\n\n${usage}` };
}

/**
 * The line parse() makes for this command, and its refusal if it has one.
 * The command line's way into the same question as dispatch, without a hub.
 *
 * @param {string} line
 * @returns {{ canonical: string|null, refused: Reply|null, parsed: ReturnType<typeof parse> }}
 */
export function checkLine(line) {
  const first = parse(line);
  const canonical = LOOKUP[first.name] ?? null;
  if (!canonical) return { canonical, refused: null, parsed: first };
  const def = COMMANDS[canonical];
  const parsed = parse(line, { dashWords: def.dashWords === true, wordFlags: wordFlagsOf(def) });
  return { canonical, refused: refusal(first.name, def, parsed), parsed };
}

/**
 * Run one command line.
 * @param {Ctx} ctx
 * @param {string} line
 * @returns {Promise<Reply>}
 */
export async function dispatch(ctx, line) {
  const { canonical, refused, parsed } = checkLine(line);
  const { name, args, flags, values } = parsed;
  if (!name) return { ok: false, text: helpText(ctx) };

  if (!canonical) {
    const hidden = egg(name, args);
    if (hidden) return { ok: true, text: hidden };
    return { ok: false, text: `Unknown command "${name}". Try /help.` };
  }
  if (!ctx.cfg.loginEnabled && (canonical === 'login' || canonical === 'code')) {
    return { ok: false, text: 'Login from fleetwright is disabled (FLEETWRIGHT_LOGIN=0).' };
  }
  if (refused) return refused;

  try {
    return await COMMANDS[canonical].run(ctx, args, flags, values);
  } catch (e) {
    const err = /** @type {Error} */ (e);
    return { ok: false, text: `${canonical} failed: ${err.message}` };
  }
}

/**
 * The session-image step's note for a packaged or apt box's /update reply,
 * recorded the way runUpdate records it on a checkout: a pull that did not
 * happen is written down (update-outcome.js) so /updates keeps saying so, and
 * is said FIRST in the reply, ahead of a release message that reads as done.
 *
 * @param {import('../config.js').Config} cfg
 * @param {import('../core/update.js').StepResult|null} image
 */
function noteImage(cfg, image) {
  if (!image) return '';
  if (image.incomplete) {
    recordUpdateOutcome(cfg.stateDir, { image: { ok: false, text: image.incomplete.text } }, { fresh: true });
    return `\n\nNot everything finished: ${image.text}`;
  }
  recordUpdateOutcome(cfg.stateDir, { image: { ok: true, text: 'finished' } }, { fresh: true });
  return image.text ? `\n\n${image.text}` : '';
}

/**
 * "n of what": running plus what the box would still admit, measured
 * (core/capacity.js).
 * @param {any} ctx @param {number} running
 */
function sessionLimit(ctx, running) {
  return roomOf(ctx.sessions, ctx.cfg, running).limit;
}
