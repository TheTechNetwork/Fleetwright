// Sidecar configuration: one place that turns environment variables into a
// frozen, validated object.
//
// Same posture as fleetwright's config.js — everything else takes the config as
// an argument, so a test constructs one by hand and nothing reads process.env
// behind your back. Deployment supplies these through a systemd
// EnvironmentFile, next to the one fleetwright already reads.

import os from 'node:os';
import path from 'node:path';
import { REPLAY_TTL_MS } from './sidecar.js';
import { PIN_EMAIL_RE, FLEET_ID_RE } from '../protocol/intents.js';
import { readApiToken, readSidecarToken } from '../../core/api-token.js';
import { adoptLegacyEnv } from '../legacy-names.js';
import { preferExisting } from '../legacy-paths.js';
import { readAssignedName } from './identity.js';
import { parseBrowseHosts } from './browse.js';
import { readRelocation, effectiveCoordinatorUrl } from './relocation.js';
import { relocateTargets } from '../protocol/relocate.js';

/** @typedef {ReturnType<typeof loadSidecarConfig>} SidecarConfig */

/** @param {NodeJS.ProcessEnv} env @param {string} name @param {string} [fallback] */
const str = (env, name, fallback = '') => {
  const v = env[name];
  return v === undefined || v === '' ? fallback : v;
};

/** @param {NodeJS.ProcessEnv} env @param {string} name @param {number} fallback */
const int = (env, name, fallback) => {
  const v = parseInt(env[name] || '', 10);
  return Number.isFinite(v) ? v : fallback;
};

