// Everything fleetwright knows about driving the `claude` CLI unattended.
//
// Three hard-won behaviours live here. Each cost a real outage on the fleet
// this tool was extracted from; none of them are obvious from the CLI's help
// text.

import { capturePane, hasSession, sendKeys } from './tmux.js';
import { dewrapPane, RC_URL_RE } from './pane.js';
import { log } from '../log.js';
import { sessionImage } from './sandbox-variant.js';
import { usernsArgs } from './sandbox-userns.js';
import { CONTAINER_SOCKET_DIR, CONTAINER_SOCKET_PATH, LEGACY_CONTAINER_SOCKET_PATH, SOCKET_FILE } from './hook-socket.js';
import { sessionReachArgs } from './egress.js';
import { engineHomeArgs } from './engine-home.js';
import { ownerTag } from './accounts.js';
import { resource } from './resources.js';

/**
 * The tool a session that may start sessions asks the fleet with
 * (docs/session-trees.md): a standalone MCP server that talks to the
 * session's own hook socket, shipped with the host (sandbox/, which the
 * host release carries whole) and mounted read-only into that session's
 * container alone. Not in the image: an image layer for one script would
 * tie the feature to an image release, and a box's own copy is the one that
 * matches the hub answering it.
 */
export const SESSION_FLEET_TOOL = resource('sandbox', 'session-fleet-mcp.mjs');
/** Where it is inside the container. */
export const CONTAINER_FLEET_TOOL = '/run/fleetwright/session-fleet-mcp.mjs';
/**
 * And the MCP protocol's plumbing it imports, mounted beside it the same way
 * (sandbox/mcp-wire.mjs, docs/mcp.md "Two eras"): the one file the fleet's
 * three MCP servers share. A second read-only mount rather than a bundle,
 * so the sandbox keeps no build step.
 */
export const SESSION_FLEET_WIRE = resource('sandbox', 'mcp-wire.mjs');
export const CONTAINER_FLEET_WIRE = '/run/fleetwright/mcp-wire.mjs';
/**
 * How Claude Code is told to run it, as one argument. `=` AND NOT A SPACE,
 * because `--mcp-config` takes several values: written as two arguments it
 * would take the session's first message, the last positional, as a second
 * config, and the session would start with no task.
 */
export const FLEET_MCP_CONFIG = `--mcp-config=${JSON.stringify({ mcpServers: { fleet: { type: 'stdio', command: 'node', args: [CONTAINER_FLEET_TOOL] } } })}`;

/** @typedef {import('./runner-login.js').RunnerAuth} RunnerAuth */

