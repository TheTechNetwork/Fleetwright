// Podman: the per-session sandbox's volumes and containers.
//
// design.md §2 in one line: give a session full root, and delete everything it
// did afterwards. That works by splitting state by LIFETIME rather than by
// trying to make root safe:
//
//   conversation (~/.claude)   named volume   survives stop, deleted on /forget
//   workspace (/work)          named volume   survives stop, deleted on /forget
//     its tools (/work/.tools) the same       what npm -g, pip --user, go and
//                                             cargo install, on PATH
//   downloads (~/.cache)       named volume   one per PERSON, shared by their
//                                             sessions, kept after /forget
//   system (packages, /etc)    container fs   gone on every stop
//
// tmux does not move. The pane's process becomes `podman run -it`, so
// capture-pane still reads the TUI podman is drawing and send-keys still types
// into it — which is why resume-dialog detection, the Remote Control retry and
// peek all keep working untouched. Validated on hardware, design.md §10.
//
// Everything here is an argv array, never a shell string, for the same reason
// tmux.js is: a session name must never be able to become a command. The
// quick calls are spawnSync; the ones that take minutes — build, pull, the
// start probe — go through podmanAsync, so a build no longer stops the box
// answering while it runs.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';
import { readHouseRules } from './rules.js';
import { Accounts, emailFromActor, extractOauthAccount, rowForActor, operatorAccount, normaliseEmail, HOST_ROW } from './accounts.js';
import { readCredentialState } from './claude-credential.js';
import { Connections } from './connectors.js';
import { sessionImage, variantOf, pinnedByEnv, hasBrowser, hasEngines } from './sandbox-variant.js';
import { usernsArgs } from './sandbox-userns.js';
import { vaultClaudeSource, vaultBox } from './vault-store.js';

// A first build pulls a base image, apt-installs a toolchain and npm-installs
// the CLI. Minutes, not seconds — and a timeout shorter than the work turns a
// slow network into a mystery.
const BUILD_TIMEOUT_MS = 15 * 60_000;

/**
 * @param {import('../config.js').Config} cfg
 * @param {string[]} args
 */
/** @param {import('../config.js').Config} cfg @param {string[]} args @param {{ timeout?: number, input?: string }} [opts] */
export function podman(cfg, args, { timeout, input } = {}) {
  // `input` goes to the container's stdin rather than into the argument list.
  // Content a caller supplies — a file being written, say — is the one thing
  // that must never be parsed as shell, and stdin is the only place it cannot be.
  const r = spawnSync(cfg.podmanBin, args, {
    encoding: 'utf8',
    ...(timeout ? { timeout } : {}),
    ...(input === undefined ? {} : { input }),
    // A file can be larger than the default 1MB pipe buffer, and a truncated
    // read that looks successful is worse than a refusal.
    maxBuffer: 8 * 1024 * 1024,
  });
  return {
    status: r.status === null ? 1 : r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || (r.error ? r.error.message : ''),
  };
}

/** @param {import('../config.js').Config} cfg */
/**
 * Does this image / volume / container exist?
 *
 * `inspect`, NOT `exists`. Podman has `podman volume exists` and friends; Docker
 * has none of the three, and this project has one place where that matters: CI
 * has Docker and no Podman, so the container half of the sandbox — the part
 * that actually touches a volume — could not be exercised at all. Everything
 * around it was tested and the thing itself was asserted by reading the source.
 *
 * `inspect` exists on both and answers the same question the same way: zero if
 * it is there, non-zero if it is not. Output is discarded; only the status is
 * read. So `FLEETWRIGHT_PODMAN_BIN=docker` now runs this code path unchanged.
 *
 * THE PRODUCT STILL WANTS PODMAN, and that is not a preference. docs/hardening.md
 * is built on rootless: NoNewPrivileges against setuid newuidmap, ProtectHome
 * against ~/.local/share/containers, and a refusal list including
 * --userns=host. Docker's default is a root daemon, where "escaped the
 * container" and "root on the box" are the same sentence. This makes the CLI
 * calls portable so a test can run somewhere else; it does not move the fleet.
 *
 * @param {import('../config.js').Config} cfg
 * @param {'image'|'volume'|'container'} kind
 * @param {string} id
 */
function exists(cfg, kind, id) {
  return podman(cfg, [kind, 'inspect', id]).status === 0;
}

/**
 * The same call, off the event loop.
 *
 * WHICH CALLS GET THIS, AND WHY NOT ALL OF THEM. `podman()` above is
 * synchronous, and for a `volume inspect` that answers in tens of
 * milliseconds that is the simpler shape and the one every caller was written
 * against. An image BUILD is minutes, a PULL is however long the registry
 * takes, and the start probe is a container coming up — and for the whole of
 * that time a synchronous call holds the event loop, so `/api/state` does not
 * answer, the sidecar's health frame does not go out, and the coordinator
 * marks the host degraded for the length of a build. The old comment on the
 * build said it "blocks the session that asked for it, which is the point";
 * it blocked the box. docs/recommendations-review.md §8.
 *
 * So the long ones come here, and everything that awaits them was already
 * async or had one caller that was. Same result shape as `podman()`, so a
 * caller reads the answer the same way; same stdin rule, for the same reason.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string[]} args
 * @param {{ timeout?: number, input?: string }} [opts]
 * @returns {Promise<{ status: number, stdout: string, stderr: string }>}
 */
export function podmanAsync(cfg, args, { timeout, input } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    /** @param {{ status: number, stdout: string, stderr: string }} r */
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    // Its own process group, so a timeout can kill the whole tree: a `podman
    // build` is podman plus buildah plus whatever RUN line was executing, and
    // killing only the parent leaves the rest holding the pipes open — the
    // `close` event then waits on a grandchild nobody asked to keep going.
    const child = spawn(cfg.podmanBin, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let timedOut = false;
    // A timeout kills rather than abandons: a build left running after its
    // caller gave up would still be eating the box, and would then race the
    // next attempt for the same tag.
    const timer = timeout
      ? setTimeout(() => {
          timedOut = true;
          stderr += `\n${cfg.podmanBin} ${args[0]} timed out after ${Math.round(timeout / 1000)}s`;
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }, timeout)
      : null;
    // The same 8MB bound as the synchronous call: a truncated read that looks
    // successful is worse than a refusal.
    const cap = 8 * 1024 * 1024;
    child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += d; });
    child.on('error', (e) => finish({ status: 1, stdout, stderr: stderr || e.message }));
    // After a kill, `exit` is the event to settle on: `close` waits for every
    // holder of the pipes, and the point of the kill is not to wait.
    child.on('exit', () => { if (timedOut) finish({ status: 1, stdout, stderr }); });
    child.on('close', (code) => finish({ status: code === null ? 1 : code, stdout, stderr }));
    child.stdin.on('error', () => { /* the child exited before reading; the close event carries the answer */ });
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

/** @param {import('../config.js').Config} cfg */
export function podmanAvailable(cfg) {
  return spawnSync(cfg.podmanBin, ['--version'], { encoding: 'utf8' }).status === 0;
}

/**
 * Recreate a rootless "pause" namespace poisoned by systemd `ProtectProc`, so a
 * session can mount /proc again.
 *
 * THE FAULT THIS UNDOES, because it took a fleet-wide outage to find and the
 * error names the wrong thing. Rootless podman keeps ONE pause process per user,
 * and every rootless container joins ITS namespaces. If the process that first
 * created that pause ran under `ProtectProc=invisible`, the pause namespace's
 * /proc is mounted `hidepid` — and a hidepid /proc is not "fully visible", so
 * the kernel refuses an unprivileged container a fresh proc mount and EVERY
 * session dies at start with `crun: mount \`proc\` to \`proc\`: Operation not
 * permitted`. The error blames crun; the cause is the unit. install/fleetwright.service
 * no longer sets ProtectProc, so a NEW pause comes up clean — but the already
 * poisoned one SURVIVES A SERVICE RESTART (KillMode=process leaves the user's
 * pause alone), so removing the directive and restarting is not enough on a box
 * that is already broken: the update would rewrite the unit and still not fix it.
 * Recreating the pause here, on the way up under the now-clean unit, is what
 * makes an in-app update actually recover the box.
 *
 * SAFE, AND ONLY WHEN NEEDED. A poisoned pause cannot have running containers —
 * they could not have started — so recreating it disturbs nothing. When /proc is
 * already clean this does nothing at all and never touches a live session.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {{ healed: boolean, why?: string }}
 */