/** @param {NodeJS.ProcessEnv} env @param {string} name */
const list = (env, name) =>
  str(env, name)
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** @param {NodeJS.ProcessEnv} [env] */
export function loadSidecarConfig(env = process.env) {
  adoptLegacyEnv(env);
  // Resolved first because the host's NAME may be recorded beside it.
  const hostKeyFile = str(env, 'FLEETWRIGHT_HOST_KEY', preferExisting('/var/lib/fleetwright-sidecar/host-key.json', '/var/lib/agent-fleet/host-key.json'));
  return Object.freeze({
    // --- the fleetwright this sidecar drives ---------------------------------
    // Loopback by default, because that is where fleetwright binds and the
    // sidecar is meant to run on the same box. Pointing this off-box is
    // possible but means fleetwright is listening on a routable interface, which
    // its own config refuses without a token.
    hubUrl: str(env, 'FLEETWRIGHT_HUB_URL', 'http://127.0.0.1:8790'),
    // THE SIDECAR'S OWN TOKEN, which the hub mints beside the operator's and
    // install.sh (root) copies into this process's env file: that is the
    // handoff, because the hub's state directory is another account's (the
    // sidecar has had its own since #270). Empty is valid: a loopback-bound
    // hub with no token needs none. The fallbacks read the hub's files
    // directly and work only where both run as one user — a runner, a Mac, a
    // checkout by hand: `sidecar-token` first, then the operator's `api-token`
    // for a hub from before the second token existed. The hub gates the first
    // to the fleet's own commands and the second to nothing, so a box that can
    // read either is no worse off than it was. See src/core/api-token.js and
    // src/core/sidecar-scope.js.
    hubToken:
      str(env, 'FLEETWRIGHT_HUB_TOKEN')
      || readSidecarToken(str(env, 'FLEETWRIGHT_STATE_DIR', preferExisting('/var/lib/fleetwright', '/var/lib/agent-hub')))
      || readApiToken(str(env, 'FLEETWRIGHT_STATE_DIR', preferExisting('/var/lib/fleetwright', '/var/lib/agent-hub')))
      || null,
    // Generous, and matching fleetwright's own CLI: a start waits out the Remote
    // Control check, a resume waits for the dialog to render.
    hubCommandTimeoutMs: Math.max(5_000, int(env, 'FLEETWRIGHT_HUB_COMMAND_TIMEOUT_MS', 300_000)),
    hubReadTimeoutMs: Math.max(1_000, int(env, 'FLEETWRIGHT_HUB_READ_TIMEOUT_MS', 10_000)),

    // --- the coordinator ----------------------------------------------------
    // §5: the agent pins the expected coordinator origin. The sidecar refuses
    // to start without one — a transport that will talk to whoever answers is
    // the same shape of mistake as accepting command strings.
    //
    // THE ADDRESS IT USES, which is not always the env file's: a fleet that
    // moved told this box to follow (protocol 28, relocation.js), and the new
    // address is kept in the state directory beside the key, used while the
    // env file still names the old one. Any other value there is a hand edit,
    // and wins.
    coordinatorUrl: effectiveCoordinatorUrl(str(env, 'FLEETWRIGHT_COORDINATOR_URL'), readRelocation(path.dirname(hostKeyFile))),
    // The env file's own, for `relocate` to say what a move is from.
    coordinatorEnvUrl: str(env, 'FLEETWRIGHT_COORDINATOR_URL'),
    // WHERE ELSE A MOVE MAY TAKE IT, besides one label under fltwrt.com: a
    // comma-separated list of addresses, or `none` for no move at all
    // (relocate.js relocateTargets). From this box's env file only.
    relocateTo: relocateTargets(str(env, 'FLEETWRIGHT_RELOCATE_TO')),
    // `websocket` is the real one: a persistent outbound connection, so nothing
    // on this box ever listens. `stdio` speaks the same protocol over
    // stdin/stdout and exists for driving the sidecar by hand.
    transport: str(env, 'FLEETWRIGHT_TRANSPORT', 'websocket'),
    // This box's private key, 0600 on disk. Nothing derived from it is reusable:
    // connecting means signing a nonce the coordinator issued seconds earlier.
    // It replaces FLEETWRIGHT_HOST_TOKEN, which was one shared string that
    // could not tell two hosts apart and could not be revoked for one of them.
    hostKeyFile,

    // --- this host ----------------------------------------------------------
    // THE NAME THE COORDINATOR GAVE THIS KEY WINS. A permanent host has no such
    // record and is called what it asked to be called — FLEETWRIGHT_HOST_ID, or
    // its hostname. A GitHub Actions runner was TOLD its name by the coordinator
    // at `enrol-actions`, in a process that has since exited; reading it back
    // here is what makes the sidecar dial under the name that was enrolled. See
    // readAssignedName in identity.js for the bug this closes.
    hostId: readAssignedName(hostKeyFile) ?? str(env, 'FLEETWRIGHT_HOST_ID', os.hostname()),
    // Constraint labels the scheduler filters on before it ranks by capacity
    // (§3) — e.g. "gpu", "debian13", "has-monorepo".
    labels: list(env, 'FLEETWRIGHT_LABELS'),
    // ON A MACHINE FROM SOMEBODY'S HYPERVISOR: the file it was booted with,
    // which the join script moved beside the key (install/fleetwright-vm-join,
    // src/fleet/host/vm-join.js). Empty everywhere else.
    vmJoin: str(env, 'FLEETWRIGHT_VM_JOIN', ''),
    // ON A PERMANENT BOX GIVEN A JOIN TOKEN to join with nobody there: the
    // file the installer wrote it to, spent by the sidecar until the fleet
    // answers (src/fleet/host/vm-join.js). Not FLEETWRIGHT_VM_JOIN: that
    // names a temporary machine, which holds no vault key, and this box is
    // the fleet's for good. Empty everywhere else.
    joinFile: str(env, 'FLEETWRIGHT_JOIN_FILE', ''),
    // ON A POOL'S OWN MACHINE: the Xen Orchestra it was made to hold, which
    // the join script wrote (src/fleet/host/xo-holder.js). Empty elsewhere.
    holderFor: str(env, 'FLEETWRIGHT_HOLDER_FOR', ''),
    // WHERE THIS BOX MAKES MACHINES BESIDE A HYPERVISOR (docs/api-engines.md).
    // `own` is the one name read: machines out of this box's own containers,
    // which hold no key at all (src/fleet/host/own-pools.js). Empty is none.
    // `e2b` is not in this release and is ignored, with a warning when the
    // sidecar starts; any other name is ignored without one.
    sandboxProviders: list(env, 'FLEETWRIGHT_SANDBOX_PROVIDERS'),

    // How far from now an intent's issuedAt may be. Bounds replay on top of the
    // idempotency key. Must stay below the replay cache TTL — see the check in
    // Sidecar's constructor for why. Set 0 to disable, which is right if the
    // host clock is not reliably synchronised.
    maxSkewMs: Math.max(0, int(env, 'FLEETWRIGHT_MAX_SKEW_MS', 300_000)),

    // Take only what a person signed (docs/signed-intents.md, phase 3), in one
    // of three ways:
    //   0, off      take everything, and count what would be refused
    //   signers     refuse what is not signed or delegated by a person this box
    //               has been shown a key for, and anything with nobody named
    //   1, all      refuse what is not signed or delegated, from anybody
    // Anything else is not guessed at: validateSidecarConfig refuses it.
    //
    // `signers` BY DEFAULT: a person who signs is protected on every box
    // that runs this, and a person who does not is taken at their word as
    // before. What it costs is the unsigned work a signer still does, which
    // docs/signed-intents.md lists and the box's health counts.
    requireSigned: signedMode(str(env, 'FLEETWRIGHT_REQUIRE_SIGNED', 'signers')),

    // WHO THIS BOX TAKES REBOOT, UPGRADE, UPDATE, A NEW CHANNEL OR SANDBOX
    // IMAGE AND RESTORING SOMEBODY ELSE'S WORK FROM, by fleet address (src/fleet/host/pinned-admins.js). Pinned
    // when the sidecar starts and NOBODY is pinned yet; after that the record
    // beside the host key is the box's word, changed with `fleetwright-sidecar
    // pin-admin` and `unpin-admin`, or by a pinned admin from their phone.
    // Empty, the default, pins nobody, and the box takes the coordinator's
    // word for who is an admin, as every box did before this. Here and not in
    // anything the coordinator sends, because the first pin is the one a
    // coordinator must never be able to choose.
    admins: list(env, 'FLEETWRIGHT_ADMINS'),

    // WHICH FLEET THIS BOX IS IN (protocol 27, src/fleet/host/fleet-pin.js):
    // the id a person's device signs beside this box's name, so a signature
    // made for a box of the same name in another fleet does not hold here.
    // NEVER WRITTEN BY THE SIDECAR: it pins the first fleet a coordinator
    // names in `fleet-id` in its own state directory. A line here is the
    // operator's, set by hand to move a box or to pin it before it is told,
    // and it wins over that file. Empty is no such line.
    fleetId: str(env, 'FLEETWRIGHT_FLEET_ID').trim(),

    // WHAT A BOX PINNED TO A FLEET TAKES THAT WAS SIGNED WITHOUT IT (protocol
    // 27), here and not in anything the coordinator sends, because the
    // coordinator is what the fleet in the signature is there to keep honest:
    //   transition  (the default) a v1 signature, counted in health, and a v1
    //               grant that names this box; never a v1 grant for every box
    //               (`*`), which names no box and no fleet and so would hold
    //               at a box of this name in any fleet its maker is in
    //   required    v2 alone: whatever was signed without the fleet is refused,
    //               with a sentence naming this setting
    // A box pinned to no fleet takes v1 as it always did, either way. Anything
    // else is not guessed at: validateSidecarConfig refuses it.
    fleetSignatures: fleetSignaturesMode(str(env, 'FLEETWRIGHT_FLEET_SIGNATURES', 'transition')),

    // May a notification quote the session — a path, a command line — or only
    // the question this fleet wrote? Off by default: the fuller form reaches a
    // lock screen through somebody else's servers, and the fleet may not belong
    // to the person holding the phone. See src/fleet/host/prompt.js.
    promptText: str(env, 'FLEETWRIGHT_PROMPT_TEXT', '0') === '1',

    // May a still pane that no matcher can read be sent, MASKED, to the
    // coordinator to ask a model whether a person is being asked something?
    // Off by default, exactly "1" to turn on, and the coordinator must have it
    // on too. What leaves is src/core/mask-pane.js's output and nothing else.
    // See docs/decide.md.
    decide: str(env, 'FLEETWRIGHT_DECIDE', '0') === '1',

    // How long a session's pane may sit completely unchanged before it is
    // stopped and resumed. 0 turns it off.
    //
    // AN HOUR, which is deliberately generous. The failure this catches is a
    // session that wedged overnight, where the fix is mechanical and nobody
    // was awake to do it. The failure it must NOT cause is killing a session
    // that is genuinely working with a quiet pane — a long build, a big test
    // run — and the cost of those two mistakes is not symmetric: a wedged
    // session recovers an hour later than it might have, a restarted one loses
    // work that was happening.
    //
    // A session sitting at a prompt is never touched however long it waits;
    // that pane is still because somebody has to answer it.
    idleRestartMs: Math.max(0, int(env, 'FLEETWRIGHT_IDLE_RESTART_MINUTES', 60)) * 60_000,

    // --- repository tokens for runners -------------------------------------
    // THIS BOX AS A MINTER, on the one permanent box an operator chose. All of
    // it from this box's own configuration: the key must never come from the
    // coordinator, and whose repositories it may mint into is not the
    // coordinator's to say. Empty everywhere else. See src/core/repo-tokens.js.
    mint: Object.freeze({
      keyFile: str(env, 'FLEETWRIGHT_GITHUB_APP_KEY'),
      // systemd's LoadCredentialEncrypted= puts the key here, as `github-app-key`.
      credentialsDirectory: String(env.CREDENTIALS_DIRECTORY || ''),
      clientId: str(env, 'FLEETWRIGHT_GITHUB_APP_CLIENT_ID'),
      owners: list(env, 'FLEETWRIGHT_GITHUB_MINT_OWNERS'),
    }),
    // THIS BOX AS A RUNNER: the socket its sessions' git asks for those tokens
    // on. Set by the runner workflow and by nothing else.
    runnerBroker: str(env, 'FLEETWRIGHT_RUNNER_BROKER'),

    // WHAT THIS BOX OPENS FOR A PHONE'S WEB VIEW besides its people's own
    // sessions (docs/browse.md, src/fleet/host/browse.js), for people who
    // administer it. Names, addresses and ranges on this box's network, each
    // with `:port` or on 80 and 443; and the public web, on 80 and 443, only
    // when exactly `on`. Both off by default, and here rather than anything the
    // coordinator sends, because what a box opens from its own address is its
    // owner's to say.
    browseHosts: list(env, 'FLEETWRIGHT_BROWSE_HOSTS'),
    browseWeb: str(env, 'FLEETWRIGHT_BROWSE_WEB', 'off'),

    logLevel: str(env, 'FLEETWRIGHT_LOG_LEVEL', 'info'),
  });
}

