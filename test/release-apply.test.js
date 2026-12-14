import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, rmSync, symlinkSync, renameSync, readdirSync, chmodSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyRelease, releaseLayout, installedVersion } from '../src/core/release-apply.js';

/** A release tarball with a real bundle in it, built by hand — no CI needed. */
function makeRelease(version, { entry = 'process.stdout.write("fleetwright help\\n");' } = {}) {
  const work = mkdtempSync(path.join(tmpdir(), 'mk-'));
  const stage = path.join(work, `fleetwright-host-${version}`);
  mkdirSync(path.join(stage, 'lib'), { recursive: true });
  writeFileSync(path.join(stage, 'lib', 'fleetwright.mjs'), entry);
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ name: 'fleetwright', version }));
  execFileSync('tar', ['-czf', path.join(work, 'r.tar.gz'), '-C', work, `fleetwright-host-${version}`]);
  const bytes = readFileSync(path.join(work, 'r.tar.gz'));
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), work };
}

/** A box laid out the way install.sh lays one out. */
function makeBox(version) {
  const base = mkdtempSync(path.join(tmpdir(), 'box-'));
  const dir = path.join(base, 'releases', version);
  mkdirSync(path.join(dir, 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(path.join(dir, 'lib', 'fleetwright.mjs'), '');
  symlinkSync(dir, path.join(base, 'current'));
  return { base, current: path.join(base, 'current') };
}

/** @param {{bytes: Uint8Array, sha256: string}} rel */
function serve(rel, manifest) {
  return async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, json: async () => manifest };
    }
    return { ok: true, status: 200, arrayBuffer: async () => rel.bytes.buffer.slice(rel.bytes.byteOffset, rel.bytes.byteOffset + rel.bytes.byteLength) };
  };
}

const URL_ = 'https://releases.example/fleet/manifest.json';

test('a newer release is fetched, verified, unpacked and pointed at', async () => {
  const box = makeBox('old-1');
  const rel = makeRelease('new-2');
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'new-2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });

  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(path.basename(readlinkSync(box.current)), 'new-2');
  assert.equal(installedVersion(box.current), 'new-2');
  // What it did, and what was there before. What to do next is the caller's
  // to say (update.js, notRunningYet), because it depends on who asked.
  assert.equal(r.message, 'Installed new-2 (was old-1).');
  assert.equal(r.was, 'old-1');
  rmSync(box.base, { recursive: true, force: true });
});

test('a release already on disk that this process does not run is not fetched again', async () => {
  // THE HUB ASKS FROM THE TREE IT LOADED. Its install dir resolves through
  // `current` to releases/<the one it started on>, so after an /update that
  // did not restart, the next /update compared the manifest with that, and
  // downloaded, unpacked and swapped the same release again: a real box said
  // "Installed main-1507 (was v0.4.16)" three times running, and rmSync'd the
  // release directory each time.
  const box = makeBox('old-1');
  const running = path.join(box.base, 'releases', 'old-1');
  const rel = makeRelease('new-2');
  const manifest = { version: 'new-2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 };
  let downloads = 0;
  const counting = async (/** @type {string} */ url) => {
    if (!String(url).endsWith('manifest.json')) downloads++;
    return serve(rel, manifest)(url);
  };
  const first = await applyRelease({ installDir: running, manifestUrl: URL_, protocol: 2, fetch: counting });
  assert.equal(first.changed, true);
  // Something only the first unpack laid down, which a second unpack removes.
  const landed = path.join(box.base, 'releases', 'new-2', 'landed-once');
  writeFileSync(landed, '');

  const again = await applyRelease({ installDir: running, manifestUrl: URL_, protocol: 2, fetch: counting });
  assert.equal(downloads, 1, 'the same release was downloaded twice');
  assert.equal(existsSync(landed), true, 'the release on disk was unpacked over');
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.reason, 'on-disk');
  assert.equal(again.version, 'new-2');
  assert.equal(again.was, 'old-1');
  assert.equal(again.message, 'new-2 is already on disk, and this process still runs old-1.');
  assert.equal(path.basename(readlinkSync(box.current)), 'new-2');
  rmSync(box.base, { recursive: true, force: true });
});