export function healRootlessSandbox(cfg) {
  if (!podmanAvailable(cfg)) return { healed: false, why: 'podman is not available' };
  // Read the pause namespace's OWN mount table — `podman unshare` runs in the
  // rootless user+mount namespace every container inherits, so this is the /proc
  // a session would get, not the one this shell sees.
  const before = podman(cfg, ['unshare', 'cat', '/proc/self/mountinfo']);
  if (before.status !== 0) return { healed: false, why: 'could not read the rootless namespace' };
  if (!procNotFullyVisible(before.stdout)) return { healed: false };
  log.warn(
    'sandbox: the rootless namespace has a /proc that is not fully visible — a ProtectProc or ' +
      'ProtectKernelLogs unit poisoned it, and every session would die at `mount proc`. Recreating it.',
  );
  const migrated = podman(cfg, ['system', 'migrate']);
  if (migrated.status !== 0) {
    const why = migrated.stderr.trim().slice(0, 200);
    log.warn(`sandbox: could not recreate the rootless namespace: ${why}`);
    return { healed: false, why };
  }
  // VERIFY, do not assume. The first version of this logged success straight
  // after `migrate` and was wrong on a box where fleetwright ITSELF still ran
  // under a /proc-masking directive: `migrate` recreated the pause from that
  // same masked namespace, so it came back just as poisoned, and the reassuring
  // log line sent everyone looking elsewhere. If the pause is still not fully
  // visible, the fault is fleetwright's own unit, not something migrate can fix.
  const after = podman(cfg, ['unshare', 'cat', '/proc/self/mountinfo']);
  if (after.status === 0 && procNotFullyVisible(after.stdout)) {
    log.warn(
      'sandbox: recreated the rootless namespace but its /proc is STILL not fully visible — ' +
        'fleetwright itself is running under a /proc-masking directive (ProtectProc/ProtectKernelLogs). ' +
        'See the REJECTED list in install/fleetwright.service.',
    );
    return { healed: false, why: 'fleetwright is still masking /proc' };
  }
  log.info('sandbox: recreated the rootless namespace with a fully-visible /proc — sessions can start again');
  return { healed: true };
}

/**
 * Is this /proc mount table one that a container CANNOT mount a fresh /proc over?
 *
 * The kernel refuses an unprivileged container a new proc mount unless it
 * already has a "fully visible" proc. Two systemd directives break that, both
 * seen taking the whole fleet down:
 *
 *   ProtectProc=invisible   mounts /proc `hidepid` — the flag lives in the
 *                           SUPERBLOCK options after the ` - ` separator, and
 *                           `hidepid=0`/`off` is the visible default, not it.
 *   ProtectKernelLogs=yes   overmounts /proc/kmsg onto systemd's
 *   (and the ProtectKernel* /systemd/inaccessible/ marker, which hides a /proc
 *   family)                 pseudo-file and makes the whole /proc not-visible.
 *
 * A functional submount like /proc/sys/fs/binfmt_misc is NOT poisoning (a
 * healthy box has it and sessions run), so this matches the masking shapes
 * specifically rather than "any submount" — which would migrate a healthy box
 * and take its live sessions down with it.
 *
 * @param {string} mountinfo
 */
function procNotFullyVisible(mountinfo) {
  for (const line of mountinfo.split('\n')) {
    const [left, right] = line.split(' - ');
    if (!right) continue;
    const fields = left.split(' ');
    const mountRoot = fields[3]; // field 4: the fs root that is mounted
    const mountPoint = fields[4]; // field 5: where it is mounted
    if (mountPoint === '/proc') {
      const m = right.match(/\bhidepid=(\S+?)(?:,|$)/);
      if (m && m[1] !== '0' && m[1] !== 'off') return true;
    }
    // A /proc pseudo-file hidden behind systemd's inaccessible marker — what
    // ProtectKernelLogs and the ProtectKernelTunables family do.
    if (mountPoint.startsWith('/proc/') && mountRoot.includes('/systemd/inaccessible')) return true;
  }
  return false;
}

/**
 * The two volumes and the container name for a session. Derived rather than
 * stored, so nothing can drift out of step with the session's name.
 * @param {string} name
 */
export function sandboxNames(name) {
  return {
    claude: `claude-${name}`,
    work: `work-${name}`,
    container: `agent-${name}`,
    // THIS MACHINE'S OWN, never mounted into the session: the git directory
    // its checkpoints are built in (checkpoint.js). Made by the first pass
    // that needs it, and removed with the two above.
    checkpoint: `ckpt-${name}`,
  };
}

/**
 * How every helper that reaches a session's port is named: the session's
 * container, a dot, `port-` (session-port.js dialArgv). THE DOT because a
 * session's name cannot hold one (names.js): `agent-web-port-1` is the
 * container of a session called `web-port-1`, and a prefix with a hyphen
 * there would have the stop of `web` remove it.
 *
 * @param {string} name
 */
export function portHelperPrefix(name) {
  return `${sandboxNames(name).container}.port-`;
}

/**
 * Remove whatever helpers are still reaching into a session's network.
 *
 * BEFORE THE SESSION'S CONTAINER, because podman will not remove a container
 * that another shares a namespace with. One helper still there, a page open
 * now or one left by a hub that died, and the session's container would
 * stay, to refuse the session's next start its name. With no grace (`-t 0`):
 * this runs on the hub's event loop, and podman's default is ten seconds a
 * container. Podman reads the filter as a pattern, where the dot matches
 * anything, so what it lists is held to the prefix here.
 *
 * @param {import('../config.js').Config} cfg @param {string} name
 */
function removePortHelpers(cfg, name) {
  const prefix = portHelperPrefix(name);
  const listed = podman(cfg, ['ps', '-a', '--filter', `name=${prefix}`, '--format', '{{.Names}}']);
  const helpers = listed.stdout.split('\n').map((n) => n.trim()).filter((n) => n.startsWith(prefix));
  if (helpers.length) podman(cfg, ['rm', '-f', '-t', '0', ...helpers]);
}

/**
 * Remove a session's container, helpers first.
 *
 * `--depend` AS WELL, for the helper a dial started after the list above was
 * read: podman would refuse the session's container for it ("has dependent
 * containers"), and that refusal used to go unread. Podman's alone, as
 * `--userns=nomap` is: docker has no such option, and no helpers either,
 * since a box on docker does not contain its sessions (http.js uncontained).
 *
 * @param {import('../config.js').Config} cfg @param {string} name
 */