/**
 * Problems that should stop the process, and warnings that should not.
 * Separated from loadSidecarConfig so a test can inspect a config without it
 * exiting.
 *
 * @param {SidecarConfig} cfg
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function validateSidecarConfig(cfg) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];

  if (!cfg.coordinatorUrl) {
    errors.push(
      'FLEETWRIGHT_COORDINATOR_URL is empty. The sidecar pins the coordinator it will talk to and ' +
        'refuses to start without one; use a placeholder like "stdio:local" for the stdio transport.',
    );
  }
  if (cfg.requireSigned === null) {
    errors.push('FLEETWRIGHT_REQUIRE_SIGNED is not one of off, signers or all. It is not read as off: see docs/sidecar.md.');
  }
  // Refused rather than skipped: a typo in the one setting that says who may
  // reboot the box should not quietly pin fewer people than it names.
  const unpinnable = cfg.admins.filter((a) => !PIN_EMAIL_RE.test(a.toLowerCase()));
  if (unpinnable.length) {
    errors.push(`FLEETWRIGHT_ADMINS names ${unpinnable.join(', ')}, which is not a fleet address. It takes the addresses of the people to pin, separated by commas.`);
  }
  if (cfg.fleetSignatures === null) {
    errors.push('FLEETWRIGHT_FLEET_SIGNATURES is not transition or required. It is not read as either: see docs/signed-intents.md.');
  }
  // Refused rather than skipped: read as no pin, the box would take whatever
  // fleet the next coordinator names, which is the one thing the pin is for.
  if (cfg.fleetId && !FLEET_ID_RE.test(cfg.fleetId)) {
    errors.push(`FLEETWRIGHT_FLEET_ID is ${cfg.fleetId.slice(0, 40)}, which is not a fleet’s id: twenty lower-case letters and digits. Put back the one this box was pinned to, or remove the line to have it take the next fleet it is told.`);
  }
  // Refused rather than skipped, for the reason FLEETWRIGHT_ADMINS is: an
  // entry that is not one would open less than the owner wrote, quietly.
  const { bad: unbrowsable } = parseBrowseHosts(cfg.browseHosts ?? []);
  if (unbrowsable.length) {
    errors.push(`FLEETWRIGHT_BROWSE_HOSTS names ${unbrowsable.join(', ')}, which is not a name, an address or a range. Each is one of those, with :port or without; see docs/browse.md.`);
  }
  if (!['on', 'off'].includes(String(cfg.browseWeb ?? 'off'))) {
    errors.push(`FLEETWRIGHT_BROWSE_WEB is ${String(cfg.browseWeb).slice(0, 20)}. It is on or off, and off unless it says on.`);
  }
  if (cfg.maxSkewMs >= REPLAY_TTL_MS) {
    errors.push(
      `FLEETWRIGHT_MAX_SKEW_MS (${cfg.maxSkewMs}) must be below the replay cache TTL (${REPLAY_TTL_MS}), ` +
        'or a replayed intent can arrive after the cache has forgotten it and run a second time.',
    );
  }
  if (cfg.maxSkewMs === 0) {
    warnings.push(
      'FLEETWRIGHT_MAX_SKEW_MS is 0 — intent freshness is not checked, so replay protection rests ' +
        'entirely on the idempotency cache and its 10-minute window.',
    );
  }

  try {
    const u = new URL(cfg.hubUrl);
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
    if (!loopback && !cfg.hubToken) {
      errors.push(
        `FLEETWRIGHT_HUB_URL points off-box (${u.hostname}) with no FLEETWRIGHT_HUB_TOKEN. ` +
          '/api/command runs any command line it is given; do not reach it unauthenticated.',
      );
    }
    if (!loopback) {
      warnings.push(
        `FLEETWRIGHT_HUB_URL is ${u.hostname}, not loopback. The sidecar is designed to sit on the same ` +
          'box as fleetwright; anything else means that control port is on a routable interface.',
      );
    }
  } catch {
    errors.push(`FLEETWRIGHT_HUB_URL is not a valid URL: ${cfg.hubUrl}`);
  }

  if (!['stdio', 'websocket'].includes(cfg.transport)) {
    errors.push(`FLEETWRIGHT_TRANSPORT="${cfg.transport}" is not implemented. Available: websocket, stdio.`);
  }

  if (cfg.transport === 'websocket') {
    try {
      const u = new URL(cfg.coordinatorUrl);
      if (!['http:', 'https:'].includes(u.protocol)) {
        errors.push(`FLEETWRIGHT_COORDINATOR_URL must be http(s) for the websocket transport, got ${u.protocol}`);
      } else if (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
        // The proof on the wire is single-use, so a listener learns nothing it
        // can replay — but everything after the upgrade is session content, and
        // an active attacker on a cleartext path can still be the coordinator.
        warnings.push(
          `FLEETWRIGHT_COORDINATOR_URL is plain http to ${u.hostname} — session output crosses the network ` +
            'in clear, and nothing authenticates the far end. Use https for anything that is not loopback.',
        );
      }
    } catch {
      /* the empty/invalid case is already reported above */
    }
  }

  return { errors, warnings };
}

/**
 * FLEETWRIGHT_REQUIRE_SIGNED, read. Null for a value this does not know, which
 * validateSidecarConfig refuses rather than reading as off: a typo in a setting
 * that exists to refuse things should not quietly take everything.
 *
 * @param {string} raw
 * @returns {'off'|'signers'|'all'|null}
 */
export function signedMode(raw) {
  const v = String(raw).trim().toLowerCase();
  if (['0', 'off', 'no', 'false', ''].includes(v)) return 'off';
  if (['1', 'all', 'yes', 'true', 'on'].includes(v)) return 'all';
  if (v === 'signers') return 'signers';
  return null;
}

/**
 * FLEETWRIGHT_FLEET_SIGNATURES, or null for anything that is not one of its two words.
 *
 * @param {unknown} raw
 * @returns {'transition'|'required'|null}
 */
export function fleetSignaturesMode(raw) {
  const v = String(raw).trim().toLowerCase();
  if (v === '' || v === 'transition') return 'transition';
  if (v === 'required') return 'required';
  return null;
}
