// Config: one place that turns environment variables into a frozen, validated
// object. Everything else in fleetwright takes the config as an argument, so a
// test can construct one by hand and nothing reads process.env behind your back.
//
// Deployment supplies these via the systemd EnvironmentFile (/etc/fleetwright.env)
// — see install/fleetwright.env.example for the annotated template a new operator
// actually fills in.

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin } from './core/which.js';
import { unsafeSandboxArgs, unsafeSandboxMessage, splitArgs, egressBypassArgs, egressBypassMessage } from './core/sandbox-args.js';
import { hostOs } from './core/platform.js';
import { INSTALL_ROOT } from './core/resources.js';
import { adoptLegacyEnv } from './fleet/legacy-names.js';
import { preferExisting } from './fleet/legacy-paths.js';
import { defaultSocketDir } from './core/hook-socket.js';

// The checkout this process is running from — two levels up from src/config.js.
// Derived rather than configured, so it is right by construction even when the
// service is started from somewhere else entirely.
// Found, not counted — see core/resources.js. This used to be `dirname(this
// file)/..`, which is a statement about how deep config.js sits in the source
// tree and stops being true the moment the code is bundled.
const INSTALL_DIR = INSTALL_ROOT;

/** @typedef {ReturnType<typeof loadConfig>} Config */

/** @param {string} name @param {string} [fallback] */
function str(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

/** @param {string} name @param {number} fallback */
function int(name, fallback) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) ? v : fallback;
}

/** @param {string} name @param {number} fallback */
function num(name, fallback) {
  const v = Number.parseFloat(process.env[name] || '');
  return Number.isFinite(v) ? v : fallback;
}