/** @param {number} ms */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Build the command that runs inside the tmux pane.
 *
 * IS_SANDBOX=1 because root refuses --dangerously-skip-permissions otherwise.
 * `exec` so the pane's process IS claude — when claude exits the session ends,
 * rather than dropping to a bash prompt that looks alive but does nothing.
 *
 * skipPermissions and remoteControl accept null to mean "use the global
 * setting". A session that was started with an explicit override keeps it on
 * every later resume — silently promoting a session someone deliberately
 * started in safe mode would be the worst kind of surprise.
 *
 * hookSocket accepts null the same way. The launcher overrides it to false when
 * the socket file is not actually there, because podman would otherwise create
 * a DIRECTORY at that path and the session would come up unable to report its
 * conversation uuid — unresumable, silently.
 *
 * prompt is the CLI's own initial-prompt argument — the session comes up with
 * that as its first message instead of at an idle REPL. It is the LAST
 * positional and nothing follows it, which is what stops a profile whose text
 * happens to begin with a dash from being read as a flag.
 *
 * IT IS NEVER TYPED INTO A PANE. `sendKeys` into a live session would race the
 * TUI's startup and would put the text through tmux's key parsing; passing it
 * on the command line hands it to claude as one argv entry, before anything is
 * running to race with. The content comes from a file on this host — see
 * src/core/profiles.js for why it can never come from the wire.
 *
 * runnerAuth is how a direct session on a RUNNER authenticates when nobody
 * linked an account (./runner-login.js). A deposited Claude login is read
 * from its file at exec time, so the token is in the CLI's environment and
 * never in this string, tmux's arguments or `ps`; and ANTHROPIC_API_KEY is
 * unset for that session, because the CLI ranks an API key above
 * CLAUDE_CODE_OAUTH_TOKEN and would otherwise bill the repository anyway.
 * The same unset, and nothing else, for a person who LINKED an account on a
 * runner (`linked`): their login is the staged credential file, which the key
 * would outrank in the same way. An API key needs nothing here: the session
 * inherits it.
 *
 * egress is the route ensureEgress returned for this session's owner: which
 * internal network it joins and where its proxy is on it. Required when the
 * box is on an allowlist, ignored when egress is open (./egress.js).
 *
 * engine is the member's engine this pane runs (docs/engines.md), when the
 * session names one. Claude Code is launched as it always was, with the
 * member's model when it names one. Any other engine is launched as
 * `fleetwright-engine`, the runner the session image carries
 * (sandbox/engine.mjs), in the same container on the same socket: no Remote
 * Control and no resume, which are Claude Code's own, and the prompt after
 * `--` so it stays one argument whatever it begins with.
 *
 * tree is the tree the session is in, when its person let it start sessions
 * (docs/session-trees.md). A Claude Code pane in a container, with its hook
 * socket, is then given the tool it asks the fleet with: the script mounted
 * read-only and named in `--mcp-config`. Nowhere else: without the socket
 * the tool has nothing to ask, and Codex and OpenCode get none this round.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ name: string, resumeUuid?: string|null, skipPermissions?: boolean|null, remoteControl?: boolean|null, hookSocket?: boolean|null, prompt?: string|null, configDir?: string|null, runnerAuth?: RunnerAuth|null, owner?: string|null, egress?: import('./egress.js').EgressRoute|null, engine?: { engine: string, model?: string }|null, ownEngines?: boolean, tree?: string|null }} opts
 *   `owner` is whose session this is (an actor or an email), for the download cache it shares
 *   `ownEngines` is a session that runs as nobody's member, whose engine home is its owner's own (engine-home.js, ownEngineHomeVolume)
 */