test('a bad digest changes nothing at all', async () => {
  // The property to preserve: every step before the symlink move is reversible
  // by doing nothing.
  const box = makeBox('old-1');
  const rel = makeRelease('new-2');
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'new-2', file: 'r.tar.gz', sha256: 'b'.repeat(64), protocol: 2 }),
  });

  assert.equal(r.ok, false);
  assert.match(r.message, /digest mismatch/);
  assert.equal(path.basename(readlinkSync(box.current)), 'old-1');
  assert.equal(existsSync(path.join(box.base, 'releases', 'new-2')), false);
  rmSync(box.base, { recursive: true, force: true });
});

test('a release that cannot run is refused before anything points at it', async () => {
  // The last moment where finding this out is free. After the swap, systemd
  // restarts the corpse every three seconds.
  const box = makeBox('old-1');
  const rel = makeRelease('broken-2', { entry: 'throw new Error("boom");' });
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'broken-2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });

  assert.equal(r.ok, false);
  assert.match(r.message, /does not run on this box/);
  assert.equal(path.basename(readlinkSync(box.current)), 'old-1');
  // And no debris left behind for the next attempt to trip over.
  assert.deepEqual(readdirSync(path.join(box.base, 'releases')), ['old-1']);
  rmSync(box.base, { recursive: true, force: true });
});

test('a protocol downgrade never downloads anything', async () => {
  // A forward bump IS taken now (it is the only way to cross a bump); a
  // downgrade is the one still refused, and it is refused BEFORE the download so
  // a box moving backward never spends bandwidth to be told no.
  const box = makeBox('old-1');
  let fetched = 0;
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: async (url) => {
      fetched++;
      return { ok: true, status: 200, json: async () => ({ version: 'new-0', file: 'r.tar.gz', sha256: 'a'.repeat(64), protocol: 1 }) };
    },
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /downgrade, not an update/);
  assert.equal(fetched, 1, 'only the manifest should have been fetched');
  rmSync(box.base, { recursive: true, force: true });
});

test('the release before last is kept, and so are the ones before that', async () => {
  // A rollback target that was tidied away is not a rollback target — the
  // original point of this test, and still true.
  //
  // What changed is how many. It was live-and-previous, written when a release
  // meant a published version every few weeks. The rolling channel takes a
  // build on every merge, so "the one before" can be an hour old and a bad
  // build noticed the next morning had nothing to go back to. Fourteen now —
  // about a megabyte each, against a rollback that actually reaches.
  const box = makeBox('v1');
  mkdirSync(path.join(box.base, 'releases', 'v0'), { recursive: true });
  const rel = makeRelease('v2');
  await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'v2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });
  const left = readdirSync(path.join(box.base, 'releases')).sort();
  assert.deepEqual(left, ['v0', 'v1', 'v2'], 'a box under the limit lost a release');
  rmSync(box.base, { recursive: true, force: true });
});

test('past the limit, the oldest go and the running one never does', async () => {
  const box = makeBox('v1');
  // Fifteen older releases, so applying one more crosses the line.
  for (let i = 0; i < 15; i++) mkdirSync(path.join(box.base, 'releases', `old-${i}`), { recursive: true });
  const rel = makeRelease('v2');
  await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'v2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });
  const left = readdirSync(path.join(box.base, 'releases'));
  assert.equal(left.length, 14, `kept ${left.length}: ${left.sort().join(' ')}`);
  // The two that are not negotiable: what it runs, and what it would go back to.
  assert.ok(left.includes('v2'), 'the new release was pruned');
  assert.ok(left.includes('v1'), 'the rollback target was pruned');
  rmSync(box.base, { recursive: true, force: true });
});

// Root ignores directory mode bits, so the un-removable directory this test
// builds is only un-removable for a normal user. CI runs as one; a root shell
// (a container, some dev boxes) would silently remove it and never enter the
// catch, so skip rather than pass for the wrong reason.
const asRoot = (process.getuid?.() ?? 1) === 0;