function removeSessionContainer(cfg, name) {
  const { container } = sandboxNames(name);
  removePortHelpers(cfg, name);
  const depend = path.basename(cfg.podmanBin) === 'docker' ? [] : ['--depend'];
  const r = podman(cfg, ['rm', '-f', ...depend, container]);
  if (r.status !== 0) log.warn(`sandbox: ${container} was not removed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
}

/**
 * Is the sandbox image actually built?
 *
 * Checked before anything else touches podman, because otherwise a missing
 * image first surfaces from the credential-seeding step — which then blames the
 * credentials file, and sends whoever is reading the error at the wrong
 * problem entirely.
 *
 * @param {import('../config.js').Config} cfg
 */
export function sandboxImageExists(cfg) {
  return exists(cfg, 'image', sessionImage(cfg));
}

/**
 * Get the sandbox image, building or pulling it if it is not there.
 *
 * Refusing to start a session over a missing image is refusing over something
 * we know exactly how to fix. The first session on a fresh box waits a few
 * minutes; every one after it is instant. FLEETWRIGHT_SANDBOX_AUTO_BUILD=0 turns
 * this off for a deployment that manages its images elsewhere.
 *
 * A `localhost/` image is ours and gets built from the Containerfile. Anything
 * else names a registry, so it gets pulled — building our Containerfile and
 * tagging it with somebody else's name would be a lie.
 *
 * ASYNC, because a build is minutes and a pull is a registry away; see
 * podmanAsync for what a synchronous minute costs the rest of the box.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {Promise<{ ok: boolean, built?: boolean, message?: string }>}
 */
export async function ensureSandboxImage(cfg, { refresh = false } = {}) {
  // `refresh` is what /update passes. Without it this returns on the first
  // line for the entire life of a box: the image was treated as a one-time
  // install, and it is a moving dependency — the session entrypoint, the
  // credential seeding, the trust flags all live inside it. Shipping a fix
  // there reached nobody until somebody pulled by hand, which is the same
  // shape as a deploy filter that names the wrong directory: true when
  // written, quietly false later.
  // ONE RESOLUTION FOR THE WHOLE FUNCTION. Reading the variant twice inside a
  // build could pull one tag and tag the result as the other, if somebody
  // changed it from a phone while the build was running.
  const image = sessionImage(cfg);
  if (refresh && !image.startsWith('localhost/')) {
    const pulled = await refreshSandboxImage(cfg);
    // A failed refresh is NOT fatal. The box has a working image; the network
    // is what failed. Falling through to the existence check leaves it running
    // on what it has rather than breaking an update over a registry hiccup.
    if (pulled.ok) return { ok: true, built: pulled.changed };
    log.warn(`sandbox: could not refresh ${image}: ${pulled.message}`);
  }
  if (sandboxImageExists(cfg)) return { ok: true, built: false };

  const manual =
    `Build it with:\n  podman build -t ${image} -f ${cfg.sandboxContainerfile} ` +
    `${path.dirname(cfg.sandboxContainerfile)}\n(or re-run install/install.sh)`;

  if (!cfg.sandboxAutoBuild) {
    return { ok: false, message: `the sandbox image ${image} is not built, and auto-build is off.\n${manual}` };
  }

  const isLocal = image.startsWith('localhost/');
  if (!isLocal) {
    log.info(`sandbox: pulling ${image}`);
    const pulled = await podmanAsync(cfg, ['pull', image]);
    if (pulled.status === 0) return { ok: true, built: true };
    return { ok: false, message: `could not pull ${image}: ${pulled.stderr.trim().slice(0, 300)}` };
  }

  if (!existsSync(cfg.sandboxContainerfile)) {
    return {
      ok: false,
      message: `the sandbox image ${image} is not built and ${cfg.sandboxContainerfile} does not exist.\n${manual}`,
    };
  }

  // This makes the session that asked for it wait, which is the point — it is
  // the difference between waiting once and being told to go and do it
  // yourself. It makes ONLY that session wait: the build runs off the event
  // loop, so the health frame, the API and every other session carry on.
  log.warn(`sandbox: ${image} is not built — building it now, this takes a few minutes`);
  const context = path.dirname(cfg.sandboxContainerfile);
  const built = await podmanAsync(
    cfg,
    // --build-arg, because a LOCAL build of the browser variant is the same
    // Containerfile with the conditional layer switched on. Without this a box
    // that builds rather than pulls would tag a minimal image `:web` and every
    // browser session on it would fail at `chromium: not found` — with the tag
    // saying it should have worked. The engines variants are the same again
    // with the engines' layer on (WITH_ENGINES), for the same reason: a
    // `:engines` built without it would have no Codex in it.
    ['build', '-t', image,
      ...(hasBrowser(variantOf(image)) ? ['--build-arg', 'WITH_CHROMIUM=1'] : []),
      ...(hasEngines(variantOf(image)) ? ['--build-arg', 'WITH_ENGINES=1'] : []),
      '-f', cfg.sandboxContainerfile, context],
    { timeout: BUILD_TIMEOUT_MS },
  );
  if (built.status === 0) {
    log.info(`sandbox: built ${image}`);
    return { ok: true, built: true };
  }
  // The last few lines of a build log are the ones that say what failed; the
  // rest is layers succeeding.
  const tail = String(built.stderr || built.stdout || '').trim().split('\n').slice(-6).join('\n');
  return { ok: false, message: `could not build ${image}:\n${tail}\n\n${manual}` };
}

/**
 * Does this session have a workspace volume yet?
 *
 * Asked before any file operation, because `run -v name:/work` CREATES the
 * volume when it is absent — so a read of a session that does not exist would
 * quietly make one, with a name the caller chose. See src/core/files.js.
 *
 * @param {import('../config.js').Config} cfg @param {string} name
 */
export function workspaceExists(cfg, name) {
  return exists(cfg, 'volume', sandboxNames(name).work);
}

/** @param {import('../config.js').Config} cfg @param {string} volume */
function volumeExists(cfg, volume) {
  return exists(cfg, 'volume', volume);
}

/**
 * Refresh the image on the way into a session — cheaply, and never in the way.
 *
 * OFF BY DEFAULT NOW (`sandboxRefreshMs` is 0 unless set). It stays because a
 * box that WANTS its image to track a tag on its own should be able to say so,
 * but the default is the deliberate one: a background re-pull changes what
 * sessions run with no changelog and no line a person looks at, which is the
 * silent drift the `updates` verb and the /update path exist to replace. When a
 * box does opt in, THE CONSTRAINTS ARE WHAT MAKE IT SAFE:
 *
 *  - **Stamped.** At most once per refreshEveryMs (whatever the box set), read
 *    off a file mtime. A pull per start would put a registry between a person
 *    and their session, and this project has already measured what a
 *    fifteen-second start feels like.
 *  - **Bounded.** The pull gets a short timeout. A slow registry delays a
 *    session by seconds, never by minutes, and a hung one delays it not at all.
 *  - **Never fatal.** Every failure path — no network, no podman, a timeout,
 *    an unwritable stamp — falls through to starting on the image already on
 *    disk. A box with a working image must never fail to start a session
 *    because a refresh could not happen.
 *  - **Only for a NEW volume.** The caller only asks when it is about to seed,
 *    because that is the moment the image's contents get baked into a session.
 *    A resume keeps its own, as it must.
 *
 * The stamp is touched even when the pull FAILS. Otherwise an unreachable
 * registry means every start retries, and a box offline for a day starts every
 * session slowly for a day.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {Promise<{ changed: boolean }>}
 */
export async function refreshSandboxImageIfStale(cfg) {
  const every = cfg.sandboxRefreshMs ?? 0;
  if (!every || String(sessionImage(cfg) || '').startsWith('localhost/')) return { changed: false };
  const stamp = path.join(cfg.stateDir, '.sandbox-image-checked');
  try {
    const age = Date.now() - statSync(stamp).mtimeMs;
    if (age < every) return { changed: false };
  } catch {
    // No stamp yet: this is the first start since install, which is exactly
    // when a check is most worth doing.
  }
  let changed = false;
  try {
    const r = await refreshSandboxImage(cfg, { timeout: 60_000 });
    changed = r.ok && r.changed;
    if (!r.ok) log.warn(`sandbox: image check failed, starting on the image already here: ${r.message}`);
  } catch (e) {
    log.warn(`sandbox: image check failed: ${/** @type {Error} */ (e).message}`);
  }
  try {
    mkdirSync(path.dirname(stamp), { recursive: true });
    writeFileSync(stamp, new Date().toISOString());
  } catch { /* unwritable state dir: check every start rather than never start */ }
  return { changed };
}

/**
 * Pull the sandbox image again, and say whether it actually moved.
 *
 * The digest before and after is the only honest way to answer "did anything
 * change": `podman pull` on an up-to-date image succeeds and prints almost
 * nothing, and parsing its output for "Already exists" would be reading
 * someone else's prose as an API.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<{ ok: boolean, changed: boolean, message?: string }>}
 */
export async function refreshSandboxImage(cfg, { timeout } = {}) {
  const digest = () => {
    const r = podman(cfg, ['image', 'inspect', '--format', '{{.Digest}}', sessionImage(cfg)]);
    return r.status === 0 ? String(r.stdout).trim() : null;
  };
  const before = digest();
  const pulled = await podmanAsync(cfg, ['pull', sessionImage(cfg)], { timeout });
  if (pulled.status !== 0) {
    return { ok: false, changed: false, message: pulled.stderr.trim().slice(0, 200) };
  }
  const after = digest();
  const changed = Boolean(after) && after !== before;
  if (changed) log.info(`sandbox: image updated (${(before || 'none').slice(0, 19)} → ${(after || '').slice(0, 19)})`);
  return { ok: true, changed };
}

/**
 * What image sessions run, and whether it drifts under this box.
 *
 * The gap this fills: the app and the OS both report what they have waiting, and
 * the one component that actually runs a session — its image — reported nothing.
 * A box on `…/fleetwright-session:latest` is on a tag whose bytes can change
 * under the same name, so the thing sessions run can change with no changelog
 * and, until now, no line anywhere a person looks. That is the C-5 rule turned
 * on its own updater: "up to date" is a claim, and a moving tag cannot make it.
 *
 * `mutable` is the honest signal: a registry tag resolves to different bytes
 * over its life, so an update following it can change what a session runs; a
 * digest-pinned ref (`…@sha256:…`) or a `localhost/` image built here cannot.
 * The digest is read LOCALLY — no network, no pull — so this is cheap enough to
 * compute on every `updates`; whether a newer one exists on the registry is a
 * separate, heavier question and deliberately not asked here.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {{ image: string|null, variant: string|null, mutable: boolean, pinned: boolean, digest: string|null }}
 */
export function sandboxImageStatus(cfg) {
  /** @type {string|null} */
  let image = null;
  let pinned = false;
  try {
    image = sessionImage(cfg);
    pinned = pinnedByEnv(cfg);
  } catch {
    /* an incompletely configured box — falls through to the cannot-tell shape */
  }
  if (!image || typeof image !== 'string') {
    // C-5: null is cannot-tell, never "nothing". A box with no image configured
    // is not a box running a pinned one.
    return { image: null, variant: null, mutable: false, pinned, digest: null };
  }
  const pinnedToDigest = /@sha256:[0-9a-f]{64}$/i.test(image);
  const isLocal = image.startsWith('localhost/');
  // Mutable exactly when the ref can resolve to different bytes over its life: a
  // remote tag not pinned to a digest. That is the one shape whose contents an
  // update can change without the name changing.
  const mutable = !pinnedToDigest && !isLocal;
  let digest = null;
  const r = podman(cfg, ['image', 'inspect', '--format', '{{.Digest}}', image]);
  if (r.status === 0) {
    const d = String(r.stdout).trim().replace(/^sha256:/, '');
    digest = d ? d.slice(0, 12) : null;
  }
  return { image, variant: variantOf(image), mutable, pinned, digest };
}

/**
 * Can this box actually start a session right now?
 *
 * The honest health signal for commit-confirm — and the one the mount-proc
 * outage would have failed. "The sidecar reached the coordinator" says the box
 * is online; it says nothing about whether a session can run, and that outage
 * was exactly a box that was online with every session dead at `mount proc`. So
 * this runs the smallest real thing: a throwaway container that mounts its own
 * /proc and exits. If that works, a session can start.
 *
 * `--network=none` and `true` keep it to seconds and touch nothing — no image
 * pull (the image is already here or the box could not run sessions anyway), no
 * network, no state. A cheap, definitive answer.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function canStartSession(cfg, { timeout = 30_000 } = {}) {
  try {
    const r = await podmanAsync(cfg, ['run', '--rm', '--network=none', sessionImage(cfg), 'true'], { timeout });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Make sure a session's volumes exist, and that the conversation volume has
 * credentials in it.
 *
 * The seeding is the part that is easy to miss: a fresh `claude-<name>` volume
 * is empty, so the session inside would come up unauthenticated and sit at a
 * login prompt nobody is there to answer — the exact silent hang this whole
 * tool exists to prevent. So on first creation we copy the host's
 * `.credentials.json` in, and nothing else: `projects/` stays empty on purpose,
 * because a per-session conversation history is the point of the volume.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * @param {string|null} [actor]
 * @param {{ account?: string|null, createdBy?: string|null, claude?: boolean|'seed' }} [opts]  what the
 *   registry already knows about this session, when it is a resume: the Claude
 *   account its volume holds, and the actor who started it. See
 *   refreshSeededCredentials for why both are needed and why neither is the
 *   actor pressing resume. `claude` is false for a session whose engine is
 *   not Claude Code (docs/engines.md): it needs no Claude sign-in, and a
 *   member who keeps none must not be refused for it. `'seed'` is the other
 *   way round: an engine handed on to Claude Code, in a volume that was
 *   never given a sign-in, is given one now or refused.
 * @returns {Promise<{ ok: boolean, message?: string, account?: string|null }>}
 */
export async function ensureSandboxVolumes(cfg, name, actor = null, { account: recorded = null, createdBy = null, claude: wantsClaude = true } = {}) {
  if (!podmanAvailable(cfg)) {
    return { ok: false, message: `${cfg.podmanBin} is not installed, but FLEETWRIGHT_SANDBOX is on` };
  }
  // Only when a volume is missing — that is when the image's contents get
  // baked into a session. A resume finds both volumes present, skips this
  // entirely, and keeps the image it began with.
  const { claude: claudeVol, work: workVol } = sandboxNames(name);
  const creating = !volumeExists(cfg, claudeVol) || !volumeExists(cfg, workVol);
  if (creating) await refreshSandboxImageIfStale(cfg);

  const image = await ensureSandboxImage(cfg);
  if (!image.ok) return { ok: false, message: image.message };

  const { claude, work } = sandboxNames(name);
  // null = the volumes already existed and nothing identified whose account
  // they hold, so they keep what they have.
  let account = null;
  let fresh = false;

  for (const volume of [claude, work]) {
    if (volumeExists(cfg, volume)) {
      // A volume from before sessions had their own namespace is owned by the
      // service uid, which a nomap container does not map. Brought across
      // once, here, rather than left for the first resume that comes up
      // unable to read its own workspace.
      adoptVolumeOwnership(cfg, volume);
      continue;
    }
    const created = podman(cfg, ['volume', 'create', volume]);
    if (created.status !== 0) {
      return { ok: false, message: `could not create volume ${volume}: ${created.stderr.trim().slice(0, 200)}` };
    }
    log.info(`sandbox: created volume ${volume}`);

    if (volume !== claude) continue;
    if (wantsClaude !== false) {
      const seeded = seedCredentials(cfg, claude, pickCredentialSource(cfg, actor), actor);
      if (!seeded.ok) return seeded;
      account = seeded.account ?? 'shared';
    }
    // AFTER the credential and never instead of it: this one cannot refuse a
    // start, so it must not run before the thing that can.
    seedHouseRules(cfg, claude);
    fresh = true;
  }
  // A RESUME REFRESHES THE CREDENTIAL IT ALREADY HAS. This used to be the one
  // line of the file that was confidently wrong: "a resume never re-seeds,
  // which is what keeps a session on the account it began with." The account
  // is what had to be kept. The BYTES were never the account, and keeping them
  // is what made a week-old session come back logged out while a new one on
  // the same box worked — the difference being only that the new one got a
  // snapshot taken today.
  //
  // An OAuth access token has hours on it and a refresh token gets rotated
  // when the host renews. A copy taken on Tuesday is therefore not a
  // credential by Thursday; it is a receipt for one.
  //
  // So the account is pinned and the credential is not: same person, current
  // token. Failure here is NOT fatal — a session that resumes with the
  // credential it had is exactly the old behaviour, and refusing to resume
  // because a refresh could not happen would be a worse bug than the one this
  // fixes.
  if (!fresh && wantsClaude === 'seed') {
    const seeded = seedCredentials(cfg, claude, pickCredentialSource(cfg, createdBy ?? actor), createdBy ?? actor);
    if (!seeded.ok) return seeded;
    account = seeded.account ?? 'shared';
  } else if (!fresh && wantsClaude) {
    const again = refreshSeededCredentials(cfg, name, { account: recorded, actor: createdBy ?? actor });
    if (again.account) account = again.account;
  }
  return { ok: true, account };
}

/**
 * Put today's credential into a volume that already exists, for the account
 * that volume already belongs to.
 *
 * WHOSE, in three cases and three answers — the same discipline `rowForActor`
 * uses, and for the same reason:
 *
 *   the record says      → that account, whatever the actor is. A session
 *                          resumed by somebody else keeps the account it began
 *                          with; that invariant is real and this preserves it.
 *   the record is silent → ask the VOLUME. `.oauth-account.json` is seeded
 *                          beside the credential and carries the email, so the
 *                          volume can identify itself without a record.
 *   neither answers      → do nothing. Guessing here would silently move a
 *                          session onto a different Claude account mid-flight,
 *                          which is worse than the staleness being fixed.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * The provider tokens — GitHub, Cloudflare — follow a SEPARATE key, and the
 * separation is deliberate rather than an oversight. A person with no linked
 * Claude account runs on the shared one but still gets their own GitHub token,
 * so "whose Claude account" does not answer "whose GitHub token". The second
 * question is answered by the actor who STARTED the session, off the registry
 * record — never by the actor pressing resume, or a colleague resuming
 * somebody else's work would quietly lend it their repositories.
 *
 * @param {{ account?: string|null, actor?: string|null }} [opts]  `actor` is
 *   the session's original creator, for the provider tokens.
 * @returns {{ refreshed: boolean, account: string|null, why?: string }}
 */
export function refreshSeededCredentials(cfg, name, { account = null, actor = null } = {}) {
  const { claude } = sandboxNames(name);
  const owner = account ?? volumeClaim(cfg, claude, actor);
  if (!owner) {
    log.info(`sandbox: ${claude} does not say whose account it holds; leaving its credential alone`);
    return { refreshed: false, account: null, why: 'unknown account' };
  }
  const picked = credentialSourceForAccount(cfg, owner);
  if (!picked?.source && picked?.tokenFile) {
    // A VAULT TOKEN has no state to read and nothing to renew here: today's
    // copy is whatever the vault gave this box on its last pass.
    const seeded = seedCredentials(cfg, claude, picked, actor);
    return seeded.ok ? { refreshed: true, account: picked.account } : { refreshed: false, account: owner, why: seeded.message };
  }
  if (!picked?.source) {
    // The account was unlinked since this session started. Saying so beats
    // seeding somebody else's credential, and beats silence.
    log.warn(`sandbox: ${owner} has no credential on this box any more; ${claude} keeps the one it has`);
    return { refreshed: false, account: owner, why: 'no credential for that account' };
  }
  const state = readCredentialState(/** @type {string} */ (picked.source));
  if (state.state === 'expired') {
    log.warn(`sandbox: ${owner}'s credential on this box is itself expired; ${claude} would gain nothing`);
    return { refreshed: false, account: owner, why: 'the host credential is expired too' };
  }
  const seeded = seedCredentials(cfg, claude, picked, actor);
  if (!seeded.ok) {
    log.warn(`sandbox: could not refresh ${claude}: ${seeded.message}`);
    return { refreshed: false, account: owner, why: seeded.message };
  }
  // The RESOLVED account, not the recorded one. A volume recorded as `shared`
  // resolves to the person the box credential was adopted as, and reporting the
  // old word would write it straight back onto the registry record — keeping a
  // name alive for something that no longer exists.
  return { refreshed: true, account: picked.account };
}

