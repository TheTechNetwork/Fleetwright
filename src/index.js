// fleetwright entrypoint. Wires config → core → adapters, restores anything that
// was running before the last shutdown, and stays up.

import { mkdirSync } from 'node:fs';
import { loadConfig, validateConfig } from './config.js';
import { log, setLogLevel } from './log.js';
import { Registry } from './core/registry.js';
import { SessionManager } from './core/sessions.js';
import { LoginFlow } from './core/login.js';
import { ensureWorkdirTrusted, markOnboardingComplete, approveApiKey } from './core/trust.js';
import { tmuxAvailable } from './core/tmux.js';
import { HookSocketServer } from './core/hook-socket.js';
import { answerEngineCredential } from './core/engine-box.js';
import { renewAllCredentials } from './core/keepalive.js';
import { UsageMonitor } from './core/usage.js';
import { ensureApiToken, ensureSidecarToken } from './core/api-token.js';
import { adoptBoxAccount, Accounts } from './core/accounts.js';
import { pickSecretsFile, healRootlessSandbox, canStartSession } from './core/podman.js';
import { proveHub } from './core/update-confirm.js';
import { shouldFollowRevert } from './core/restart-watch.js';
import { versionDrift } from './core/release-apply.js';
import { reclaimStale } from './core/reclaim.js';
import { Connections, PROVIDERS } from './core/connectors.js';
import { rowForActor } from './core/accounts.js';
import { vaultEnvFor, vaultExpiryFor, vaultHolder } from './core/vault-store.js';
import { loadEnvFile } from './core/env-file.js';
import { sessionSecret } from './core/secret-store.js';
import { proxied } from './core/egress.js';
import { HttpAdapter } from './adapters/http.js';
import { archiveRunning, archiveSession, ArchivePacer, ARCHIVE_EVERY_MS } from './core/archive.js';
import { checkpointRunning, checkpointSession } from './core/checkpoint.js';
import { CHECKPOINT_MINUTES } from './fleet/protocol/checkpoint.js';
import { onRunner } from './core/runner-login.js';
import { DEFAULT_CEILING } from './core/capacity.js';
import { availableMemoryBytes } from './core/cgroup-memory.js';

/** The longest a runner's hub spends pushing sessions to their archives when
 * it is told to stop. GitHub gives a cancelled job's steps a few seconds and a
 * job that ran out of time none, so this is a best effort on top of the
 * ten-minute push, never the thing the archive relies on. */
const SHUTDOWN_ARCHIVE_MS = 20_000;
/** How often the hub looks for sessions whose checkpoint is due. */
const CHECKPOINT_TICK_MS = 60_000;

