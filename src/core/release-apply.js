// Fetching a release and swapping to it.
//
// The judgement lives in release.js and is tested without a network. This is
// the part that touches the world, kept deliberately thin and in one order that
// does not change:
//
//   1. ask the manifest, and decide (protocol, version)
//   2. download
//   3. VERIFY THE DIGEST — before anything is unpacked, not after
//   4. unpack into a staging directory nobody is running
//   5. RUN IT ONCE. A tree that cannot print its own help is not one to point
//      a service at, and this is the last moment where finding that out is free
//   6. move the symlink
//   7. prune, keeping the one before
//
// Every step before 6 is reversible by doing nothing. That is the property to
// preserve when editing this: a failure at 1-5 leaves a box exactly as it was,
// and a failure after 6 leaves the previous release on disk to point back at.
//
// WHAT THE DIGEST DOES AND DOES NOT PROVE. It proves the bytes are the bytes
// the manifest named — corruption, a truncated download, a cache serving
// something stale. It does not prove the manifest itself is honest: it is
// fetched over the same TLS connection from the same host, so whoever serves
// the manifest chooses what this installs. That is the same trust as the git
// remote it replaces, and it is bounded the same way — by who can write to
// that host. Signing the manifest is the thing that would change it, and it is
// not built.

import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { RELEASES_DIR, decideRelease, fileUrl, releasePaths, releasesToPrune, verifyDownload } from './release.js';
import { INSTALL_ROOT } from './resources.js';

/**
 * Is this install laid out so a release can be swapped in?
 *
 * `<base>/current -> releases/<version>` is what makes the swap one link move.
 * A packaged box that was unpacked somewhere by hand is not wrong, it is just
 * not updatable this way, and saying which is more useful than failing later.
 *
 * @param {string} installDir
 * @returns {{ ok: true, base: string } | { ok: false, message: string }}
 */
export function releaseLayout(installDir) {
  // TWO NAMES FOR THE SAME DIRECTORY, and only one of them was accepted.
  //
  // This required basename === 'current', which a RUNNING box can never
  // satisfy. INSTALL_ROOT is derived from import.meta.url, and node resolves
  // symlinks — so a service started as `<base>/current/lib/fleetwright.mjs`
  // reports its root as `<base>/releases/<version>`. The check was written
  // about the path the units name; the code reads the path node resolved.
  //
  // The first host ever to run a release asked /update and was told
  //
  //     /opt/fleetwright/releases/main-55 is not a release layout
  //
  // about a box laid out exactly as intended. Which means updating by manifest
  // — the entire point of packaging — could never have worked on any box.
  //
  // Both shapes are the same layout seen from two places, so both are read:
  //
  //     <base>/current              the symlink, what the units name
  //     <base>/releases/<version>   where it resolves to
  const base = path.basename(installDir) === 'current'
    ? path.dirname(installDir)
    : path.basename(path.dirname(installDir)) === RELEASES_DIR
      ? path.dirname(path.dirname(installDir))
      : null;

  // AND THE ROOT IS NOT A BASE. `/current` and `/releases/v1` satisfy the shapes
  // above and give a base of `/`, which would unpack the next release into the
  // filesystem root. No box is laid out there, so the only way to arrive at it
  // is a mistake — and this function's answer decides where files get written.
  // Same reasoning as decideRelease refusing a version that is a path.
  if (base === '/' || base === '' || base === '.') {
    return {
      ok: false,
      message: `${installDir} would put releases at the filesystem root, which is not a layout.`,
    };
  }

  if (base === null) {
    return {
      ok: false,
      message:
        `${installDir} is not a release layout, so there is no symlink to swap.\n` +
        'Re-run install.sh from a release and it will lay this box out as <base>/current -> releases/<version>.',
    };
  }
  return { ok: true, base };
}

/** Far more than any package.json this project ships, which is a few KiB. */
const PACKAGE_JSON_MAX = 256 * 1024;

/**
 * The version of the tree at `installDir`, from the package.json the release
 * ships.
 *
 * WHICH TREE THAT IS depends on who asks. A running process resolves its own
 * install root through the symlink to the real directory (config.js derives it
 * from where the code is), so from inside a service this is the version THAT
 * SERVICE IS RUNNING — even after `current` has moved on. That is the honest
 * answer to "what is this process", and it is exactly why a service that was
 * never restarted keeps reporting the release it started on. See
 * currentVersion for the other question.
 *
 * @param {string} installDir
 */