/**
 * Which credential file belongs to a named account.
 *
 * Deliberately keyed on the ACCOUNT rather than on an actor: a refresh has to
 * reproduce a decision made at volume-creation time, possibly by a different
 * person, and re-running the actor rule would answer a different question.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} account  an email, or "shared"
 * @returns {{ source: string|null, tokenFile?: string, accountMeta: string|null, account: string }|null}
 */
export function credentialSourceForAccount(cfg, account) {
  // `shared` is what volumes created before docs/one-account-per-person.md
  // recorded, and those sessions are still running. The migration adopts the
  // box credential into a named row, so the honest answer for an old volume is
  // the account that adoption produced — resolved through the operator, which
  // is the same person.
  const operator = operatorAccount(cfg).email;
  const email = account === 'shared' ? operator : normaliseEmail(account);
  if (!email) return null;
  // A PERSON'S ACCOUNT IS THEIR VAULT'S, as a start's is (pickCredentialSource),
  // so a resume comes back on today's copy of what they keep there. On a
  // vault box that includes the operator's.
  if (vaultBox(cfg)) return vaultClaudeSource(cfg, email);
  // OFF ONE, THE OPERATOR'S LINKED ACCOUNT, which is what their session
  // started on. This read the vault for every account once fleet people's
  // logins moved there, and a box that stands alone has no vault: so every
  // local session's resume found no credential and kept the one it had until
  // that ran out. Nobody else's: a fleet person's session runs on their vault
  // and on nothing linked here.
  if (email !== operator) return null;
  const store = new Accounts(cfg.stateDir);
  const linked = store.credentialPathFor(email);
  return linked ? { source: linked, accountMeta: store.accountMetaPathFor(email), account: email } : null;
}