test('a release it cannot delete is quarantined, not failed on', { skip: asRoot && 'root ignores mode bits' }, async () => {
  // THE main-81 FAILURE. prune runs AFTER the symlink swap, so the update has
  // already succeeded — it is only reclaiming disk. A legacy release left
  // root-owned by an old `sudo` install cannot be removed by the service user,
  // and an unhandled EACCES there turned a live, applied update into
  // `update failed: EACCES …/releases/main-81`. It must be stepped over: the
  // update stays ok, the release is renamed aside to `.stale-` (a rename needs
  // only parent-dir write, which the service user has), and every OTHER old
  // release is still pruned. The root helper fleetwright-reclaim removes the
  // quarantine later.
  const box = makeBox('v1');
  for (let i = 0; i < 15; i++) mkdirSync(path.join(box.base, 'releases', `old-${i}`), { recursive: true });
  // Make one of the to-be-pruned releases un-removable: a child whose contents
  // cannot be unlinked because its own directory is not writable — the same
  // EACCES shape, without needing a second uid.
  const stuck = path.join(box.base, 'releases', 'old-0', 'sub');
  mkdirSync(stuck, { recursive: true });
  writeFileSync(path.join(stuck, 'f'), 'x');
  chmodSync(stuck, 0o500);
  // Back-date it so it is unambiguously the OLDEST — the fifteen siblings are
  // created in one loop and share an mtime, and prune removes the oldest first,
  // so without this the un-removable one might not be in the pruned set at all
  // and the test would assert against a directory prune never touched.
  utimesSync(path.join(box.base, 'releases', 'old-0'), new Date(1000), new Date(1000));

  const rel = makeRelease('v2');
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: 'v2', file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });

  // The update is reported as what it is: applied.
  assert.equal(r.ok, true, `a prune failure was reported as an update failure: ${r.message}`);
  assert.equal(r.changed, true);
  assert.equal(path.basename(readlinkSync(box.current)), 'v2');
  // The stuck release is renamed aside, not left under its own name and not
  // silently claimed removed.
  assert.equal(existsSync(path.join(box.base, 'releases', 'old-0')), false, 'the stuck release kept its name');
  assert.equal(existsSync(path.join(box.base, 'releases', '.stale-old-0')), true, 'it was not quarantined as .stale-');
  // And it did not stop the others: pruning continued past it.
  const left = readdirSync(path.join(box.base, 'releases'));
  assert.ok(left.length < 17, `nothing else was pruned after the stuck one: ${left.sort().join(' ')}`);

  chmodSync(path.join(box.base, 'releases', '.stale-old-0', 'sub'), 0o700);
  rmSync(box.base, { recursive: true, force: true });
});

test('a box that is not laid out for releases is told which it is', async () => {
  const r = releaseLayout('/opt/fleetwright-src');
  assert.equal(r.ok, false);
  assert.match(r.message, /Re-run install\.sh/);
  assert.equal(releaseLayout('/opt/fleetwright/current').ok, true);
});

test('a traversing version never reaches the filesystem', async () => {
  // The end-to-end half of the release.js test: proving the refusal happens
  // BEFORE anything is created, not merely that the decision says no.
  const box = makeBox('old-1');
  const outside = path.join(path.dirname(box.base), 'escaped-' + path.basename(box.base));
  const rel = makeRelease('x');
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: serve(rel, { version: `../../${path.basename(outside)}`, file: 'r.tar.gz', sha256: rel.sha256, protocol: 2 }),
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /not a plain name/);
  assert.equal(existsSync(outside), false, 'a directory was created outside the release base');
  assert.equal(path.basename(readlinkSync(box.current)), 'old-1');
  rmSync(box.base, { recursive: true, force: true });
});

test('an unreachable manifest is a message, not a crash', async () => {
  const box = makeBox('old-1');
  const r = await applyRelease({
    installDir: box.current,
    manifestUrl: URL_,
    protocol: 2,
    fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); },
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /could not reach the release manifest/);
  assert.equal(path.basename(readlinkSync(box.current)), 'old-1');
  rmSync(box.base, { recursive: true, force: true });
});