export function installedVersion(installDir) {
  // A BOUNDED READ OF A REGULAR FILE, never through a link. The sidecar asks
  // this on every health frame about `current`, which is under a base the
  // service user owns — and readFileSync followed whatever was there: a
  // package.json linked to /dev/zero read until memory ran out, a FIFO blocked
  // the sidecar's one thread for good, and a link to a file only the sidecar's
  // account can read was parsed and its `version` sent with health. So the
  // name is opened without following it and without waiting on it, and only
  // a regular file of a package.json's size is read. `current` itself is still
  // followed, being a link by design; the release directory it names is
  // whatever the hub unpacked, and the file in it is what is checked.
  let fd = -1;
  try {
    fd = openSync(path.join(installDir, 'package.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > PACKAGE_JSON_MAX) return 'unknown';
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n === 0) break;
      got += n;
    }
    const v = JSON.parse(buf.subarray(0, got).toString('utf8')).version;
    // A string, of a version's length: anything else would travel with
    // health as whatever shape the file gave it.
    return typeof v === 'string' && v && v.length <= 128 ? v : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/**
 * The version `current` points at — what a service WOULD run if it restarted.
 *
 * The other half of the question installedVersion answers from inside a
 * process. A fleet showed a box as `main-88 · up to date` while the same box
 * answered "already on main-102": the sidecar reporting health was still
 * running main-88 out of releases/main-88, the hub had moved `current` to
 * main-102 and restarted, and nothing anywhere compared the two. "Up to date"
 * was measuring what was left to download, which was nothing, about a service
 * fourteen releases behind its own disk.
 *
 * Null on a box that is not a release layout — a checkout has no `current`
 * and no second answer to give — and null when the link cannot be read. Never
 * 'unknown': a caller that sees a string here should be able to compare it.
 *
 * @param {string} installDir  either shape releaseLayout accepts
 * @returns {string|null}
 */
export function currentVersion(installDir) {
  const layout = releaseLayout(installDir);
  if (!layout.ok) return null;
  const v = installedVersion(releasePaths(layout.base, '').link);
  return v === 'unknown' ? null : v;
}

/**
 * The release THIS PROCESS is running and the one `current` points at, when
 * they differ, or null when they agree or either cannot be read.
 *
 * WHY BOTH ARE NEEDED, AND WHY installedVersion WAS NOT ENOUGH. A release
 * install sets FLEETWRIGHT_INSTALL_DIR to `<base>/current`, so
 * `installedVersion(cfg.installDir)` follows the symlink and reads whatever
 * is on disk now, not what the process loaded. A box therefore reported
 * "already on main-209" while its sidecar ran the release before: setups it
 * ran kept the pool's token on the machine, and nothing anywhere said the
 * sidecar was behind. INSTALL_ROOT is found from the running module's own
 * file, symlinks resolved, so it names the tree this process actually loaded.
 *
 * @param {string} installDir  the configured install, normally `<base>/current`
 * @param {string} [runningRoot]  the tree this process loaded; INSTALL_ROOT unless a test says otherwise
 * @returns {{ running: string, onDisk: string } | null}
 */
export function versionDrift(installDir, runningRoot = INSTALL_ROOT) {
  const running = installedVersion(runningRoot);
  const onDisk = currentVersion(installDir);
  if (running === 'unknown' || !onDisk || running === onDisk) return null;
  return { running, onDisk };
}

/**
 * @param {object} opts
 * @param {string} opts.installDir
 * @param {string} opts.manifestUrl
 * @param {number} opts.protocol
 * @param {string} [opts.channel]     'stable' (default) or 'rolling'
 * @param {string} [opts.hostKey]     stable per machine, for staged rollouts
 * @param {boolean} [opts.dryRun]     decide and report, download nothing
 * @param {typeof fetch} [opts.fetch]
 * @param {(m: string) => void} [opts.log]
 * @returns {Promise<{ ok: boolean, changed: boolean, version?: string, reason?: string, was?: string, message: string }>}
 *   `reason: 'on-disk'` is a release `current` already holds that this process
 *   does not run; `was` is the release this process runs, when one landed
 */
export async function applyRelease({ installDir, manifestUrl, protocol, channel = 'stable', hostKey = '', dryRun = false, fetch: doFetch = fetch, log = () => {} }) {
  const layout = releaseLayout(installDir);
  if (!layout.ok) return { ok: false, changed: false, message: layout.message };

  let manifest;
  try {
    const res = await doFetch(manifestUrl, { headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, changed: false, message: `the release manifest answered ${res.status}` };
    manifest = await res.json();
  } catch (e) {
    return { ok: false, changed: false, message: `could not reach the release manifest: ${/** @type {Error} */ (e).message}` };
  }

  const installed = installedVersion(installDir);
  const decision = decideRelease({ manifest, installed, protocol, channel, hostKey });
  if (!decision.act) {
    // `current` is not a failure — a box asking whether it is up to date and
    // being told it is has got the answer it wanted.
    //
    // `reason` is CARRIED OUT, not collapsed into `ok`. A caller needs to tell
    // "could not decide" (a 404, a layout it cannot swap) from "decided not to,
    // and here is which rule" — a protocol-held release is a definite answer,
    // not a check that failed, and the `updates` reply renders it as one.
    return { ok: decision.reason === 'current', reason: decision.reason, changed: false, message: decision.message };
  }
  if (dryRun) return { ok: true, changed: false, version: decision.manifest.version, message: `${decision.message} (available)` };

  // ALREADY ON DISK, AND NOT RUNNING. `installed` is what this process runs
  // (installedVersion, above), and the hub's own install dir is the tree it
  // loaded, not `current` (its unit sets no FLEETWRIGHT_INSTALL_DIR). So after
  // one /update with no restart, every /update after it compared the manifest
  // with the release the hub started on, decided to act, and downloaded,
  // unpacked and swapped the same release again: a box answered "Installed
  // main-1507 (was v0.4.16)" three times running, and rmSync'd a release tree
  // that anything already restarted onto was running from. The download
  // proves nothing the first one did not, so what is on disk is the answer.
  if (currentVersion(installDir) === decision.manifest.version) {
    return {
      ok: true,
      changed: false,
      reason: 'on-disk',
      version: decision.manifest.version,
      was: installed,
      message: `${decision.manifest.version} is already on disk, and this process still runs ${installed}.`,
    };
  }

  const { dir, link, staging } = releasePaths(layout.base, decision.manifest.version);
  const url = fileUrl(manifestUrl, decision.manifest.file);
  log(`update: fetching ${url}`);

  let bytes;
  try {
    const res = await doFetch(url);
    if (!res.ok) return { ok: false, changed: false, message: `the release answered ${res.status}` };
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    return { ok: false, changed: false, message: `could not download the release: ${/** @type {Error} */ (e).message}` };
  }

  const verified = verifyDownload(bytes, decision.manifest);
  if (!verified.ok) return { ok: false, changed: false, message: verified.message };
  log(`update: ${verified.message}`);

  // Staged under a name that is not a version, so a half-unpacked tree can
  // never be mistaken for a release — releasesToPrune removes it on sight.
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const tarball = path.join(staging, '.tarball');
  try {
    // writeFileSync, not `sh -c 'cat > "$1"'`. The shell version was doing
    // nothing a plain write does not, and it spawned a shell to hold a path
    // built from a manifest — which is how CodeQL found it
    // (js/command-line-injection) and how a reader would have to stop and
    // reason about quoting to see it was safe. No shell, nothing to reason
    // about.
    writeFileSync(tarball, bytes);
    // --no-same-owner: unpacking as root would otherwise restore whatever uid
    // the archive claims. --strip-components=1 drops the version directory the
    // tarball wraps everything in.
    execFileSync('tar', ['-xzf', tarball, '-C', staging, '--strip-components=1', '--no-same-owner']);
    rmSync(tarball, { force: true });
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, changed: false, message: `could not unpack the release: ${/** @type {Error} */ (e).message}` };
  }

  // RUN IT ONCE, BEFORE ANYTHING POINTS AT IT. A bundle built against a newer
  // Node, or truncated in a way the digest somehow survived, or simply broken,
  // fails here — where the running box is still untouched — instead of after
  // the swap, where systemd restarts the corpse every three seconds.
  // Either name: a release built before the rename ships lib/agent-hub.mjs
  // and nothing else, and rolling back across the rename has to stay possible.
  const entry = [path.join(staging, 'lib', 'fleetwright.mjs'), path.join(staging, 'lib', 'agent-hub.mjs')].find((f) => existsSync(f));
  if (!entry) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, changed: false, message: 'the release has no lib/fleetwright.mjs — refusing it' };
  }
  const smoke = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', timeout: 30_000 });
  if (smoke.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    return {
      ok: false,
      changed: false,
      message:
        `the release does not run on this box, so it was not installed:\n${(smoke.stderr || smoke.stdout || '').slice(0, 400)}`,
    };
  }

  const previous = currentTarget(link);
  rmSync(dir, { recursive: true, force: true });
  renameSync(staging, dir);

  // Atomic. Creating the link under a temporary name and renaming it over the
  // old one means there is never a moment where `current` does not exist —
  // which would be a moment where the service cannot start.
  const pending = `${link}.pending`;
  rmSync(pending, { force: true });
  symlinkSync(dir, pending);
  renameSync(pending, link);
  log(`update: current -> ${dir}`);

  prune(layout.base, decision.manifest.version, previous, log);

  return {
    ok: true,
    changed: true,
    version: decision.manifest.version,
    was: installed,
    // WHAT HAPPENED, AND NOTHING ABOUT WHAT TO DO NEXT. That depends on who
    // asked and how, which this function does not know: the same sentence
    // ended an update that was about to restart itself ("restart to apply
    // it", then "the services restart on the new code") and one run from a
    // shell, where "restart" named no service and no command. The caller says
    // it (notRunningYet in update.js).
    message: `Installed ${decision.manifest.version} (was ${installed}).`,
  };
}