/**
 * The volume's word on whose account it holds, taken only where it cannot move
 * the session onto somebody else's.
 *
 * The volume is the session's own: its conversation volume is mounted
 * read-write as /root/.claude, so .oauth-account.json says whatever the session
 * last wrote there. A record with no account (one written before the field
 * existed) took that file's word, so a member's session that named another
 * linked person came back on that person's Claude credential at its next resume
 * (eighth audit). When a fleet person started the session, a volume naming a
 * DIFFERENT linked person is cannot-tell, which keeps the credential it has.
 * Naming the shared credential is not moving anywhere: every session from
 * before one-account-per-person ran on it.
 *
 * A SESSION STARTED ON THE BOX ITSELF is held to the operator the same way:
 * on a vault box every account is a vault's, and a volume that named some
 * other person who approved this box would otherwise come back on their
 * vault's login, for a session they never started.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} volume
 * @param {string|null} actor  the session's creator
 * @returns {string|null}
 */
function volumeClaim(cfg, volume, actor) {
  const claimed = volumeAccount(cfg, volume);
  if (!claimed || claimed === 'shared') return claimed;
  const creator = emailFromActor(actor ?? undefined);
  if (creator) return claimed.toLowerCase() === creator.toLowerCase() ? claimed : null;
  if (rowForActor(actor) !== HOST_ROW) return claimed;
  const operator = operatorAccount(cfg).email;
  return operator && claimed.toLowerCase() === operator ? claimed : null;
}