export function buildCommand(cfg, { name, resumeUuid = null, skipPermissions = null, remoteControl = null, hookSocket = null, prompt = null, configDir = null, runnerAuth = null, owner = null, egress = null, engine = null, ownEngines = false, tree = null }) {
  const rc = remoteControl === null ? cfg.remoteControl : remoteControl;
  const skip = skipPermissions === null ? cfg.skipPermissions : skipPermissions;
  const runner = Boolean(engine && engine.engine !== 'claude-code');
  const socket = hookSocket === null ? cfg.sandboxHookSocket : hookSocket;
  const fleetTool = Boolean(cfg.sandbox && socket && !runner && typeof tree === 'string' && tree);

  const argv = cfg.sandbox ? sandboxArgv(cfg, name, socket, owner, egress, runner, ownEngines, fleetTool) : [cfg.claudeBin];
  if (runner && engine) {
    argv.push('fleetwright-engine', '--engine', engine.engine);
    if (engine.model) argv.push('--model', engine.model);
    argv.push('--mode', skip ? 'dangerous' : 'safe');
    if (typeof prompt === 'string' && prompt.trim()) argv.push('--', prompt);
  } else {
    if (cfg.sandbox) argv.push('claude');
    if (engine?.model) argv.push('--model', engine.model);
    if (fleetTool) argv.push(FLEET_MCP_CONFIG);
    if (rc) argv.push('--remote-control', name);
    if (skip) argv.push('--dangerously-skip-permissions');
    if (resumeUuid) argv.push('--resume', resumeUuid);
    // LAST, and after every flag. A profile is prose: it can start with "-",
    // contain newlines, and contain quotes. As the final positional it is one
    // argv entry that nothing after it can reinterpret.
    if (typeof prompt === 'string' && prompt.trim()) argv.push(prompt);
  }
  // Single-quote each argument: cfg.claudeBin can be an absolute path with
  // spaces, and resumeUuid/name are already charset-validated upstream. The
  // prompt is the one argument here that is NOT charset-validated — it is
  // deliberately arbitrary text — which is why the quoting is a real escape and
  // not a formality.
  const quoted = argv.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
  // A direct session's own Claude config — its credential, identity, trust and
  // hook — rather than the box's ~/.claude (see direct-config.js). Only ever
  // for a direct session: a sandboxed one has its volume, and the variable
  // would only reach the podman process, not the CLI inside.
  const dir = !cfg.sandbox && typeof configDir === 'string' && configDir
    ? `CLAUDE_CONFIG_DIR='${configDir.replace(/'/g, `'\\''`)}' `
    : '';
  const login = cfg.sandbox || !runnerAuth
    ? ''
    : runnerAuth.kind === 'token'
      ? `unset ANTHROPIC_API_KEY; CLAUDE_CODE_OAUTH_TOKEN="$(cat '${runnerAuth.file.replace(/'/g, `'\\''`)}')" `
      : runnerAuth.kind === 'linked'
        ? 'unset ANTHROPIC_API_KEY; '
        : '';
  return `${login}${dir}IS_SANDBOX=1 exec ${quoted}`;
}

/**
 * The `podman run` prefix for a sandboxed session (design.md §2).
 *
 * The shape matters more than the flags. `exec` plus pane-process-is-podman
 * means a dead container ENDS THE TMUX SESSION, which reconcile already
 * handles as "ended → resumeOnBoot": there is still exactly one tmux session
 * per agent, and capture-pane still reads the TUI that podman is drawing.
 *
 * NOT `--rm`, which it was. A container removed the moment it exits takes
 * what it printed with it, and a session that died at startup could only be
 * reported as "exited during startup": cc-trusty-egret on vnic-runner-oci was
 * resumed a dozen times with no reason given. The pane still closes when the
 * container exits (tried on podman: `--rm` never decided that); the container
 * waits until reconcile keeps its output and removes it
 * (podman.js, retireSandboxContainer), and a stop removes it at once.
 *
 * `-it` is what makes that true — the container needs the pane's TTY, or
 * claude renders nothing and the resume dialog can never be detected. Confirmed
 * on hardware (design.md §10: TTY=/dev/pts/0 inside a tmux pane).
 *
 * IS_SANDBOX=1 is set on the outer command as before. The sentence that used
 * to sit here — "container-root maps through a user namespace to an
 * unprivileged host user" — was true only in the sense that the service user
 * is not uid 0: with no `--userns`, rootless podman's default is `host`, and
 * container root WAS the service user, the account that owns the credential.
 * `--userns=nomap` is what makes it true; see sandbox-userns.js for why that
 * and not `auto`, and why every helper container carries the same flag.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * @param {boolean} hookSocket
 * @param {string|null} [owner]  whose session this is, for the download cache
 * @param {import('./egress.js').EgressRoute|null} [egress]  the owner's route out, under an allowlist
 * @param {boolean} [runner]  whether the pane is an engine behind the runner, which reads its sign-in from its owner's engine home
 * @param {boolean} [ownEngines]  whether that home is the owner's own, for a session as nobody's member
 * @param {boolean} [fleetTool]  whether to mount the tool a session in a tree asks the fleet with
 */
function sandboxArgv(cfg, name, hookSocket, owner = null, egress = null, runner = false, ownEngines = false, fleetTool = false) {
  const argv = [
    cfg.podmanBin, 'run', '-it',
    '--name', `agent-${name}`,
    ...usernsArgs(cfg),
    // Inside the container, not merely on the podman process. Claude refuses
    // --dangerously-skip-permissions when running as root unless it is told it
    // is in a sandbox, and the container IS root — so without this the session
    // dies the instant it starts, with "cannot be used with root/sudo
    // privileges". The outer `IS_SANDBOX=1 exec` sets it for podman, which the
    // container never sees. Found by running it, not by reading it.
    '-e', 'IS_SANDBOX=1',
    // Conversation and workspace outlive the container; everything the session
    // does to the system does not.
    '-v', `claude-${name}:/root/.claude`,
    '-v', `work-${name}:/work`,
    '-w', '/work',
  ];

  // A DOWNLOAD CACHE PER PERSON, shared by their sessions on this box. Asked
  // for from a session that kept reinstalling the same tooling: everything
  // outside the two volumes is gone on every stop, so each resume and each new
  // session downloaded every package again. The image points npm, pip, uv, go
  // and pnpm at /root/.cache (sandbox/Containerfile), and this keeps it.
  //
  // ONE PERSON'S, NEVER SHARED BETWEEN PEOPLE. A cache is something a session
  // can write and the next one trusts, so a shared one would let any member
  // plant a package in everybody's next install. Within one person's sessions
  // that is no more than their own /work already allows.
  const cache = cfg.sandboxCache === true ? cacheVolumeFor(owner) : null;
  if (cache) argv.push('-v', `${cache}:/root/.cache`);

  // THE MEMBER'S ENGINE HOME, for a pane that is Codex or OpenCode
  // (docs/engines.md, "Credentials"): where an engine signed in on this
  // machine keeps its sign-in and renews it, shared by that member's sessions
  // here and by nobody else's. The runner is told where it is and starts the
  // engine reading it; nothing else in the session is pointed there.
  //
  // NOT FOR A PANE THAT IS CLAUDE CODE. Its sign-in is its own volume's, and
  // a session with no use for the member's other sign-ins is not handed
  // them. A session that moves to another engine is launched again, and gets
  // the mount then.
  //
  // A SESSION AS NOBODY'S MEMBER mounts its owner's OWN home (protocol 25),
  // never the home of a member filed under the same address: that one is
  // open to whoever may start a session as the member.
  if (runner) argv.push(...engineHomeArgs(owner, { own: ownEngines }));

  // The per-session hook socket, bind-mounted into this container and no other,
  // so the session can report its conversation uuid without being able to name
  // any session but its own. See src/core/hook-socket.js.
  //
  // ITS DIRECTORY, so a hub that restarts can listen in it again and the
  // running session reaches the new socket. The environment says where the
  // socket is, and every client in the image reads that first. The socket file
  // is mounted at its old path as well, for one reader only: an image from
  // before the directory, whose entrypoint registers the hooks if it finds a
  // socket there when it starts.
  if (hookSocket) {
    const own = `${cfg.sandboxHookSocketDir}/${name}`;
    argv.push(
      '-v', `${own}:${CONTAINER_SOCKET_DIR}`,
      '-v', `${own}/${SOCKET_FILE}:${LEGACY_CONTAINER_SOCKET_PATH}`,
      '-e', `AGENT_SESSION_HOOK_SOCKET=${CONTAINER_SOCKET_PATH}`,
    );
  }
  // THE TOOL A SESSION IN A TREE ASKS THE FLEET WITH, read-only: the session
  // runs it and cannot change what this box hands the next one.
  if (fleetTool) argv.push('-v', `${SESSION_FLEET_TOOL}:${CONTAINER_FLEET_TOOL}:ro`, '-v', `${SESSION_FLEET_WIRE}:${CONTAINER_FLEET_WIRE}:ro`);

  // One mechanism for resource limits instead of a separate cgroup layer.
  if (cfg.sandboxMemory) argv.push(`--memory=${cfg.sandboxMemory}`);
  if (cfg.sandboxCpus) argv.push(`--cpus=${cfg.sandboxCpus}`);
  if (cfg.sandboxPidsLimit) argv.push(`--pids-limit=${cfg.sandboxPidsLimit}`);

  // Where it may reach: nothing, when the box is on an allowlist, except the
  // proxy on its owner's internal network — which is told to it here, because
  // a session finds its only way out by being handed the address. Empty when
  // egress is open, which is the line every session ran before. Then the
  // box's own FLEETWRIGHT_SANDBOX_ARGS, last, as they always were. Both from
  // the one list the egress probe runs its containers with
  // (egress.js sessionReachArgs), so the probe measures this line.
  argv.push(...sessionReachArgs(cfg, egress));

  argv.push(sessionImage(cfg));
  return argv;
}

/**
 * The podman volume holding one person's download cache: `cache-` and their
 * ownerTag, the same key their egress network is named by. Sessions with no
 * person behind them (the box's own surfaces) share `cache-box`, which is the
 * operator's.
 *
 * @param {string|null} owner  an actor (`fleet:<email>`) or an email
 * @returns {string}
 */
export function cacheVolumeFor(owner) {
  return `cache-${ownerTag(owner)}`;
}

// --- 1. Remote Control can silently fail to attach --------------------------
// A bare "does the tmux session exist?" check passes even when Remote Control
// never came up: the pane is alive but shows a plain local prompt with no RC
// status line, so whoever asked for the session can never reach it. The fix
// that works by hand is to re-issue `/remote-control <name>` in the session,
// so that is what we do automatically before giving up.

// Markers Claude Code prints once RC is online, across its interactive and
// server modes: the status line, the shareable URL, and the connected banner.
const RC_ONLINE_RE =
  /remote-control is active|claude\.ai\/code|Continue (?:here, on your phone|coding in the Claude mobile app)|·\s*Connected/i;

// The Remote Control URL is one long token in a fixed-width grid, so the pane
// may well have broken it across two rows before we ever read it — the same
// hazard the login flow already handles with dewrapPane. At 80 columns the URL
// happens to land on a line of its own and nothing goes wrong, which is why
// this went unnoticed; a narrower pane or a longer session id wraps it and the
// old `\S+` match returned a truncated URL that looks perfectly well-formed.
//
// Matching an explicit URL character set rather than `\S+` is the other half of
// the guard. De-wrapping can only ever join MORE text onto the end of the URL,
// and the pane is a TUI: the thing sitting there is as likely to be a box-drawing
// character as a real path segment. `\S+` would swallow it; this stops at the
// first character that cannot appear in a URL.


/** Things the pane says that explain why Remote Control is not up. */
const NOT_LOGGED_IN_RE = /Not logged in|Run \/login|Please run \/login|Invalid API key/i;
const UPDATING_RE = /Update installed\s*·\s*Restart to apply/i;

/**
 * Read the cause off the pane, so a reply names it instead of describing the
 * symptom.
 *
 * Both of these were seen on a real box within a minute of each other, and
 * neither is a timeout: a sandbox whose credentials were not seeded, and a
 * Claude Code that updated itself inside the container and is waiting to be
 * restarted.
 *
 * @param {string} text
 * @returns {{ detail: string, remedy: string }|null}
 */
export function diagnoseRc(text) {
  const pane = dewrapPane(text);
  if (NOT_LOGGED_IN_RE.test(pane)) {
    return {
      detail: 'the session is not logged in, so Remote Control cannot come online',
      // THE OLD REMEDY HERE TOLD PEOPLE TO FORGET THE SESSION, and this
      // message is exactly the one somebody reads at the worst moment. It made
      // sense when a resume never re-seeded: the only way to get a current
      // credential into a volume was to destroy the volume, so the advice was
      // "throw away the conversation". It is now both destructive and
      // unnecessary — a resume re-seeds from the account the volume already
      // holds — and a remedy that costs a week of work when a cheaper one
      // exists is worse than no remedy at all.
      //
      // The order below is the cheapest fix first, ending at the one that
      // loses something, which is how every other remedy in this codebase is
      // written.
      remedy:
        'A session gets a copy of the credential when it starts or resumes, so the usual cause is that the ' +
        "credential on the box itself is stale. Sign in again on the host, then /resume this session — the resume " +
        'takes a fresh copy and keeps the conversation. If it still comes up logged out, /verify claude says which ' +
        'of the two is wrong.',
    };
  }
  if (UPDATING_RE.test(pane)) {
    return {
      detail: 'Claude Code updated itself inside the sandbox and is waiting for a restart',
      remedy: 'Stop and start the session. Pin CLAUDE_VERSION in sandbox/Containerfile to stop it happening again.',
    };
  }
  return null;
}

/** @param {string} text */
export function extractRcUrl(text) {
  const m = dewrapPane(text).match(RC_URL_RE);
  // Trailing punctuation is legal in a URL but is almost always the sentence
  // around it, so it goes — same rule the login flow uses on the auth URL.
  return m ? m[0].replace(/[)\].,]+$/, '') : null;
}

/**
 * Wait for Remote Control, re-issuing the command once if it does not appear.
 * Returns as soon as the marker shows up, so a healthy start costs a second or
 * two; only a genuine failure spends the full 2×timeout.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * @returns {Promise<{ online: boolean, url: string|null, detail: string }>}
 */
export async function verifyRemoteControl(cfg, name) {
  /** @param {string} label */
  const watch = async (label) => {
    for (let waited = 0; waited < cfg.rcTimeoutMs; waited += 1000) {
      await sleep(1000);
      if (!hasSession(name)) {
        return { online: false, url: null, detail: `session exited during ${label}` };
      }
      const text = capturePane(name);
      // De-wrapped for the marker test too: one of the markers is the URL
      // itself, and a pane narrow enough to wrap it would split
      // "claude.ai/code" across two rows and match nothing.
      if (RC_ONLINE_RE.test(dewrapPane(text))) {
        return { online: true, url: extractRcUrl(text), detail: `remote control online (${label})` };
      }
    }
    return null; // not online within this window
  };

  const first = await watch('startup');
  if (first) return first; // online, or the pane died — either way we are done

  // The pane usually knows why, and the commonest reason is not timing at all:
  // a sandboxed session whose credentials were never seeded comes up
  // unauthenticated, and Remote Control cannot come online without an account.
  // Reporting "did not come online" there sends people to look at timeouts and
  // networks for something the pane spells out in words.
  const why = diagnoseRc(capturePane(name));
  if (why) {
    log.warn(`rc ${name}: ${why.detail}`);
    return { online: false, url: null, detail: `${why.detail}. ${why.remedy}` };
  }

  // NO SLASH COMMAND HERE. This used to send `/remote-control <name>`, and
  // Claude Code answers "Unknown command: /remote-control" — it is a launch
  // flag, not an in-session command. The retry typed rubbish into the session
  // and then waited another full timeout for it to take effect. If the flag did
  // not bring Remote Control up, nothing sent to the prompt will.
  log.warn(`rc ${name}: not up after ${cfg.rcTimeoutMs}ms`);
  const second = await watch('retry');
  if (second) return second;

  return {
    online: false,
    url: null,
    detail: `remote control did not come online after retry (~${2 * cfg.rcTimeoutMs}ms)`,
  };
}

// --- 2. `--resume` does not always resume -----------------------------------
// On a large or stale conversation, claude shows an interactive dialog FIRST:
//
//     This session is 6d 12h old and 347.8k tokens.
//     Resuming the full session will consume a substantial portion of your
//     usage limits. We recommend resuming from a summary.
//       ❯ 1. Resume from summary (recommended)
//         2. Resume full session as-is
//         3. Don't ask me again
//
// (Since 2.1.330 the sentence is "Resuming the full session uses a lot of
// your usage limits. Resuming from a summary uses less.", and there is no
// third option. The two that are matched on below are as they were.)
//
// and then blocks forever waiting for a keypress nobody sends. Unattended
// restore therefore fails silently for exactly the long-running sessions it
// exists to protect — one sat at this dialog for two days, alive in tmux and
// doing nothing.
//
// So: watch the pane, and press a key ONLY when the dialog is actually on
// screen. A session that resumed cleanly must never receive a stray Enter,
// which would submit an empty prompt into a live conversation.
//
// The default is a bare Enter = the highlighted "Resume from summary", which
// is the product's own recommendation and the cheapest in usage.
// FLEETWRIGHT_RESUME_CHOICE=2 resumes full sessions instead. Option 3 is
// deliberately unreachable: it flips a global preference for every future
// session, interactive ones included.

const RESUME_DIALOG_RE = /Resume from summary|Resume full session/;

/** @typedef {'summary'|'full'} ResumeChoice */

/**
 * @typedef {object} ResumeDialog
 * @property {string} info    e.g. "This session is 6d 12h old and 347.8k tokens."
 * @property {string[]} options the numbered choices, as shown
 * @property {string} raw     the captured pane, trimmed
 */

/**
 * Pull the readable parts out of the dialog so a requester can be shown what
 * they are choosing between — the age and token count are the whole reason the
 * choice exists, and picking blind is how people accidentally burn a large
 * chunk of their limits on a stale conversation.
 * @param {string} text
 * @returns {ResumeDialog|null}
 */
export function parseResumeDialog(text) {
  if (!RESUME_DIALOG_RE.test(text)) return null;
  const lines = text.split('\n').map((l) => l.trim());
  const info = lines.find((l) => /^This session is /i.test(l)) || '';
  const options = lines
    .filter((l) => /^[❯>»*]?\s*\d\.\s+\S/.test(l))
    // "Don't ask me again" is never offered: it flips a global preference for
    // every future session, interactive ones included. Showing an option we
    // will not honour just invites someone to pick it.
    .filter((l) => !/don'?t ask me again/i.test(l))
    .map((l) => l.replace(/^[❯>»*]\s*/, '').trim());
  return { info, options, raw: text.trim() };
}

/**
 * Is this session sitting at the resume dialog right now?
 * @param {string} name
 */
export function readResumeDialog(name) {
  if (!hasSession(name)) return null;
  return parseResumeDialog(capturePane(name, 40));
}

/**
 * Wait for the dialog to appear. Resolves null when it never does — which is
 * the common, healthy case: a small or recent conversation resumes straight
 * through with no prompt at all.
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * @returns {Promise<ResumeDialog|null>}
 */
export async function waitForResumeDialog(cfg, name) {
  const deadline = Date.now() + cfg.resumeDialogWaitMs;
  while (Date.now() < deadline) {
    await sleep(1500);
    if (!hasSession(name)) return null; // resumed and exited, or died
    const dialog = readResumeDialog(name);
    if (dialog) return dialog;
  }
  return null;
}

/**
 * Answer the dialog.
 *
 * 'summary' sends a bare Enter to take the already-highlighted "Resume from
 * summary (recommended)" rather than typing "1" — if a future release
 * reorders or unnumbers the menu, accepting the highlighted default still does
 * the right thing, whereas a literal "1" would be typed as text.
 * 'full' has to name its option, so it sends the digit.
 *
 * @param {string} name
 * @param {ResumeChoice} choice
 */
export function answerResumeDialog(name, choice) {
  if (choice === 'full') sendKeys(name, ['2']);
  sendKeys(name, ['Enter']);
  log.info(`resume dialog answered for ${name}: ${choice}`);
}

/**
 * Unattended path (boot restore): watch every just-restored session at once
 * and answer each dialog as it appears, with a fixed choice. Nobody is present
 * at boot, so this never asks — it takes cfg.resumeChoice, defaulting to the
 * cheap, recommended summary.
 *
 * Keys are sent ONLY when the dialog is actually on screen, so a session that
 * resumed cleanly never receives a stray Enter into a live conversation.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string[]} names
 * @param {ResumeChoice} choice
 * @returns {Promise<Record<string, 'answered'|'no-dialog'|'gone'>>}
 */
export async function dismissResumeDialogs(cfg, names, choice = 'summary') {
  /** @type {Record<string, 'answered'|'no-dialog'|'gone'>} */
  const outcome = {};
  let pending = [...names];
  const deadline = Date.now() + cfg.resumeDialogWaitMs;

  // One shared watch pass over everything at once rather than blocking on each
  // session in turn: the dialog takes a few seconds to render and they all
  // render in parallel, so boot stays short even with several sessions.
  while (pending.length && Date.now() < deadline) {
    await sleep(2000);
    /** @type {string[]} */
    const still = [];
    for (const name of pending) {
      if (!hasSession(name)) {
        outcome[name] = 'gone';
        continue;
      }
      if (readResumeDialog(name)) {
        answerResumeDialog(name, choice);
        outcome[name] = 'answered';
      } else {
        still.push(name);
      }
    }
    pending = still;
  }
  for (const name of pending) {
    outcome[name] = 'no-dialog';
    log.info(`${name}: no resume dialog within ${cfg.resumeDialogWaitMs}ms (it likely resumed cleanly)`);
  }
  return outcome;
}

// --- 3. Never fall back to `--continue` -------------------------------------
// `claude --continue` in a shared working directory resumes THAT DIRECTORY's
// most recent conversation. When several sessions share one workdir — which is
// the normal setup here — restoring them all with --continue makes every one of
// them attach to the same conversation. Sessions must be resumed by uuid or not
// at all; a session with no recorded uuid is reported as unresumable, and the
// caller is told to start a fresh one.
export const RESUME_REQUIRES_UUID =
  'No recorded conversation for this session, so it cannot be resumed. ' +
  '(fleetwright deliberately will not use --continue: in a shared workdir that resumes the ' +
  "directory's latest conversation, so every unknown session would collide on the same one.) " +
  'Start a new session instead.';