export async function main() {
  const cfg = loadConfig();
  setLogLevel(cfg.logLevel);

  const { errors, warnings } = validateConfig(cfg);
  for (const w of warnings) log.warn(`config: ${w}`);
  if (errors.length) {
    for (const e of errors) log.error(`config: ${e}`);
    process.exit(1);
  }

  // tmux is not optional — without it there is nothing to manage, and failing
  // here gives one clear line instead of every command returning nothing.
  if (!tmuxAvailable()) {
    const how = process.platform === 'darwin' ? 'brew install tmux' : 'apt install tmux';
    log.error(`tmux is not installed or not on PATH. Install it (${how}) and restart.`);
    process.exit(1);
  }

  mkdirSync(cfg.stateDir, { recursive: true });
  ensureWorkdirTrusted(cfg);

  // Sweep any release prune could not delete and quarantined as `.stale-`. An
  // update runs as the service user, which cannot remove a legacy root-owned
  // release, so it renames it aside; this is where the disk is actually
  // reclaimed, through the one narrow root helper. Only shells out when a
  // `.stale-` directory is present AND the helper is installed, so a settled box
  // pays a single readdir. Never fatal: housekeeping, not a reason to fail to
  // start. On the way up because an update restarts the services right after it
  // quarantines, so the sweep lands on the very next boot.
  try {
    reclaimStale(cfg);
  } catch (e) {
    log.warn(`update: stale-release reclaim failed: ${/** @type {Error} */ (e).message}`);
  }

  // Undo a rootless pause namespace poisoned by a previous `ProtectProc` unit
  // BEFORE anything tries to start a container. Without this, an in-app update
  // rewrites the unit but the box stays broken — the poisoned namespace outlives
  // the restart. See healRootlessSandbox for the whole fault. Only acts when the
  // namespace is actually poisoned, so a healthy box pays nothing.
  if (cfg.sandbox) {
    try {
      healRootlessSandbox(cfg);
    } catch (e) {
      log.warn(`sandbox: proc self-heal failed: ${/** @type {Error} */ (e).message}`);
    }
  }

  // COMMIT-CONFIRM, THE HUB'S HALF. When a release is on trial, the hub's proof
  // that the update works is that a session can actually start — the exact thing
  // the mount-proc outage broke while the box still looked online. Run the real
  // probe (a throwaway container) and record the evidence; the standing watchdog
  // reverts the release if this half, or the sidecar's, never arrives. Gated on
  // a trial existing, so a settled box pays nothing. Never fatal: a probe that
  // throws simply leaves the evidence unwritten, which is a revert, not a crash.
  // A box with no sandbox proves tmux and the Claude CLI instead (proveHub).
  const startedAt = Date.now();
  await proveHub(cfg, { sandboxed: canStartSession });

  const registry = new Registry(cfg);

  // Sandboxed sessions report their conversation uuid over a per-session unix
  // socket rather than the shared loopback endpoint, because the socket they
  // can reach is what proves which session they are. Serving them here means a
  // sandboxed box is resumable on its own, with no fleet sidecar required.
  const hooks =
    cfg.sandbox && cfg.sandboxHookSocket
      ? new HookSocketServer({
          dir: cfg.sandboxHookSocketDir,
          // Under nomap the session connects as a uid that owns nothing here,
          // so its directory and socket carry the bits everybody gets.
          userns: cfg.sandboxUserns,
          onSessionStart: (r) => sessions.recordUuid(r),
          // The lifecycle hooks — Stop, PermissionRequest and the rest —
          // saying what the session is doing, so the watcher can stop
          // guessing it off the pane. See src/core/activity.js.
          onSessionEvent: (e) => sessions.recordEvent(e),
          // The credential broker's reader. READ PER REQUEST, deliberately:
          // a token rotated while a session is running reaches it without a
          // restart, which is the difference between the broker and the
          // environment variable it replaces. See credential-broker.js.
          //
          // `createdBy` is the actor the session was started for, and
          // pickSecretsFile turns that into a row — including refusing when it
          // cannot tell, which is the case that used to resolve to the box's
          // shared row.
          //
          // A PERSON THE FLEET STARTED IT FOR GETS THEIR VAULT AND NOTHING
          // ELSE (vault-store.js). What they linked on this box used to win,
          // and the vault was read only when a link file also existed, so a
          // person who kept GitHub in their vault and linked nothing here had
          // no token at all: the box's second copy was the one that counted.
          // Somebody operating the box itself, with no fleet identity, gets
          // the box's own row on a box that stands alone, and the operator's
          // vault on a vault box, where nothing linked here is used
          // (vaultHolder; accounts.js, operatorAccount).
          secretsFor: (name) => {
            const who = registry.get(name)?.createdBy ?? null;
            const vault = vaultHolder(cfg, who);
            if (vault) return vaultEnvFor(cfg, vault.email);
            const file = pickSecretsFile(cfg, who);
            if (!file) return null;
            /** @type {Record<string, string>} */
            const env = {};
            loadEnvFile(file, env);
            return env;
          },
          // WHEN THAT CREDENTIAL DIES. The broker used to serve whatever was
          // stored, so a GitHub token that keepalive could not renew went on
          // being handed out until GitHub answered 401 — which a beta tester
          // then had to diagnose from a token prefix. The same split as the
          // secrets: a person's vault says when its token runs out, and the
          // box's own row is asked of its renewal metadata.
          expiryFor: (name, provider) => {
            const who = registry.get(name)?.createdBy ?? null;
            const vault = vaultHolder(cfg, who);
            if (vault) return vaultExpiryFor(cfg, vault.email, provider);
            return new Connections(cfg.stateDir).renewalDueAt(rowForActor(who), provider);
          },
          // The named-secret resolver. The GRANT is on the record — the name
          // `start --secret` put there — and the VALUE is read from the store
          // now, so a rotation on the box reaches a running session. The scoping
          // is answerSecretRequest's: a session gets the name it was granted and
          // no other, and can never probe which secrets exist by asking. WHICH
          // store is sessionSecret's: this box's own only for a session whose
          // record says the box's secrets are its starter's to have, then the
          // owner's vault.
          namedSecretFor: (name, requested) => sessionSecret(cfg, registry.get(name), requested),
          // An engine's sign-in, for its runner in that session and nobody
          // else, and a renewed one handed back (engine-box.js).
          engineCredential: (name, kind, value) => answerEngineCredential(cfg, registry.get(name), kind, value),
          logger: log,
        })
      : null;
  const sessions = new SessionManager(cfg, registry, hooks);
  // WHAT THIS HUB MAY TAKE, WHERE THAT IS LESS THAN THE BOX HAS. Sessions are
  // counted against available memory, and a hub in a container was reading
  // the box's: the one inside a machine made on a box counted against 60 GB
  // with 8 allowed, and a container that passes its limit is ended with every
  // session in it (core/cgroup-memory.js). Set here, where the hub is put
  // together, because what the manager measures is a field for this.
  sessions.machine.freeMemBytes = () => availableMemoryBytes();
  const login = new LoginFlow(cfg);

  log.info(`fleetwright starting on ${cfg.hostname} · workdir ${cfg.workdir} · sessions by memory and load, at most ${cfg.maxSessions ?? DEFAULT_CEILING}`);

  // THE BOX'S OWN ACCOUNT BECOMES SOMEBODY'S, once, on the way up. See
  // docs/one-account-per-person.md — sessions no longer run as the machine, so
  // a host that has been working for months would otherwise stop working on
  // update. The credential does not move; it acquires an owner.
  try {
    const adopted = adoptBoxAccount(cfg);
    if (adopted.adopted) log.info(`accounts: ${adopted.why}`);
  } catch (e) {
    log.warn(`accounts: could not adopt this box's Claude account: ${/** @type {Error} */ (e).message}`);
  }

  const auth = login.status();
  if (auth.loggedIn) {
    log.info(`claude: logged in as ${auth.email || 'unknown'} (${auth.subscriptionType || auth.authMethod || '?'})`);
    // Authenticated but possibly never onboarded — the state a box is left in
    // by `claude auth login`. Fixing it here rather than only after /login
    // repairs boxes that were authenticated some other way.
    markOnboardingComplete(cfg);
  }
  // AN API KEY IN THE ENVIRONMENT IS A CREDENTIAL TOO — the one a runner has,
  // where nobody is present to finish a login (docs/ephemeral-hosts.md). The
  // CLI asks before using one, interactively, with "No" focused; a session
  // started here would sit at that question. Answer it the way the person who
  // put the key in the environment would, and treat the box as onboarded for
  // the same reason a logged-in one is: it is authenticated.
  if (process.env.ANTHROPIC_API_KEY) {
    log.info('claude: ANTHROPIC_API_KEY is set — sessions started here authenticate with it');
    approveApiKey(process.env.ANTHROPIC_API_KEY);
    markOnboardingComplete(cfg);
  }
  // WHAT SESSIONS RUN AS IS A PERSON'S LINKED ACCOUNT, sandboxed or not
  // (docs/one-account-per-person.md, direct-config.js), so the line that
  // matters at start-up is whether anybody has linked one. The box's own login
  // is reported above when it exists and is not a condition for anything: this
  // used to warn "NOT logged in — sessions will fail" on a box where a linked
  // account was about to run them perfectly well.
  const linked = new Accounts(cfg.stateDir).list();
  if (linked.length) {
    log.info(`accounts: ${linked.length} linked (${linked.join(', ')}) — a session runs as the person who starts it`);
  } else {
    // Not fatal. The hub still runs, and linking is one of the things it can do
    // for you — which is exactly the situation on a freshly built box.
    log.warn('accounts: nobody has linked a Claude account here yet — connect one from the app, or run /login. No session can start until somebody has.');
  }

  // Adopt whatever is already on the box before deciding what to restore, so a
  // session that survived a hub restart is never launched a second time.
  sessions.reconcile();
  // And answer the ones that did on their sockets again. Until this, a session
  // that outlived a restart had no credential broker: git and gh lost GitHub
  // until somebody restarted it.
  await sessions.reopenHookSockets();

  /** @type {Array<{ stop: () => Promise<unknown> }>} */
  const adapters = [];
  // WHAT EACH LINKED ACCOUNT HAS LEFT, asked on a timer and published on
  // /api/state for the health frame. Off when the interval is 0, and the
  // adapter then publishes null, which is the honest answer. First ask after
  // the keepalive's first pass, so a token it just renewed is the one used.
  const usage = cfg.usageCheckMs ? new UsageMonitor(cfg, { log }) : null;
  if (usage) {
    const check = () => {
      usage.refresh().catch((e) => log.warn('usage check failed', e));
    };
    setTimeout(check, 45_000).unref?.();
    setInterval(check, cfg.usageCheckMs).unref?.();
  }

  const http = new HttpAdapter(cfg, { sessions, login, token: ensureApiToken(cfg),
    sidecarToken: ensureSidecarToken(cfg),
    usage: usage ? () => usage.snapshot() : null });
  await http.start();
  adapters.push(http);
  // What each person's sessions asked their proxy for, read once a minute,
  // where sessions go through one (src/core/egress-seen.js).
  http.egressSeen.start();
  // AND EVERY RUNNING PERSON'S PROXY BROUGHT TO WHAT THIS RELEASE RUNS, in
  // the background (sessions.js egressAllowedChanged): one started by the
  // release before is replaced on this release's image, and the rest read
  // their lists again. Without it an update that changes the proxy reached
  // a person only at their next session, and until then their running
  // sessions kept what the earlier proxy let through, this machine's own
  // network among it (protocol 33), while the box reported the rule as on.
  if (proxied(cfg)) {
    sessions.egressAllowedChanged(null)
      .then(({ failed }) => { for (const why of failed) log.warn(`egress: a proxy could not be brought up to date as the hub started: ${why}`); })
      .catch((e) => log.warn('egress: bringing the proxies up to date failed', e));
  }
  // The box's clock on machines it made before this start, if it made any.
  http.machines.watch();
  // And an engine sign-in that was waiting when the last hub stopped without
  // saying so: it is gone, and is written down as that (engine-signin.js).
  http.engineSignins.recover();

  // TELEGRAM IS ARCHIVED — see docs/telegram.md. The adapter is at
  // archive/telegram/telegram.js, unwired, and nothing is started for it here.
  // A box that still has FLEETWRIGHT_TELEGRAM_TOKEN set is told so once, by
  // validateConfig() at the top of main(): this used to say it a second time
  // in other words, so every start logged the same fact twice.

  if (cfg.restoreOnStart) {
    // After the adapters are up, so a slow restore (each resumed session waits
    // out its dialog and Remote Control) never delays the hub answering.
    restoreInBackground(sessions);
  }

  /** @param {string} signal */
  const shutdown = async (signal) => {
    // Deliberately does NOT stop the tmux sessions. They are the work; the hub
    // is just the remote control for it. Sessions survive a hub restart and are
    // re-adopted on the next reconcile.
    log.info(`${signal} — shutting down (tmux sessions are left running)`);
    // EXCEPT ON A RUNNER, where a signal to the hub is the job ending and the
    // machine going with every session on it. One last push of each that has
    // an archive, bounded so a slow GitHub cannot hold the job open past the
    // point GitHub kills it anyway. A permanent box's sessions outlive this
    // restart, so it pushes nothing here. See src/core/archive.js.
    if (signal !== 'revert' && onRunner(cfg)) {
      // And one last checkpoint of each that has a checkpoint branch, beside
      // it: the work and the session go to different repositories, and both
      // share the one window.
      await Promise.race([
        Promise.all([
          checkpointRunning({ cfg, registry, reason: 'shutdown', all: true, budgetMs: SHUTDOWN_ARCHIVE_MS }),
          archiveRunning({ cfg, registry, reason: 'shutdown' }),
        ]),
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_ARCHIVE_MS).unref?.()),
      ]);
    }
    for (const a of adapters) {
      try {
        await a.stop();
      } catch { /* best effort */ }
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // FOLLOW A REVERT. When the watchdog puts an earlier release back, this hub
  // exits and systemd starts it on that release, as the sidecar already does.
  // Sessions are left running, as for any hub restart (KillMode=process).
  setInterval(() => {
    try {
      if (shouldFollowRevert(cfg, startedAt, { drift: versionDrift })) {
        log.warn('update: the release on trial was reverted — restarting onto the one put back');
        void shutdown('revert');
      }
    } catch { /* a marker that cannot be read is no marker */ }
  }, 15_000).unref?.();

  // A thrown error in a poll loop must not take the hub down silently.
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', e));
  process.on('uncaughtException', (e) => log.error('uncaught exception', e));

  // Periodic reconcile so the state file (and anything reading it) stays
  // honest even if nobody opens the UI. Cheap: two tmux calls.
  setInterval(() => {
    try {
      sessions.reconcile();
    } catch (e) {
      log.warn('reconcile failed', e);
    }
  }, 30_000).unref?.();

  // THE ARCHIVE'S TEN-MINUTE PUSH. A push as a session stops is not enough on its
  // own: a runner is killed when its job ends and nothing gets to run first,
  // so a session with an archive is pushed every ten minutes while it runs —
  // the bound on what a runner can take with it. A pass that would commit
  // what the branch already holds commits nothing. See src/core/archive.js.
  setInterval(() => void archiveRunning({ cfg, registry }), ARCHIVE_EVERY_MS).unref?.();
  // AND EACH TIME ONE COMES BACK TO ITS PROMPT, at most once a minute, so the
  // archive is the conversation as of the last answer rather than as of the
  // last ten minutes. A session with no archive costs a registry read.
  const pacer = new ArchivePacer({ push: (name) => archiveSession({ cfg, registry, name, reason: 'pause' }) });
  sessions.pauseListeners.push((name) => {
    if (registry.get(name)?.archive) pacer.poke(name);
  });

  // CHECKPOINT COMMITS (src/core/checkpoint.js): a session started with a
  // checkpoint branch has its checkout committed and pushed there every
  // `checkpointEvery` minutes. One look a minute decides who is due; a
  // session with no checkpoint branch costs a registry read.
  setInterval(() => void checkpointRunning({ cfg, registry }), CHECKPOINT_TICK_MS).unref?.();
  // AND ON A RUNNER, EACH TIME ONE COMES BACK TO ITS PROMPT, at most once in
  // the shortest interval a checkpoint may have. A runner ends when its job
  // does, or when its owner ends it, and nothing gets to run first; a session
  // back at its prompt has usually just finished what it was asked, which is
  // the moment its work is most worth having and the machine most likely to
  // go. A permanent machine pushes on the interval and when a session is
  // stopped, as its owner asked.
  if (onRunner(cfg)) {
    const checkpoints = new ArchivePacer({
      push: (name) => checkpointSession({ cfg, registry, name, reason: 'pause' }),
      gapMs: CHECKPOINT_MINUTES.min * 60_000,
    });
    sessions.pauseListeners.push((name) => {
      if (registry.get(name)?.checkpointBranch) checkpoints.poke(name);
    });
  }

  // The bin, on an hour.
  //
  // Every path that touches the bin sweeps it too, so this is for the box that
  // is simply idle — nobody forgets anything for a fortnight and the volumes
  // of something forgotten a fortnight ago are still on the disk. Hourly is
  // plenty: the window is measured in days, and being an hour late to delete
  // something has no consequence, while being a week late is a bin that is
  // really just a slower leak.
  setInterval(() => {
    try {
      const gone = sessions.sweepBin();
      if (gone) log.info(`bin: swept ${gone} expired session(s)`);
    } catch (e) {
      log.warn('bin sweep failed', e);
    }
  }, 3_600_000).unref?.();

  // THE CREDENTIALS, so an idle box is not signed out by the time somebody
  // reaches for it.
  //
  // An OAuth credential renews when it is USED, and nothing on an idle host
  // uses one — no session is running, which is what idle means. So it goes
  // stale exactly when it must not: at the moment somebody starts a session on
  // a box that has been quiet since yesterday. See src/core/keepalive.js for
  // the ladder and for why the verdict is read off the credential file rather
  // than off an exit code.
  //
  // Hourly, and almost always free: the check is a file read, and a credential
  // with hours left costs nothing at all. Once at startup too, because a box
  // that has just been rebooted is the one most likely to be holding something
  // that expired while it was off.
  if (cfg.credentialKeepaliveMs) {
    const keepalive = () => {
      try {
        renewAllCredentials(cfg);
      } catch (e) {
        log.warn('keepalive failed', e);
      }
      // THE PROVIDER TOKENS ARE NOT RENEWED HERE ANY MORE. A GitHub App token
      // is renewed by an exchange that needs the App client secret, and that
      // secret is deliberately not on this box — it arrives on the
      // coordinator's config frame and lives in the sidecar's memory. So the
      // sidecar owns that timer, because it is the process that has the thing
      // the exchange needs. See src/fleet/protocol/config-frame.js.
    };
    setTimeout(keepalive, 30_000).unref?.();
    setInterval(keepalive, cfg.credentialKeepaliveMs).unref?.();
  }
}

/** @param {SessionManager} sessions */
function restoreInBackground(sessions) {
  sessions
    .restore()
    .then(({ restored, skipped }) => {
      if (restored.length) log.info(`restore: brought back ${restored.length} session(s): ${restored.join(', ')}`);
      for (const s of skipped) log.warn(`restore: skipped ${s.name} — ${s.why}`);
      if (!restored.length && !skipped.length) log.info('restore: nothing to bring back');
    })
    .catch((e) => log.error('restore failed', e));
}

// Only auto-start when run directly; the CLI imports pieces of this module.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    log.error('fatal', e);
    process.exit(1);
  });
}