/**
 * The email a conversation volume was seeded for, read out of the volume.
 *
 * The volume can identify itself because `.oauth-account.json` is seeded
 * beside the credential — so this works for sessions that predate the account
 * field on the registry record, which is most of the ones anybody has running
 * when this ships.
 *
 * Returns the email the volume names, and null when it names none or the
 * read fails at all: cannot-tell, never shared.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} volume
 * @returns {string|null}
 */
export function volumeAccount(cfg, volume) {
  const r = podman(cfg, [
    'run', '--rm', ...usernsArgs(cfg), '-v', `${volume}:/dest:ro`, '--network', 'none', sessionImage(cfg),
    'sh', '-c', 'cat /dest/.oauth-account.json 2>/dev/null || true',
  ]);
  if (r.status !== 0) return null;
  const text = String(r.stdout).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    const email = parsed?.emailAddress ?? parsed?.email_address;
    if (typeof email !== 'string' || !email) return null;
    // THE PERSON IT NAMES, and never "shared" for somebody this box holds
    // nothing for. It used to be "shared" for any email not linked here, which
    // was the box's own credential's name; with a person's login coming from
    // their vault alone, a person whose vault had stopped giving this box
    // theirs would have been read as "shared" and handed the box operator's.
    // Named, a resume asks their vault and keeps what it has when that says
    // nothing (refreshSeededCredentials).
    return email;
  } catch {
    return null;
  }
}

/**
 * Give a fresh conversation volume this box's house rules, if it has any.
 *
 * NEVER FAILS A START. Credentials are load-bearing — a session without one
 * comes up at a login prompt nobody is there to answer, so seedCredentials
 * refuses. Rules are not: a session without them does the same work slightly
 * differently. So everything here warns and carries on, and the warning is the
 * point, because "you wrote rules and they are being ignored" is the failure
 * mode worth catching.
 *
 * THE CONTENT GOES ON STDIN, not into the argument list and not through a
 * mount. Not through the argument list for the reason this whole file is
 * careful about: text a person wrote must never be parsed as shell. Not
 * through a mount because the size was checked in this process a moment ago,
 * and a mount would copy whatever the file says NOW — a gap that only matters
 * on a box where somebody is editing the file as sessions start, which is
 * exactly the box where somebody is editing the file.
 *
 * ON CREATION ONLY, like the credential and for a firmer reason: a session's
 * standing instructions must not change under it. Edit the file and the next
 * session gets it; the one already running keeps what it began with, which is
 * the property that makes a running session something you can reason about.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} volume
 * @returns {{ seeded: boolean, chars: number }}
 */
function seedHouseRules(cfg, volume) {
  const rules = readHouseRules(cfg);
  if (!rules) return { seeded: false, chars: 0 };
  if (!rules.ok || !rules.text) {
    log.warn(`sandbox: no house rules for ${volume} — ${rules.why}`);
    return { seeded: false, chars: rules.chars };
  }

  const r = podman(
    cfg,
    ['run', '--rm', '-i', ...usernsArgs(cfg), '-v', `${volume}:/dest`, '--network', 'none', sessionImage(cfg),
      'sh', '-c', 'cat > /dest/CLAUDE.md && chmod 644 /dest/CLAUDE.md'],
    { input: rules.text },
  );
  if (r.status !== 0) {
    log.warn(`sandbox: could not write house rules into ${volume}: ${r.stderr.trim().slice(0, 200)}`);
    return { seeded: false, chars: rules.chars };
  }
  log.info(`sandbox: gave ${volume} ${rules.chars} characters of house rules`);
  return { seeded: true, chars: rules.chars };
}

/**
 * Why a session cannot start: nobody's account was found.
 *
 * REFUSED, NOT SKIPPED. Seeding used to return ok — "deliberately disabled" —
 * because the only way to get here was an operator emptying the config. Now it
 * means nobody's account was found, and starting anyway produces a session
 * that comes up at a login prompt with nobody there to answer it, which is the
 * exact silent hang this whole tool exists to prevent.
 *
 * The refusal carries WHY, because every version of it is a thing one person
 * can fix in one step: link an account, or name which of several is the
 * operator. Shared by the sandbox and the direct path (direct-config.js), so
 * the two say the same thing.
 *
 * @param {import('../config.js').Config} cfg
 * @param {{ why?: string }} picked
 */
export function noAccountRefusal(cfg, picked) {
  return (
    `No Claude account to give this session on ${cfg.hostname}: ${picked.why ?? 'none is linked on this box'}.\n`
    // NAMES THE MACHINE: a person's login is kept once, in their vault, and a
    // machine has it only once they approve that machine. Keeping one is
    // half of the remedy and approving this box is the other, and saying
    // which box is what makes the second half something they can do.
    + `Keep your Claude login under You › Credentials in the app, and approve ${cfg.hostname} from its page.`
  );
}

/**
 * Copy a Claude credential into a conversation volume.
 *
 * Done with a throwaway container rather than by writing into the volume's
 * host path directly: under rootless podman that path is inside a user
 * namespace, and the uid mapping is exactly the thing we must not hand-roll.
 *
 * WHOSE credential is decided by the caller and handed in, not worked out
 * here. There are two callers with two different questions — a fresh start
 * asks "whose is this actor's" and a resume asks "whose was this volume's" —
 * and a function that answered both would have to guess which one it was being
 * asked, which is how a resume ends up on a different account.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} volume
 * @param {{ source: string|null, tokenFile?: string, accountMeta?: string|null, account: string, why?: string }} picked
 * @param {string|null} [actor]  for the provider tokens, which key on the
 *   person rather than on the Claude account — see pickSecretsFile.
 * @returns {{ ok: boolean, message?: string, account?: string }}
 */
function seedCredentials(cfg, volume, picked, actor = null) {
  const source = picked.source;
  if (!source && picked.tokenFile) return seedVaultToken(cfg, volume, picked);
  if (!source) return { ok: false, message: noAccountRefusal(cfg, picked) };
  // The identity rides with the credential when there is one. The entrypoint
  // merges .oauth-account.json into the container's /root/.claude.json on
  // every start — the newer CLI reads logged-in-ness off the PAIR, and a
  // credential without its oauthAccount is a login that fails while every
  // file involved is genuine.
  //
  // READ HERE, WRITTEN OVER STDIN — not bind-mounted. The host's credential is
  // a 0600 file owned by the service user, and under --userns=nomap that is a
  // uid the container does not map, so a `cp` inside could not open it. This
  // process can, so it reads the bytes and hands them to the container the
  // same way the house rules travel: on stdin, where nothing parses them as a
  // command line and `ps` never shows them. See seedScript for the shape.
  /** @type {Array<{ name: string, data: Buffer }>} */
  const files = [];
  try {
    files.push({ name: '.credentials.json', data: readFileSync(source) });
    if (picked.accountMeta) files.push({ name: '.oauth-account.json', data: readFileSync(picked.accountMeta) });
  } catch (e) {
    return { ok: false, message: `could not read the credential to seed into ${volume}: ${/** @type {Error} */ (e).message}` };
  }
  // The other credentials — GitHub, Cloudflare, whatever gets added — ARE NOT
  // SEEDED ANY MORE. They used to be copied in as `.secrets.env` and exported
  // by the entrypoint, which froze them at start: a rotated token reached the
  // next session and could not reach into a running one.
  //
  // The session asks the broker instead, over the socket it already has. See
  // credential-broker.js. Nothing about the Claude credential changes — that
  // one is read by a CLI we do not control, from a path it expects, so it is
  // still a file in the volume.
  // THE TOKEN GOES, when a sign-in is seeded: the entrypoint prefers the
  // credentials file, and a token left beside it is a second credential for
  // nobody to have.
  const r = podman(
    cfg,
    ['run', '--rm', '-i', ...usernsArgs(cfg), '-v', `${volume}:/dest`, '--network', 'none', sessionImage(cfg), 'sh'],
    { input: seedScript(files, ['.claude-token']) },
  );
  if (r.status !== 0) {
    return {
      ok: false,
      message: `could not seed credentials into ${volume}: ${r.stderr.trim().slice(0, 200)}`,
    };
  }
  log.info(`sandbox: seeded ${picked.account} credentials into ${volume}`);
  return { ok: true, account: picked.account };
}