/** @param {string} link */
function currentTarget(link) {
  try {
    return path.basename(readlinkSync(link));
  } catch {
    return null;
  }
}

/**
 * @param {string} base
 * @param {string} live
 * @param {string|null} previous
 * @param {(m: string) => void} log
 */
function prune(base, live, previous, log) {
  const dir = path.join(base, 'releases');
  let present;
  try {
    present = readdirSync(dir);
  } catch {
    return;
  }
  // NEWEST FIRST, BY WHEN IT WAS INSTALLED. Version names do not sort against
  // each other once two channels exist — `v0.2.3` and `main-55` have no order —
  // so the filesystem is asked instead. A directory that cannot be stat'd sorts
  // last, which means it is a candidate for removal rather than something that
  // silently occupies a retention slot.
  const newestFirst = present
    .filter((v) => !v.startsWith('.incoming-') && !v.startsWith('.stale-'))
    .map((v) => {
      let at = 0;
      try { at = statSync(path.join(dir, v)).mtimeMs; } catch { /* sorts last */ }
      return { v, at };
    })
    .sort((a, b) => b.at - a.at)
    .map((e) => e.v);

  for (const name of releasesToPrune(present, live, previous, { newestFirst })) {
    // PAST THE POINT OF NO RETURN, AND THAT IS THE WHOLE REASON THIS IS CAUGHT.
    // prune runs AFTER the symlink swap (step 7, see the top of this file), so
    // the update has already SUCCEEDED — this is only reclaiming disk. A release
    // directory the service user cannot remove is the one shape that turned a
    // live, applied update into `update failed: EACCES …/releases/main-81`: a
    // legacy release left root-owned by an old `sudo` install (docs/deployment.md,
    // "why the pull is not sudo") that `rmSync` cannot delete as the service user.
    // A stale directory costs a megabyte; a thrown error costs the update its
    // report and re-fires on every future update of the same box.
    try {
      rmSync(path.join(dir, name), { recursive: true, force: true });
      log(`update: removed release ${name}`);
    } catch {
      // CANNOT DELETE IT, SO QUARANTINE IT — rename it out of the release
      // namespace. A rename needs write on `releases/` only (which the service
      // user has), NOT on the root-owned directory itself, so this succeeds
      // where the rm could not. Renamed to `.stale-`, it stops counting as a
      // release, stops being re-attempted on every future prune, and becomes the
      // one thing the narrow root helper fleetwright-reclaim is allowed to
      // remove. The escalation is doubly gated: a normal removal has to fail
      // FIRST for anything to land here, and root may only ever touch `.stale-`.
      const stale = path.join(dir, `.stale-${name}`);
      try {
        rmSync(stale, { recursive: true, force: true });
        renameSync(path.join(dir, name), stale);
        log(`update: could not remove old release ${name}; quarantined it as .stale-${name} for fleetwright-reclaim`);
      } catch (e2) {
        // Even the rename failed (a releases/ this user cannot write). Leaving it
        // is still not fatal — the update already applied.
        log(`update: could not remove or quarantine old release ${name} (${/** @type {Error} */ (e2).message}) — leaving it`);
      }
    }
  }
}