/** @param {string} name @param {boolean} fallback */
function bool(name, fallback) {
  const v = str(name).toLowerCase();
  if (v === '') return fallback;
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Which user namespace sessions get, and why it is not the one asked for.
 *
 * `nomap` is refused by podman "for containers created by the root user", and
 * docker has no such option — so on either box the setting quietly becomes
 * `host`, and the reason is carried out as a warning rather than swallowed,
 * because a box whose sessions run as the service user again should say so
 * on every start. See core/sandbox-userns.js.
 *
 * WHICH OF THE TWO DOWNGRADES IT WAS travels as `forcedBy`, because the box
 * reports itself as not containing a session under `host` (http.js
 * #hostFacts) and the fleet tells a refused member why (scheduler.js
 * NOT_CONTAINED). The way on is different for each: a root service needs its
 * own user, docker needs podman, and `host` asked for needs to be unasked.
 * Null when the mode is the one asked for.
 *
 * AND EVERYTHING THAT WOULD, as `blockedBy`: root and docker, each that holds
 * here, whether or not it decided the mode. A root box with docker is forced
 * by root, and running it as its own user leaves docker forcing it still; a
 * box that asked for `host` is forced by nothing, and setting nomap back
 * meets whatever is here. The box tells the fleet all of it (http.js
 * uncontained), so a refused member is not sent to fix one thing of two.
 * Empty when nomap is what this box would get.
 *
 * @param {string} requested
 * @param {string} podmanBin
 * @param {{ uid?: number|null }} [opts]  the uid this process runs as; exposed
 *   so the root downgrade is testable off a root box
 * @returns {{ mode: 'nomap'|'host', note: string, forcedBy: 'root'|'docker'|null, blockedBy: Array<'root'|'docker'> }}
 */
export function resolveUserns(requested, podmanBin, { uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  const wanted = requested === 'host' ? 'host' : 'nomap';
  if (requested !== 'nomap' && requested !== 'host') {
    return {
      mode: 'nomap',
      note: `FLEETWRIGHT_SANDBOX_USERNS=${requested} is not a mode this understands (nomap or host); using nomap.`,
      forcedBy: null,
      blockedBy: [],
    };
  }
  /** @type {Array<'root'|'docker'>} */
  const blockedBy = [];
  if (uid === 0) blockedBy.push('root');
  if (path.basename(podmanBin) === 'docker') blockedBy.push('docker');
  if (wanted === 'host') return { mode: 'host', note: '', forcedBy: null, blockedBy };
  /** @type {string[]} */
  const notes = [];
  if (uid === 0) {
    notes.push(
      'FLEETWRIGHT_SANDBOX_USERNS=nomap needs a non-root service user — podman refuses it for containers ' +
        'created by root — so sessions run in the host user namespace: container root IS this process\'s uid. ' +
        'Run fleetwright as its own non-root user to get the separation back. install.sh does not create one for ' +
        'the hub: it runs the service as FLEETWRIGHT_USER, the account its unit already names, or whoever ran it ' +
        'through sudo, which from a root shell is root.',
    );
  }
  if (path.basename(podmanBin) === 'docker') {
    notes.push('FLEETWRIGHT_PODMAN_BIN is docker, which has no --userns=nomap; sessions run in the host user namespace.');
  }
  if (blockedBy.length) return { mode: 'host', note: notes.join(' '), forcedBy: blockedBy[0], blockedBy };
  return { mode: 'nomap', note: '', forcedBy: null, blockedBy };
}

/**
 * The limits on where a session may reach that this release builds, as
 * FLEETWRIGHT_SANDBOX_EGRESS takes them: `open`, anywhere; `observe`, through
 * its person's proxy, which refuses nothing for a list and writes down what a
 * list would refuse (round 3); `allowlist`, only the sites on its person's
 * proxy's list (core/egress.js). A word this hub cannot do is one it does not
 * claim to understand, and is ignored and said so.
 */
export const EGRESS_MODES = Object.freeze(/** @type {const} */ (['open', 'observe', 'allowlist']));

/**
 * What this box's sessions may reach, where that came from, and why it is
 * open when nobody chose open: the one place it is worked out, so the launch
 * line, the health frame and the probe can never disagree about it
 * (docs/egress.md).
 *
 * IN ORDER, and each step is a reason a person can read:
 *
 *  1. No sandbox, or a Mac: there is no container to limit. Open inside, and
 *     the machine says `none` (egress.js egressFact), never "open", because
 *     a person reading "open" would look for a limit to turn on.
 *  2. FLEETWRIGHT_SANDBOX_EGRESS, when it is a mode; a word that is not is
 *     ignored, and said so, as FLEETWRIGHT_SANDBOX_USERNS is.
 *  3. The admins' setting (a later release; `admins` is taken already so
 *     that nothing between here and there changes shape).
 *  4. The release's default, which is `open` for now.
 *  5. DOCKER CANNOT LIMIT: the limit is a podman network per person. Asked
 *     for, the hub refuses to start rather than run open while the operator
 *     believes otherwise. OBSERVE IS THE SAME NETWORK AND PROXY, watching,
 *     so it is refused on docker too, and every step below treats it as the
 *     allowlist. (Once the default limits, docker reached by default
 *     is open and says why, `docker`; while it is `open` there is nothing to
 *     say.)
 *  6. FLEETWRIGHT_SANDBOX_ARGS THAT ROUTE AROUND IT (sandbox-args.js
 *     egressBypassArgs, and every unsafeSandboxArgs option; docs/security.md
 *     G18): those are appended after the limit on the launch line, so a box
 *     with them was limited in name only.
 *     Refused like an unsafe argument, and with the same typed escape hatch
 *     open, said in a warning and in `why: 'args'`.
 *
 * AN ERROR KEEPS THE MODE ASKED FOR. The hub does not start with one
 * (validateConfig), and nothing anywhere reads an error as permission to be
 * open.
 *
 * @param {{ requested?: string, podmanBin?: string, extraArgs?: string[], allowUnsafe?: boolean, sandbox?: boolean, admins?: string|null, os?: 'linux'|'darwin' }} given
 *   `os` is the operating system's word, exposed so a Mac is testable off one
 * @returns {{ mode: 'open'|'observe'|'allowlist', source: 'env'|'admins'|'default', why: 'docker'|'args'|null, note: string, error: string }}
 */
export function resolveEgress({ requested = '', podmanBin = 'podman', extraArgs = [], allowUnsafe = false, sandbox = false, admins = null, os = hostOs() } = {}) {
  /** @param {string} m @returns {m is 'open'|'observe'|'allowlist'} */
  const isMode = (m) => /** @type {readonly string[]} */ (EGRESS_MODES).includes(m);
  const asked = String(requested ?? '').trim();
  const note = asked && !isMode(asked)
    ? `FLEETWRIGHT_SANDBOX_EGRESS=${asked} is not a mode this understands (${EGRESS_MODES.slice(0, -1).join(', ')} or ${EGRESS_MODES.at(-1)}); ignoring it.`
    : '';
  /** @type {'open'|'observe'|'allowlist'} */
  let mode = 'open';
  /** @type {'env'|'admins'|'default'} */
  let source = 'default';
  if (isMode(asked)) [mode, source] = [asked, 'env'];
  else if (typeof admins === 'string' && isMode(admins)) [mode, source] = [admins, 'admins'];
  if (sandbox !== true || os === 'darwin') return { mode: 'open', source, why: null, note, error: '' };

  // Only a mode somebody chose reaches this while the default is `open`; a
  // default that limits is open on docker, with `why: 'docker'`, from the
  // release that makes it one.
  if (path.basename(podmanBin) === 'docker' && mode !== 'open') {
    return {
      mode, source, why: null, note,
      error: `FLEETWRIGHT_SANDBOX_EGRESS=${mode} needs podman: ${mode === 'observe' ? 'watching' : 'the limit'} puts each person's sessions on a podman network of their own, and FLEETWRIGHT_PODMAN_BIN is docker. Set it to open, or run podman.`,
    };
  }

  // EVERY UNSAFE OPTION COUNTS AS A ROUTE AROUND IT TOO: a session that is
  // not contained (the container runtime's socket, the host's process or
  // user namespace, a root-equivalent capability) can do what this account
  // does, which includes starting a container on any network it likes. With
  // the unsafe escape hatch typed those pass validateConfig's own check, so
  // without this the box went on saying `allowlist` (review of R1-H).
  /** @type {Set<string>} */
  const named = new Set();
  const bypass = mode === 'open'
    ? []
    : [...egressBypassArgs(extraArgs), ...unsafeSandboxArgs(extraArgs)].filter((f) => !named.has(f.arg) && named.add(f.arg));
  if (bypass.length) {
    if (!allowUnsafe) return { mode, source, why: null, note, error: egressBypassMessage(bypass, mode) };
    return {
      mode: 'open', source, why: 'args',
      note: [note, `FLEETWRIGHT_SANDBOX_EGRESS=${mode} is not applied: FLEETWRIGHT_SANDBOX_ARGS gives sessions a way around it ` +
        `(${bypass.map((b) => b.arg).join(', ')}), and FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS=1 says that is deliberate. ` +
        'Sessions here reach any site, and this machine tells the fleet so.'].filter(Boolean).join(' '),
      error: '',
    };
  }
  return { mode, source, why: null, note, error: '' };
}

/** Comma/whitespace separated list → trimmed non-empty strings. */
/** @param {string} name */
function list(name) {
  return str(name)
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Where sessions start when nothing names a directory: in the home of whoever
 * runs the service. A function of the home rather than of this process,
 * because root's `fleetwright doctor` reports the SERVICE's directory, and
 * root's home is not where the service user's sessions run (bin/fleetwright).
 *
 * @param {string} home
 */
export function defaultWorkdir(home) {
  return path.resolve(preferExisting(path.join(home, 'fleetwright-runs'), path.join(home, 'agent-runs')));
}

export function loadConfig(env = process.env) {
  // Settings written before the rename (AGENT_HUB_*) read as FLEETWRIGHT_*.
  adoptLegacyEnv(env);
  // Kept as a parameter for symmetry with tests, but the helpers above read
  // process.env directly; swap it in so an injected env actually applies.
  //
  // IN PLACE, NOT BY ASSIGNMENT. bin/fleetwright hands this root's own
  // environment so that root's children never see the service user's env
  // file, and `process.env = env` did that only up to Node 24: from Node 26 a
  // child spawned without `env:` inherits the real environment whatever
  // object process.env was pointed at, so root's doctor ran root's systemctl
  // with LEAKME=from-their-file (test/doctor.test.js, as root, on 26).
  // Deleting and setting keys changes the environment itself, on every Node.
  if (env !== process.env) {
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
  }

  const home = os.homedir();
  const stateDir = str('FLEETWRIGHT_STATE_DIR', preferExisting('/var/lib/fleetwright', '/var/lib/agent-hub'));
  const userns = resolveUserns(str('FLEETWRIGHT_SANDBOX_USERNS', 'nomap'), str('FLEETWRIGHT_PODMAN_BIN', 'podman'));
  const egress = resolveEgress({
    requested: str('FLEETWRIGHT_SANDBOX_EGRESS'),
    podmanBin: str('FLEETWRIGHT_PODMAN_BIN', 'podman'),
    extraArgs: splitArgs(str('FLEETWRIGHT_SANDBOX_ARGS')),
    allowUnsafe: bool('FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS', false),
    sandbox: bool('FLEETWRIGHT_SANDBOX', false),
  });

  const cfg = {
    // --- where state lives -------------------------------------------------
    // The deployment itself, which /update pulls into. Overridable for the odd
    // layout where the checkout is not the parent of src/.
    installDir: str('FLEETWRIGHT_INSTALL_DIR', INSTALL_DIR),
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    // The SessionStart hook appends here when it cannot reach the HTTP control
    // port (hub restarting, port moved). The hub drains it on every reconcile,
    // so a conversation uuid is never lost just because of a timing gap.
    spoolFile: path.join(stateDir, 'uuid-spool.tsv'),
    // TASK PROFILES: `<name>.md` files, one per profile, and the reason a
    // session can be started with something to do. See src/core/profiles.js.
    //
    // A DIRECTORY ON THE BOX, deliberately. The protocol carries the NAME of a
    // profile and never its content — a coordinator that could choose the words
    // would be writing the instructions of an agent with root in a container.
    // Putting a file here needs a shell here, which is the bound.
    //
    // Missing is the normal case and not an error: a host with no profiles
    // starts idle sessions, which is what every host did before this existed.
    profileDir: str('FLEETWRIGHT_PROFILE_DIR', path.join(stateDir, 'profiles')),

    // NAMED SECRETS, one file per name, resolved when a session that was
    // started with `--secret <name>` asks for it over the hook socket. The
    // NAME crosses the wire; the value lives only here. Like a profile, a file
    // here is placed by somebody with a shell — which is what stops a
    // coordinator from choosing what a session may read. See
    // src/core/secret-store.js and docs/trust.md.
    //
    // NOT beside profiles under version control: a profile is meant to be
    // git-diffable ("what are these boxes told"); a secret is the opposite, so
    // it gets its own directory and the operator keeps it out of any repo — or
    // seals it with systemd-creds, which docs/trust.md describes.
    secretsDir: str('FLEETWRIGHT_SECRETS_DIR', path.join(stateDir, 'secrets')),

    // HOUSE RULES, which are a different thing from a profile and sit here
    // because they are governed by the same sentence.
    //
    // A profile is what a session is ASKED TO DO, once, as its first message.
    // This is how work is done on this box, on every turn of every session —
    // Claude Code reads ~/.claude/CLAUDE.md, and a sandboxed session's
    // ~/.claude is a fresh volume that has never had one. So a box could have
    // house rules for its own shell and its sessions would not get them.
    //
    // A FILE ON THE HOST, and nothing about it crosses the wire — not even a
    // name, which is one fewer thing than a profile needs. There is no verb
    // that sets it and no field that carries it, so a compromised coordinator
    // cannot write the standing instructions of an agent with root in a
    // container. Putting a file here needs a shell here.
    //
    // Beside profiles/ on purpose: `git -C /var/lib/fleetwright diff` then
    // answers "what are these boxes being told" for both halves at once.
    //
    // Missing is the normal case and not an error.
    rulesFile: str('FLEETWRIGHT_RULES_FILE', path.join(stateDir, 'CLAUDE.md')),

    // --- how sessions are launched ----------------------------------------
    // Sessions start here. It MUST be a trusted folder in ~/.claude.json or
    // claude blocks on the interactive "trust this folder?" prompt forever;
    // core/trust.js guarantees that at startup.
    workdir: path.resolve(str('FLEETWRIGHT_WORKDIR', defaultWorkdir(home))),
    // Resolved to an absolute path so sessions do not depend on how a login
    // shell happens to build PATH — see core/which.js for the specific trap
    // this avoids on a stock Debian box.
    claudeBin: resolveBin(str('FLEETWRIGHT_CLAUDE_BIN', 'claude')),
    // How many sessions, decided by what the box has rather than a fixed
    // count: see core/capacity.js. The box this pattern came from hard-froze
    // under agent load (load ~14 with 4 claude + 6 headless-chrome), which is
    // what all of this exists to prevent. It counts EVERY live tmux session
    // the hub can see, not just ones it launched — a cap that only counts its
    // own launches is not a cap.
    //
    // FLEETWRIGHT_MAX_SESSIONS is now a ceiling the owner may set, and null
    // when they have not: a box that set 5 keeps 5.
    maxSessions: process.env.FLEETWRIGHT_MAX_SESSIONS ? Math.max(1, int('FLEETWRIGHT_MAX_SESSIONS', 5)) : null,
    sessionMemoryMb: Math.max(1, int('FLEETWRIGHT_SESSION_MEMORY_MB', 1024)),
    memoryFloorMb: Math.max(0, int('FLEETWRIGHT_MEMORY_FLOOR_MB', 768)),
    maxLoadPerCore: Math.max(0.1, num('FLEETWRIGHT_MAX_LOAD_PER_CORE', 1.5)),
    // --dangerously-skip-permissions. On by default because an unattended
    // session that stops for a permission prompt is a hung session, which is
    // the entire failure mode this tool exists to avoid. Turn it off and you
    // must drive every session interactively.
    skipPermissions: bool('FLEETWRIGHT_SKIP_PERMISSIONS', true),
    // Ask Claude Code to bring up Remote Control so a session is drivable from
    // claude.ai/code. Requires an account with Remote Control available; if
    // yours does not have it, set this to 0 and drive sessions over SSH/tmux.
    remoteControl: bool('FLEETWRIGHT_REMOTE_CONTROL', true),
    // How long to wait for the Remote Control status line before re-issuing
    // /remote-control once and waiting again.
    rcTimeoutMs: Math.max(3000, int('FLEETWRIGHT_RC_TIMEOUT_MS', 10000)),
    // If Remote Control never comes online, is the session still useful? When
    // true the hub keeps it (you can still reach it over SSH); when false it
    // kills it so the slot frees and the failure is visible.
    rcRequired: bool('FLEETWRIGHT_RC_REQUIRED', false),
    // --- the ephemeral root sandbox (design.md §2) --------------------------
    // Off by default: it needs podman and a built image, and a box without
    // either must keep working exactly as before. When on, the pane's process
    // becomes `podman run -it` and the session gets real root inside a
    // container whose filesystem is discarded on every stop, while its
    // conversation and workspace live in named volumes that survive.
    sandbox: bool('FLEETWRIGHT_SANDBOX', false),
    podmanBin: str('FLEETWRIGHT_PODMAN_BIN', 'podman'),
    // Fully qualified with the `localhost/` prefix on purpose. `podman build -t
    // fleetwright-session:latest` stores it as localhost/fleetwright-session:latest, and a
    // BARE name at run time goes through short-name resolution — which fails
    // outright on a stock Debian 13, where no unqualified-search-registries are
    // configured. Naming it in full skips that lookup entirely. A remote image
    // must likewise be given in full (registry/name:tag).
    // Applying system packages needs root, which this service deliberately does
    // not have. Turning this on is half the story; the other half is a scoped
    // sudoers rule, and /upgrade prints the exact line when this is off.
    systemUpgrade: bool('FLEETWRIGHT_SYSTEM_UPGRADE', false),
    // Separate from systemUpgrade, and separately off. Rebooting ends every
    // running session; installing packages does not.
    systemReboot: bool('FLEETWRIGHT_SYSTEM_REBOOT', false),
    runUser: str('FLEETWRIGHT_USER', process.env.USER || 'agent'),

    // Pulled, not built. Every host running the same published image is the
    // only way "the sandbox" is one thing: with a local build, what a box got
    // depended on the day it built it, and two hosts on the same commit could
    // disagree about how a session behaves.
    //
    // Set this to localhost/fleetwright-session:latest to go back to building
    // locally — ensureSandboxImage builds anything localhost/ and pulls
    // anything else, so an offline or air-gapped box has a way out.
    // OWNER FROM THE ENVIRONMENT, because a fork publishes its own.
    //
    // .github/workflows/sandbox.yml pushes to
    // `ghcr.io/${{ github.repository_owner }}/fleetwright-session` — so a fork's
    // CI built and published an image that nothing ever pulled, while its boxes
    // pulled ours. It degraded quietly rather than failing, because a failed
    // pull falls back to building locally, so the only symptom was every fresh
    // box spending minutes on a build whose result was sitting in their own
    // registry.
    //
    // The default stays ours, which is right for this repository and for anyone
    // who has not forked. FLEETWRIGHT_SANDBOX_IMAGE_OWNER is the short way to say
    // "the same image, mine"; the full FLEETWRIGHT_SANDBOX_IMAGE still wins and
    // is still how you point at `localhost/` to build.
    sandboxImage: str(
      'FLEETWRIGHT_SANDBOX_IMAGE',
      `ghcr.io/${str('FLEETWRIGHT_SANDBOX_IMAGE_OWNER', 'thetechnetwork').toLowerCase()}/fleetwright-session:latest`,
    ),
    // WAS THE IMAGE NAMED OUTRIGHT? `sandboxImage` always has a value, so
    // nothing downstream could tell "the operator chose this" from "this is our
    // default" — and the difference decides whether the `sandbox` verb may
    // change it. Recorded here because this is the only place that can still
    // see the environment as it was.
    sandboxImagePinned: 'FLEETWRIGHT_SANDBOX_IMAGE' in process.env,
    // Build the image on demand if it is missing, rather than refusing to start
    // a session over something we know how to fix. The first session on a fresh
    // box pays a few minutes for it; every one after that is instant.
    sandboxAutoBuild: bool('FLEETWRIGHT_SANDBOX_AUTO_BUILD', true),
    // The Containerfile to build from, next to the checkout by default.
    sandboxContainerfile: str('FLEETWRIGHT_SANDBOX_CONTAINERFILE', path.join(INSTALL_DIR, 'sandbox', 'Containerfile')),
    // Resource limits become podman flags — one mechanism rather than a
    // separate cgroup layer. Empty disables the flag entirely.
    sandboxMemory: str('FLEETWRIGHT_SANDBOX_MEMORY', '8g'),
    sandboxCpus: str('FLEETWRIGHT_SANDBOX_CPUS', '2'),
    sandboxPidsLimit: str('FLEETWRIGHT_SANDBOX_PIDS_LIMIT', '512'),
    // MACHINES THIS BOX MAKES OUT OF ITS OWN CONTAINERS (src/core/machines.js;
    // docs/api-engines.md, "A machine on a box of your own"). The image is
    // built here from this release unless one is named; and at most this many
    // run at once, since they share the box's memory with its sessions. Read
    // only when the sidecar asks for one, which it does only where its
    // operator turned that on (FLEETWRIGHT_SANDBOX_PROVIDERS names `own`, the
    // one name that setting reads).
    machineImage: str('FLEETWRIGHT_MACHINE_IMAGE'),
    machineMax: Math.max(0, int('FLEETWRIGHT_MACHINE_MAX', 2)),
    // Anything else to hand podman, space separated. An escape hatch for the
    // deployment-specific (extra mounts, --network, --userns) that does not
    // belong hard-coded here.
    sandboxExtraArgs: splitArgs(str('FLEETWRIGHT_SANDBOX_ARGS')),
    // Typed on purpose, and logged on every start. See core/sandbox-args.js:
    // the refusal has to be escapable or it gets escaped by deleting the check.
    sandboxAllowUnsafeArgs: bool('FLEETWRIGHT_SANDBOX_ALLOW_UNSAFE_ARGS', false),
    // Where a packaged host asks what the current release is. Unset on a
    // checkout, which updates by git and always will — see docs/packaging.md,
    // where the fallback is what makes moving one box at a time safe.
    releaseManifest: str('FLEETWRIGHT_RELEASE_MANIFEST'),
    // `apt` on a box installed from the deb, and empty everywhere else. It
    // outranks the manifest: such a box has exactly one updater, and it is
    // apt — see src/core/apt-release.js.
    releaseSource: str('FLEETWRIGHT_RELEASE_SOURCE'),
    // WHICH RELEASES THIS BOX TAKES. `stable` skips anything marked as a
    // prerelease; `prerelease` takes both. Per host on purpose — the point of
    // marking a release is that it goes to the machines somebody chose to
    // expose, so a bad build is found before the whole fleet takes it.
    // EMPTY, AND THAT IS LOAD-BEARING. It looks like a missing default and it
    // is the opposite: src/core/channel.js reads this to answer "is the
    // environment FORCING a channel", and it decides that by asking whether the
    // value is one of the known channels.
    //
    // With `'stable'` here — which is what shipped — every box on earth was
    // pinned. The picker never rendered on any host row, `/channel` refused
    // every change, and both apps correctly showed "set on the box" about a
    // setting nobody had set. The logic in channel.js was right; this line made
    // it answer the wrong question.
    //
    // Unset means unset. channel.js owns what that falls back to, in one place,
    // and it falls back to stable.
    releaseChannel: str('FLEETWRIGHT_RELEASE_CHANNEL', ''),
    // Which user namespace a session runs in. `nomap`: container root is a
    // subordinate uid that owns nothing on the box. `host`: container root is
    // the service user — the account that owns the credential and the sockets,
    // which is what every session got before this setting existed. See
    // core/sandbox-userns.js. Downgraded to `host` at load time, with a warning
    // from validateConfig, when the service runs as root (podman refuses nomap
    // there) or the engine is docker (which has no such option).
    sandboxUserns: userns.mode,
    sandboxUsernsNote: userns.note,
    // Which downgrade put it there, `root` or `docker`, or null when the mode
    // is what was asked for: what the box tells the fleet about why its
    // sessions are not contained (http.js #hostFacts, `sandboxedWhy`).
    sandboxUsernsForcedBy: userns.forcedBy,
    // And everything here that would put it there were nomap asked for, the
    // one above included: what stands between this box and a contained
    // session once the sandbox is on and `host` is not asked for.
    sandboxUsernsBlockedBy: userns.blockedBy,
    // WHERE A SESSION MAY REACH. `open` (the default, and what every session
    // has had): anywhere. `allowlist`: only the hosts in core/egress.js plus
    // FLEETWRIGHT_SANDBOX_EGRESS_ALLOW, through a proxy container on an
    // internal network per person — SEC-INJECT-2 in docs/security.md, built
    // and opt-in. The subnet is the first person's network and the size of
    // every one counted up from it (core/egress.js, "THE SUBNETS").
    //
    // WHAT IS APPLIED, NOT WHAT WAS TYPED (resolveEgress): a box on docker,
    // or whose FLEETWRIGHT_SANDBOX_ARGS route around the limit, is either
    // refused at start or open and says why. The source and the reason ride
    // on the health frame beside the mode (http.js #hostFacts), and the note
    // and the error are validateConfig's to say.
    sandboxEgress: egress.mode,
    sandboxEgressSource: egress.source,
    sandboxEgressWhy: egress.why,
    sandboxEgressNote: egress.note,
    sandboxEgressError: egress.error,
    sandboxEgressAllow: list('FLEETWRIGHT_SANDBOX_EGRESS_ALLOW'),
    // The sites a session may also reach over plain HTTP, through the same
    // proxy: none unless this is set, since a request the proxy can read is
    // one a session can send in the clear. A box whose sessions install
    // Debian's packages from http://deb.debian.org lists it here. Validated
    // as the list above is, by core/egress.js plainHttpFor, which warns of
    // a word that is not a hostname and leaves it out.
    sandboxEgressAllowHttp: list('FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP'),
    sandboxEgressSubnet: str('FLEETWRIGHT_SANDBOX_EGRESS_SUBNET', '10.89.201.0/24'),
    sandboxEgressImage: str('FLEETWRIGHT_SANDBOX_EGRESS_IMAGE', 'localhost/agent-egress:latest'),
    sandboxEgressContainerfile: str('FLEETWRIGHT_SANDBOX_EGRESS_CONTAINERFILE', path.join(INSTALL_DIR, 'sandbox', 'egress', 'Containerfile')),
    // Bind-mount the per-session hook socket, so a container can report its
    // conversation uuid without being able to name another session.
    sandboxHookSocket: bool('FLEETWRIGHT_SANDBOX_HOOK_SOCKET', true),
    // The engines beside Claude Code that this box runs (docs/engines.md,
    // "What a machine reports"): `codex`, `opencode`. On a published image
    // the image decides and this NARROWS it, empty narrowing nothing; on an
    // image of the operator's own, which nothing here can see into, it is
    // the whole of what the image carries (core/engine-box.js).
    engines: list('FLEETWRIGHT_ENGINES'),
    // The metered API providers an engine here may bill to (docs/api-engines.md).
    // Every one wherever OpenCode runs; this narrows them, empty narrowing nothing.
    apiProviders: list('FLEETWRIGHT_API_PROVIDERS'),
    // A download cache per person, shared by their sessions on this box and
    // mounted at /root/.cache: npm, pip, uv, go and pnpm keep what they fetched,
    // so the next session does not fetch it again. See cacheVolumeFor.
    sandboxCache: bool('FLEETWRIGHT_SANDBOX_CACHE', true),
    // Default: under the state directory, because a session's socket has to
    // outlive a hub restart — see defaultSocketDir in core/hook-socket.js.
    sandboxHookSocketDir: str('FLEETWRIGHT_SANDBOX_HOOK_SOCKET_DIR', defaultSocketDir(stateDir)),
    // Copied into each session's fresh conversation volume, or the session
    // comes up unauthenticated and hangs at a login prompt nobody can answer.
    // Set empty to disable and manage credentials yourself.
    // The box's own Claude credential. NO LONGER WHAT SESSIONS RUN ON — see
    // docs/one-account-per-person.md — and kept for exactly one purpose: it is
    // adopted into an account row on first run, so a host that has been working
    // for months goes on working under the name of the person it always
    // belonged to.
    sandboxCredentialsFile: str('FLEETWRIGHT_SANDBOX_CREDENTIALS', path.join(home, '.claude', '.credentials.json')),

    // Whose account local surfaces use — the web console, and `fleetwright new`
    // typed on the box. (It named the Telegram bot first, which has been
    // archived since docs/telegram.md; the comment outlived the surface.) Needed only when more than one person
    // has linked an account here; with exactly one, that one is the answer.
    // On a box the fleet's vault has spoken to it is required, and must name
    // somebody whose vault gives the box something: approving a box does not
    // make it yours, so nobody is inferred, and links made here are not the
    // answer. See operatorAccount().
    operator: str('FLEETWRIGHT_OPERATOR'),
    // How often a session start may re-pull the registry for a newer sandbox
    // image. OFF BY DEFAULT, and that default is the deliberate one.
    //
    // It used to be six hours, which meant a box on a moving `:latest` tag
    // changed the thing it runs sessions in — the entrypoint, the credential
    // seeding, the trust flags — with no release, no changelog, and no line
    // anywhere a person looks. That silent drift is the same shape that made an
    // outage hard to reason about (was it the update, or an image that moved
    // under us?), and it is exactly what the C-5 rule is against: a box that
    // changes what it runs and says nothing. The image now moves when somebody
    // runs /update, the same deliberate moment the app and the OS move, and the
    // `updates` verb shows when the tag it is on could still drift.
    //
    // Set this to re-enable the background check (21600000 is the old six
    // hours). /update refreshes regardless; a `localhost/` build is never
    // chased whatever this says.
    sandboxRefreshMs: int('FLEETWRIGHT_SANDBOX_REFRESH_MS', 0),

    // COMMIT-CONFIRM for updates, in milliseconds. After a packaged update
    // swaps the release, the box has this long to prove itself — reconnect to
    // its coordinator — or it puts the previous release back on its own and
    // restarts onto it. The Cisco `reload in` pattern: a change that undoes
    // itself unless confirmed, for a fleet with no terminal to type `confirm`
    // into. Ten minutes by default; 0 turns it off and an update simply stays,
    // as it did before. Only packaged boxes (a `current` symlink with the
    // previous release kept beside it) can revert; a checkout cannot.
    updateConfirmMs: int('FLEETWRIGHT_UPDATE_CONFIRM_MS', 10 * 60 * 1000),

    // How often to make sure the Claude credentials on this box are still
    // live. 0 turns it off.
    //
    // AN OAUTH CREDENTIAL RENEWS WHEN IT IS USED, and nothing on an idle host
    // uses one — no session is running, which is what idle means. So it goes
    // stale precisely when it must not: at the moment somebody starts a
    // session on a box that has been quiet since yesterday.
    //
    // Hourly, and almost always free: the check is a file read, and a
    // credential with hours left on it costs nothing at all. See
    // src/core/keepalive.js — the expensive step is only reached when the free
    // one did not work, and only when there is something to gain.
    credentialKeepaliveMs: Math.max(0, int('FLEETWRIGHT_CREDENTIAL_KEEPALIVE_MS', 3_600_000)),

    // How often the box asks, per linked account, how much of the plan's limit
    // is used — the answer the app draws beside the account. Ten minutes: the
    // five-hour window moves at that grain, and it is one small request per
    // account. 0 turns it off, and health then carries null for it, which the
    // apps render as not reported rather than as nothing used. See
    // src/core/usage.js for where the answer comes from and on what terms.
    usageCheckMs: Math.max(0, int('FLEETWRIGHT_USAGE_CHECK_MS', 600_000)),


    // Count (and show) tmux sessions this hub did not start. On by default:
    // what matters for the cap is the box's REAL concurrency, not who asked.
    // Turn it off on a shared box where other tmux sessions are none of the
    // hub's business.
    adoptUntracked: bool('FLEETWRIGHT_ADOPT_UNTRACKED', true),

    // --- Claude account login ----------------------------------------------
    // Run `claude auth login` from chat / the web UI, so a fresh box can be
    // authenticated without SSH. The flow needs a dedicated tmux pane to type
    // the pasted code into; it is kept out of the session list and never
    // counts against the cap.
    loginEnabled: bool('FLEETWRIGHT_LOGIN', true),
    loginSessionName: str('FLEETWRIGHT_LOGIN_SESSION', 'fleetwright-login'),
    loginTimeoutMs: Math.max(30_000, int('FLEETWRIGHT_LOGIN_TIMEOUT_MS', 600_000)),
    // HOW LONG A FORGOTTEN SESSION IS STILL RECOVERABLE.
    //
    // Seven days, because the mistake this exists for is usually noticed the
    // next time somebody looks for the work — which is a day or two later, not
    // a minute later. Shorter than that and the bin is decoration.
    //
    // It costs disk: a binned session's conversation and workspace volumes
    // stay on the box for the whole window. Zero turns the bin off and
    // restores the old behaviour, deleting immediately, which is the right
    // setting for a box that is tight on space and the wrong default.
    binTtlMs: Math.max(0, int('FLEETWRIGHT_BIN_DAYS', 7) * 86_400_000),

    // --- resume ------------------------------------------------------------
    // `claude --resume <uuid>` on a large or stale conversation shows a blocking
    // dialog before it resumes. See core/claude.js for the whole story.
    //
    // What an interactive /resume does when it hits that dialog:
    //   'ask'     (default) — report what the dialog says (age, token count,
    //             the options) and hold the session there until the requester
    //             picks. This is the only way to make an informed choice, and
    //             resuming a 350k-token conversation in full is not a decision
    //             worth making blind.
    //   'summary' — always take "Resume from summary (recommended)".
    //   'full'    — always resume the full session as-is.
    // A choice on the command itself (/resume <name> full) beats this setting.
    // We deliberately never offer "Don't ask me again", which flips a global
    // preference for every future session, interactive ones included.
    resumeChoice: /** @type {'ask'|'summary'|'full'} */ (
      ['ask', 'summary', 'full'].includes(str('FLEETWRIGHT_RESUME_CHOICE', 'ask').toLowerCase())
        ? str('FLEETWRIGHT_RESUME_CHOICE', 'ask').toLowerCase()
        : 'ask'
    ),
    // Boot restore can never ask — nobody is present at 3am after a reboot —
    // so it always uses a concrete choice. Defaults to the cheap, recommended
    // summary; set 'full' if you would rather pay for complete context.
    resumeChoiceUnattended: /** @type {'summary'|'full'} */ (
      str('FLEETWRIGHT_RESUME_CHOICE_UNATTENDED', 'summary').toLowerCase() === 'full' ? 'full' : 'summary'
    ),
    // How long a session may sit at the dialog waiting for someone to choose.
    // On timeout the summary option is taken, so a forgotten /resume degrades
    // into the safe default instead of a session hung forever.
    resumeAskTimeoutMs: Math.max(30_000, int('FLEETWRIGHT_RESUME_ASK_TIMEOUT_MS', 600_000)),
    resumeDialogWaitMs: Math.max(5000, int('FLEETWRIGHT_RESUME_DIALOG_WAIT_MS', 45000)),
    // On hub startup, resume any session that state says was running but whose
    // tmux is gone — i.e. the box rebooted or the tmux server died under it.
    restoreOnStart: bool('FLEETWRIGHT_RESTORE_ON_START', true),

    // --- the HTTP control surface -----------------------------------------
    // ALWAYS bound, because the SessionStart hook posts conversation uuids to
    // it. Default 127.0.0.1: safe with no token. Bind wider (or point a
    // Cloudflare Tunnel at it) and a token becomes mandatory — see validate().
    bind: str('FLEETWRIGHT_BIND', '127.0.0.1'),
    port: int('FLEETWRIGHT_PORT', 8790),
    token: str('FLEETWRIGHT_TOKEN'),
    // Serve the browser UI. Turn off on a box driven only from the app, the
    // MCP server or the CLI; the internal hook endpoint keeps working either
    // way.
    webEnabled: bool('FLEETWRIGHT_WEB', true),

    // --- Telegram, archived --------------------------------------------------
    //
    // The adapter is unwired and lives at archive/telegram/telegram.js; the
    // reasoning is in docs/telegram.md, including the one that retired it —
    // a Telegram user id is not a person this fleet can verify, and every
    // per-person credential in this project turns on being able to say which
    // verified person is asking.
    //
    // THE TOKEN IS STILL READ, and only for that: a box that has it set gets a
    // warning saying so. A setting that is present and inert is worse than one
    // that is gone, because it reads as a broken bot rather than an absent one.
    // The other two keys are not read by anything and are not pretended to be.
    telegram: {
      token: str('FLEETWRIGHT_TELEGRAM_TOKEN'),
    },

    // Overridable so a test can point them at a stub rather than the real ones.
    journalctlBin: str('FLEETWRIGHT_JOURNALCTL_BIN', 'journalctl'),
    systemctlBin: str('FLEETWRIGHT_SYSTEMCTL_BIN', 'systemctl'),
    // WHERE THE SERVICES WRITE THEIR OUTPUT when nothing like systemd or
    // launchd runs them: a GitHub runner starts both by hand, and its step log
    // is on GitHub, where nobody in the fleet can read it. Set, `/logs` reads
    // <dir>/<unit>.log here before it asks a journal (core/logs.js).
    logDir: str('FLEETWRIGHT_LOG_DIR') ? path.resolve(str('FLEETWRIGHT_LOG_DIR')) : null,
    // HOW MUCH LOWER A SESSION RUNS than fleetwright itself, as `nice` takes it
    // (0 to 19). A session's builds and simulators can load a small machine
    // until nothing answers: a macOS runner reached a load of 167, its session
    // manager missed the sidecar's reads, and the fleet lost sight of the
    // session. At 0, as it always was, sessions and the services share the
    // CPU evenly; a runner sets it so the services are answered first.
    sessionNice: Math.min(19, Math.max(0, int('FLEETWRIGHT_SESSION_NICE', 0))),

    logLevel: str('FLEETWRIGHT_LOG_LEVEL', 'info'),
    hostname: os.hostname(),
  };

  return Object.freeze(cfg);
}

/**
 * Problems that should stop the process, and warnings that should not.
 * Separated from loadConfig so tests can inspect a config without it exiting.
 * @param {Config} cfg
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateConfig(cfg) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  // The sandbox escape hatch, checked. FLEETWRIGHT_SANDBOX_ARGS is spliced
  // straight into `podman run`, and a handful of the things it can say do not
  // extend the sandbox — they remove it, while every document here goes on
  // describing a session as contained. See core/sandbox-args.js.
  if (cfg.sandbox) {
    const unsafe = unsafeSandboxArgs(cfg.sandboxExtraArgs);
    if (unsafe.length) {
      // A WARNING WHEN OPTED IN, NOT SILENCE. Somebody who typed the override
      // knows; somebody who inherited the box does not, and this is the line
      // that tells them.
      (cfg.sandboxAllowUnsafeArgs ? warnings : errors).push(unsafeSandboxMessage(unsafe));
    }
    // The namespace the sessions actually get, when it is not the one asked
    // for. A warning and not an error: the box still works, it just works the
    // way it did before nomap existed, and somebody should be able to read why.
    if (cfg.sandboxUsernsNote) warnings.push(cfg.sandboxUsernsNote);
    // A LIMIT ON WHERE SESSIONS REACH THAT IS NOT THE ONE ASKED FOR, said
    // here as the namespace is; and one that cannot be had at all (docker,
    // or arguments that route around it) stops the box, as unsafe arguments
    // do, because a box reporting its sessions as limited while they are not
    // is the thing the report exists to rule out (resolveEgress).
    if (cfg.sandboxEgressError) errors.push(cfg.sandboxEgressError);
    if (cfg.sandboxEgressNote) warnings.push(cfg.sandboxEgressNote);
    // AND WHAT THE FLEET DOES ABOUT IT, which changed under a running box. In
    // the host namespace container root is this account (or root itself), so
    // the box reports its sessions as not contained and the coordinator
    // starts or resumes a member's session here only for whoever administers
    // it (hosts.js runsSessionsFor, docs/security.md G8). A box that took
    // everyone's work before an update takes only its admin's after it; this
    // is the line on that box that says so, whether the namespace was asked
    // for or fallen back to. "If it is in a fleet", because the hub cannot
    // tell from here whether it is (the sidecar holds that), and a hub on its
    // own has nobody to refuse.
    if (cfg.sandboxUserns !== 'nomap') {
      warnings.push(
        'Sessions here run in the host user namespace, so this box reports them as not contained. If it is in a ' +
          'fleet, the fleet starts or resumes sessions here only for its admin, or the one person the box works for, ' +
          'and refuses other members.',
      );
    }
  }

  // A control surface reachable off-box with no token is remote shell access
  // for anyone who can route to the port. Refuse to start rather than warn.
  const localOnly = cfg.bind === '127.0.0.1' || cfg.bind === 'localhost' || cfg.bind === '::1';
  if (!localOnly && !cfg.token) {
    errors.push(
      `FLEETWRIGHT_BIND is ${cfg.bind} (not loopback) but FLEETWRIGHT_TOKEN is empty. ` +
        'Set a token, or bind 127.0.0.1 and put a Cloudflare Tunnel in front.',
    );
  }
  if (cfg.token && cfg.token.length < 16) {
    errors.push('FLEETWRIGHT_TOKEN is shorter than 16 characters — generate one with `openssl rand -hex 24`.');
  }

  // NOT WARNED ABOUT WHEN ABSENT. "No FLEETWRIGHT_TELEGRAM_TOKEN — the Telegram
  // adapter is disabled" told every box in the fleet about a feature that no
  // longer exists, every start, for ever.
  //
  // AND WARNED ABOUT HERE ONLY. A token that is set and does nothing is the
  // worst of the three states: the box would start clean, log nothing and
  // answer no messages, which reads as a broken bot rather than an absent one.
  // index.js used to log its own copy of this as well, so the journal said it
  // twice; this is the one main() prints, and the one the tests read.
  if (cfg.telegram.token) {
    warnings.push(
      'FLEETWRIGHT_TELEGRAM_TOKEN is set and the Telegram adapter is archived — nothing reads it. ' +
        'See docs/telegram.md.',
    );
  }
  if (!cfg.webEnabled) {
    warnings.push('The web UI is disabled — the app, the MCP server and the CLI can still drive this hub.');
  }

  return { errors, warnings };
}