/**
 * A Claude token from the person's vault, written into the volume as
 * `.claude-token` for the entrypoint to export as CLAUDE_CODE_OAUTH_TOKEN when
 * there is no `.credentials.json` beside it. Over stdin like every other
 * seeded file, so it never reaches a command line.
 *
 * @param {import('../config.js').Config} cfg @param {string} volume
 * @param {{ tokenFile?: string|null, account: string }} picked
 */
function seedVaultToken(cfg, volume, picked) {
  /** @type {Buffer} */
  let data;
  try {
    data = readFileSync(/** @type {string} */ (picked.tokenFile));
  } catch (e) {
    return { ok: false, message: `could not read the vault's Claude login to seed into ${volume}: ${/** @type {Error} */ (e).message}` };
  }
  const r = podman(
    cfg,
    ['run', '--rm', '-i', ...usernsArgs(cfg), '-v', `${volume}:/dest`, '--network', 'none', sessionImage(cfg), 'sh'],
    // THE CREDENTIALS FILE GOES: the entrypoint takes it over the token, so
    // one left from a sign-in the person has since replaced with a token, or
    // from a link on this box, would go on winning.
    { input: seedScript([{ name: '.claude-token', data }], ['.credentials.json']) },
  );
  if (r.status !== 0) return { ok: false, message: `could not seed the vault's Claude login into ${volume}: ${r.stderr.trim().slice(0, 200)}` };
  log.info(`sandbox: seeded ${picked.account}'s Claude login from their vault into ${volume}`);
  return { ok: true, account: picked.account };
}

/**
 * The shell that writes seeded files into a volume, read by `sh` from stdin.
 *
 * Each file is base64 on the way in, which keeps the script a fixed shape no
 * matter what the JSON contains: the only characters between the quotes are
 * from the base64 alphabet, so there is nothing a credential could say that
 * ends the quote early. `umask 077` before the first write and an explicit
 * `chmod 600` after it, so the file is never readable at any point of its
 * existence rather than only at the end.
 *
 * WRITTEN BESIDE AND RENAMED IN, never truncated in place, because this runs
 * against the volume of a session that is still going: the vault's renewed
 * login is put in while Claude Code is reading it. Claude Code reads its
 * credentials file again whenever it changes, and one that read the file
 * between `>` emptying it and the write filling it answered that turn with
 * "Not logged in · Please run /login" — measured on 2.1.306 against a
 * loopback stand-in, not supposed. A rename is one step for a reader: the
 * old file or the new one, never neither. The other kind of login is removed
 * after the new one is in place, for the same reason.
 *
 * Exported for the test that pins that property, because the container that
 * would prove it does not run in CI.
 *
 * @param {Array<{ name: string, data: Buffer }>} files  basenames under /dest
 * @param {string[]} [remove]  basenames under /dest to delete once the files are in
 */
export function seedScript(files, remove = []) {
  const lines = ['set -e', 'umask 077'];
  const seedable = (/** @type {string} */ name) => {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error(`not a seedable name: ${name}`);
    return name;
  };
  for (const { name, data } of files) {
    const dest = `/dest/${seedable(name)}`;
    lines.push(`printf '%s' '${data.toString('base64')}' | base64 -d > '${dest}.seed'`);
    lines.push(`chmod 600 '${dest}.seed'`);
    lines.push(`mv -f '${dest}.seed' '${dest}'`);
  }
  for (const name of remove) lines.push(`rm -f '/dest/${seedable(name)}'`);
  return `${lines.join('\n')}\n`;
}

/**
 * Bring a volume written under the host user namespace into the session one.
 *
 * Before sessions had their own namespace, every file in a volume was owned by
 * the service uid on the host. Under `nomap` that is the one uid a session
 * does not map, so a resumed session would find its own workspace and
 * credential owned by nobody it can be. Podman only chowns a volume on FIRST
 * use, so this is not something a restart fixes on its own.
 *
 * `podman unshare` runs in the rootless namespace every container is built
 * from: the service uid appears there as 0 and the first subordinate uid as 1,
 * which is the uid container root becomes under `nomap`. So a mount point
 * that stats as 0 is a volume from before, and `chown -R 1:1` is the move.
 * A mount point that already stats as anything else is left exactly alone:
 * guessing at ownership is how a workspace gets handed to the wrong uid.
 *
 * NEVER FAILS A START. A volume this could not read or move is the volume the
 * session had yesterday; refusing to resume it would be a worse outcome than
 * the unreadable workspace this exists to prevent, and the warning says which
 * volume and why.
 *
 * NOT YET MEASURED ON HARDWARE. The 0/1 mapping is podman's documented
 * arrangement for `unshare` and `nomap`; the test that closes the loop is a
 * session reading /proc/self/uid_map, which docs/security.md G4 names.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} volume
 * @returns {{ adopted: boolean, why?: string }}
 */
export function adoptVolumeOwnership(cfg, volume) {
  if (cfg.sandboxUserns !== 'nomap') return { adopted: false, why: 'sessions run in the host namespace' };
  const mp = podman(cfg, ['volume', 'inspect', '--format', '{{.Mountpoint}}', volume]);
  const mountpoint = mp.status === 0 ? mp.stdout.trim() : '';
  if (!mountpoint) return { adopted: false, why: 'no mountpoint' };
  const owner = podman(cfg, ['unshare', 'stat', '-c', '%u', mountpoint]);
  if (owner.status !== 0) {
    log.warn(`sandbox: could not read who owns ${volume}: ${owner.stderr.trim().slice(0, 200)}`);
    return { adopted: false, why: 'could not stat the volume' };
  }
  if (owner.stdout.trim() !== '0') return { adopted: false, why: 'already in the session namespace' };
  const moved = podman(cfg, ['unshare', 'chown', '-R', '1:1', mountpoint]);
  if (moved.status !== 0) {
    log.warn(`sandbox: ${volume} is owned by the service user and could not be moved into the session namespace: ${moved.stderr.trim().slice(0, 200)}`);
    return { adopted: false, why: 'chown failed' };
  }
  log.info(`sandbox: moved ${volume} into the session user namespace (it predates --userns=nomap)`);
  return { adopted: true };
}

/**
 * Which credential file a session gets, and whose it is.
 *
 * Exported for tests: the selection is the whole feature and podman is not.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string|null} actor
 * @returns {{ source: string|null, tokenFile?: string, accountMeta?: string|null, account: string, why?: string }}
 *   `tokenFile` is set instead of `source` when the person's vault gave this
 *   box a Claude token and nothing is linked here (vault-store.js)
 *   `why` is present only when `source` is null, and is written to be shown to
 *   a person: it is the difference between "this session cannot start" and
 *   "this session cannot start because you have not linked an account".
 */
export function pickCredentialSource(cfg, actor) {
  const email = emailFromActor(actor);
  const store = new Accounts(cfg.stateDir);
  if (email) {
    // THEIR VAULT'S CLAUDE LOGIN AND NOTHING ELSE: the sign-in or token they
    // keep once, given to this box because they approved it (vault-store.js).
    // A Claude account linked on this box used to come first, and was the
    // second copy of the person's login that the vault exists to end: renewed
    // on this box's clock, and made from this box's page. What is linked
    // here now is the box operator's, for the box's own command line.
    const fromVault = vaultClaudeSource(cfg, email);
    if (fromVault) return fromVault;
    // NO FALLBACK TO THE BOX ANY MORE. This used to return the machine's own
    // account here, on the grounds that a shared org plan is a licence somebody
    // chose to share. True of an org and false of a guest — and the standing
    // rule for guests is that they bring their own everything, which was a
    // policy nobody could see being applied. Now it is structural.
    return { source: null, accountMeta: null, account: email, why: `${email} keeps no Claude login in their vault that this box was given` };
  }
  // An actor with no email is somebody operating the box: Telegram, the CLI,
  // the local web UI. They run as a PERSON now rather than as the machine —
  // see operatorAccount and docs/one-account-per-person.md.
  const operator = operatorAccount(cfg);
  if (!operator.email) return { source: null, accountMeta: null, account: 'nobody', why: operator.why };
  // ON A VAULT BOX, THE OPERATOR'S VAULT AND NOTHING LINKED HERE, by the rule
  // a fleet person's session follows above: the operator is one of the
  // people who approved this box (vault-store.js, "A VAULT BOX").
  if (vaultBox(cfg)) {
    return vaultClaudeSource(cfg, operator.email) ?? {
      source: null,
      accountMeta: null,
      account: operator.email,
      why: `${operator.email}’s vault gives this box no Claude login — keep one under You › Credentials in the app or on the vault page in a browser`,
    };
  }
  return {
    source: store.credentialPathFor(operator.email),
    accountMeta: store.accountMetaPathFor(operator.email),
    account: operator.email,
  };
}

/**
 * Which connected tokens a session gets — GitHub, Cloudflare, and whatever
 * else is in the catalogue.
 *
 * An actor with a verified email gets THEIR tokens or none — "the guests will
 * be bringing their own GitHub, Cloudflare, Claude creds, no shared creds to
 * them." The box's own row is for actors that have no email — the CLI,
 * Telegram, the web UI, all of which are somebody operating the box itself.
 *
 * This used to be described here as differing from the Claude credential, which
 * fell back to the box's shared account. It no longer does: there is no box
 * account (docs/one-account-per-person.md), so all three providers now follow
 * the rule this function always had.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string|null} actor
 * @returns {string|null}
 */
export function pickSecretsFile(cfg, actor) {
  // rowForActor, not emailFromActor: this used to read `emailFromActor(actor)`
  // and hand `null` straight to the store, where null MEANT THE BOX'S SHARED
  // ROW. So a fleet actor that failed to parse did not fail — it silently
  // selected the row every session on the machine reads. Now the three cases
  // are three answers, and the unparseable one is a refusal.
  const row = rowForActor(actor);
  if (row === null) return null;
  const file = new Connections(cfg.stateDir).envPathFor(row);
  return file && existsSync(file) ? file : null;
}

/**
 * Extract the shared account's identity into a seedable file, refreshed on
 * every call so a re-login on the box propagates to the next session.
 *
 * @param {import('../config.js').Config} cfg
 * @returns {string|null}
 */
export function sharedAccountMetaFile(cfg) {
  try {
    if (!cfg.sandboxCredentialsFile) return null;
    const home = path.dirname(path.dirname(cfg.sandboxCredentialsFile));
    const meta = extractOauthAccount(readFileSync(path.join(home, '.claude.json'), 'utf8'));
    if (!meta) return null;
    const dir = path.join(cfg.stateDir, 'accounts');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, '.shared.account.json');
    writeFileSync(file, meta, { mode: 0o600 });
    return file;
  } catch {
    return null; // no state file, unreadable, no oauthAccount — all mean "seed without it"
  }
}

/**
 * Delete a session's volumes. This is what makes /forget mean what it says:
 * it already meant "no longer resumable", and without this the conversation and
 * the workspace both survive on disk indefinitely.
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 * @returns {{ removed: string[], failed: Array<{volume: string, why: string}> }}
 */
export function removeSandboxVolumes(cfg, name) {
  const { claude, work, checkpoint } = sandboxNames(name);
  /** @type {string[]} */ const removed = [];
  /** @type {Array<{volume: string, why: string}>} */ const failed = [];

  for (const volume of [claude, work, checkpoint]) {
    if (!volumeExists(cfg, volume)) continue;
    // -f because the container may still be shutting down; the session was
    // killed a moment ago and podman's cleanup is asynchronous.
    const r = podman(cfg, ['volume', 'rm', '-f', volume]);
    if (r.status === 0) {
      removed.push(volume);
      log.info(`sandbox: removed volume ${volume}`);
    } else {
      failed.push({ volume, why: r.stderr.trim().slice(0, 200) });
      log.warn(`sandbox: could not remove ${volume}: ${r.stderr.trim().slice(0, 200)}`);
    }
  }
  return { removed, failed };
}

/** At most this much of what a dead session printed is kept, from the end. */
const LAST_OUTPUT_MAX = 64 * 1024;

/**
 * Where what a sandboxed session printed is kept once its container is gone.
 *
 * @param {{ stateDir: string }} cfg @param {string} name
 */
export function lastOutputPath(cfg, name) {
  return path.join(cfg.stateDir, 'session-output', `${name}.log`);
}

/**
 * Take a session's container away and keep what it printed.
 *
 * A session's container used to run with `--rm`, so a session that died at
 * startup took its output with it: the pane closed, the container was gone,
 * and "session exited during startup" was all anyone could be told. That was
 * cc-trusty-egret on vnic-runner-oci, resumed a dozen times with no reason
 * given. So the container now outlives its exit until this runs: the startup
 * check reads `podman logs` while it is there, and this keeps the end of it,
 * with the exit status, before removing the container.
 *
 * @param {import('../config.js').Config} cfg @param {string} name
 * @returns {boolean} whether there was a container to take away
 */
export function retireSandboxContainer(cfg, name) {
  const { container } = sandboxNames(name);
  if (!exists(cfg, 'container', container)) return false;
  const printed = podman(cfg, ['logs', '--tail', '400', container]);
  const status = podman(cfg, ['inspect', '-f', '{{.State.ExitCode}}', container]).stdout.trim();
  // A TTY's line endings, as `-it` makes every line: kept as plain lines.
  const text = `${printed.stdout}${printed.stderr}`.replace(/\r/g, '').slice(-LAST_OUTPUT_MAX).trim();
  if (printed.status === 0 && text) {
    try {
      const file = lastOutputPath(cfg, name);
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${/^\d+$/.test(status) ? `It exited with status ${status}.\n` : ''}${text}\n`, { mode: 0o600 });
    } catch (e) {
      log.warn(`sandbox: could not keep what ${name} printed: ${/** @type {Error} */ (e).message}`);
    }
  }
  removeSessionContainer(cfg, name);
  return true;
}

/**
 * What a session printed before its container was taken away, or null.
 *
 * @param {{ stateDir: string }} cfg @param {string} name
 */
export function readLastOutput(cfg, name) {
  try {
    return readFileSync(lastOutputPath(cfg, name), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Forget what a session printed last: its next life prints its own, and a
 * purged session leaves nothing behind.
 *
 * @param {{ stateDir: string }} cfg @param {string} name
 */
export function forgetLastOutput(cfg, name) {
  rmSync(lastOutputPath(cfg, name), { force: true });
}

/**
 * Stop a session's container directly.
 *
 * Killing the tmux session kills the pane process, which is podman, and the
 * container exits; it is removed here, because it runs without `--rm` so a
 * session that dies on its own keeps its output (retireSandboxContainer).
 * Also the path for a container that outlived its pane. A helper still
 * reaching one of its ports goes first (removeSessionContainer).
 *
 * @param {import('../config.js').Config} cfg
 * @param {string} name
 */
export function stopSandboxContainer(cfg, name) {
  const { container } = sandboxNames(name);
  if (!exists(cfg, 'container', container)) return false;
  removeSessionContainer(cfg, name);
  return true;
}
