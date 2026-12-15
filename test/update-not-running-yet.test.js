// `fleetwright update` on a box installed from releases, read the way the
// person at the shell reads it.
//
//   node --test test/update-not-running-yet.test.js
//
// SEEN ON A BOX, as root:
//
//   Installed main-1507 (was v0.4.16).
//   The new code is on disk and this process is still the old one — restart to apply it.
//
// Restart which service, with what? The apps had a Restart to apply button
// beside that sentence; the CLI prints the text and has no buttons, so the
// person had nothing to type. And typing `fleetwright update` again, which is
// what root's doctor then offered, downloaded and installed the same release
// again, saying the same thing, because the hub decides from the tree it
// loaded and not from `current`.
//
// The hub here is the real verb (dispatch) behind a real HTTP port, and the
// CLI is the real bin/fleetwright: what broke was the reply as one program
// printed what the other said.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, symlinkSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { dispatch } from '../src/adapters/commands.js';
import { MIGRATE_BIN } from '../src/core/migrate.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';

const ROOT = new URL('..', import.meta.url).pathname;

/** A release laid out as install.sh lays one out, and a newer one to serve. */
function packagedBox() {
  const base = mkdtempSync(path.join(tmpdir(), 'not-running-yet-'));
  const running = path.join(base, 'releases', 'old-1');
  mkdirSync(path.join(running, 'lib'), { recursive: true });
  writeFileSync(path.join(running, 'package.json'), JSON.stringify({ version: 'old-1' }));
  writeFileSync(path.join(running, 'lib', 'fleetwright.mjs'), '');
  symlinkSync(running, path.join(base, 'current'));
  const stateDir = path.join(base, 'state');
  mkdirSync(stateDir);

  const stage = path.join(base, 'build', 'fleetwright-host-new-2');
  mkdirSync(path.join(stage, 'lib'), { recursive: true });
  writeFileSync(path.join(stage, 'lib', 'fleetwright.mjs'), 'process.stdout.write("help\\n");');
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ version: 'new-2' }));
  const tarball = path.join(base, 'build', 'r.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', path.dirname(stage), path.basename(stage)]);
  const bytes = readFileSync(tarball);
  const manifest = { version: 'new-2', file: 'r.tar.gz', sha256: createHash('sha256').update(bytes).digest('hex'), protocol: PROTOCOL_VERSION };

  const box = {
    base,
    downloads: 0,
    // THE TREE THE HUB LOADED, which is what its install dir is: node resolves
    // the `current` link the unit names, and the hub's unit sets no
    // FLEETWRIGHT_INSTALL_DIR to say otherwise.
    cfg: { installDir: running, stateDir, hostname: 'h', releaseManifest: 'https://github.com/o/r/releases/latest/download/manifest.json' },
    fetch: /** @type {any} */ (async (/** @type {string} */ url) => {
      if (String(url).endsWith('manifest.json')) return { ok: true, status: 200, json: async () => manifest };
      box.downloads++;
      return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    }),
  };
  return box;
}

/** The hub's command door, answered by the real verb. */
async function hub(t, box) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const r = await dispatch(/** @type {any} */ ({ cfg: box.cfg, fetch: box.fetch }), JSON.parse(body).command);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => server.close());
  return /** @type {any} */ (server.address()).port;
}

/** `fleetwright <args>` against that hub. Async, so the hub in this process can answer. */
function cli(port, box, args) {
  const env = {
    ...process.env,
    FLEETWRIGHT_ENV_FILE: path.join(box.base, 'nonexistent.env'),
    FLEETWRIGHT_PORT: String(port),
    FLEETWRIGHT_BIND: '127.0.0.1',
    FLEETWRIGHT_TOKEN: 'test',
    FLEETWRIGHT_STATE_DIR: box.cfg.stateDir,
    FLEETWRIGHT_WORKDIR: box.cfg.stateDir,
    FLEETWRIGHT_TELEGRAM_TOKEN: '',
  };
  return new Promise((resolve) => {
    execFile(process.execPath, ['bin/fleetwright', ...args], { encoding: 'utf8', env, cwd: ROOT, timeout: 30_000 },
      (_error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
}

// A machine with the real helper would have the apply below run it with sudo.
const noHelper = { skip: existsSync(MIGRATE_BIN) && `${MIGRATE_BIN} is installed here, and the apply would run it` };

test('fleetwright update names the command that applies it, and asking again does not install it again', noHelper, async (t) => {
  const box = packagedBox();
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  // UNDER A SUPERVISOR, as the hub on a box is: that is when there is a
  // restart to offer. Nothing here restarts, because nothing asks to.
  const saved = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = 'test';
  t.after(() => { if (saved === undefined) delete process.env.INVOCATION_ID; else process.env.INVOCATION_ID = saved; });
  const port = await hub(t, box);
  // With or without the helper that runs the release's installer: which one
  // this machine has is not under test, the command is.
  const pending = /The new code is on disk and nothing runs it yet: this box runs old-1 until fleetwright update --restart, which (runs this release’s installer for what root owns and )?restarts the services onto it\. Sessions are left running\./;

  const first = await cli(port, box, ['update']);
  assert.match(first, /^Installed new-2 \(was old-1\)\.$/m, first);
  assert.match(first, pending, first);
  // The chat spelling is the hub's; at a shell it is the CLI's.
  assert.doesNotMatch(first, /(^|\s)\/update --restart/, first);

  const second = await cli(port, box, ['update']);
  assert.match(second, /^new-2 is already on disk, and this process still runs old-1\.$/m, second);
  assert.match(second, pending, second);
  assert.equal(box.downloads, 1, `the same release was downloaded again:\n${second}`);

  // AND THE COMMAND IT NAMES IS THE WHOLE APPLY: the release on disk goes
  // through the heal that refreshes root's half, not the bare restart of a
  // box already current. Outside a supervisor here, so nothing exits.
  delete process.env.INVOCATION_ID;
  const apply = await dispatch(/** @type {any} */ ({ cfg: box.cfg, fetch: box.fetch }), '/update --restart');
  assert.doesNotMatch(apply.text, /Nothing new to fetch/, apply.text);
  assert.match(apply.text, /fleetwright-migrate/, apply.text);
  assert.equal(box.downloads, 1);
});

test('fleetwright update ?, --help or a flag it does not take installs nothing, and the hub is not asked', async (t) => {
  // SEEN ON A BOX, as root, right after fleetwright-migrate:
  //
  //   root@3226-lxc:~# fleetwright update ?
  //   Installed main-1517 (was main-1507).
  //
  // and `fleetwright update --help` answered "already on main-1522". Both
  // went to the hub as /update, which read neither word. A line that asks
  // what a command does, or that the command does not take, runs nothing.
  const box = packagedBox();
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  let asked = 0;
  const port = await hub(t, { ...box, get fetch() { asked++; return box.fetch; } });
  for (const args of [['update', '?'], ['update', '--help'], ['update', '-h'], ['pull', '--help']]) {
    const out = await cli(port, box, args);
    assert.match(out, /^Usage: fleetwright update \[--check\|--restart\]$/m, `${args.join(' ')}:\n${out}`);
  }
  for (const args of [['update', '--hlep'], ['update', 'now']]) {
    const out = await cli(port, box, args);
    assert.match(out, /^update does not take (--hlep|“now”), so nothing was done\.$/m, `${args.join(' ')}:\n${out}`);
  }
  assert.equal(box.downloads, 0, 'a release was downloaded');
  assert.equal(path.basename(readlinkSync(path.join(box.base, 'current'))), 'old-1', 'current moved');
  // Not asked at all: an older hub would run the line, and on a box mid-update
  // the hub running is the older one.
  assert.equal(asked, 0, 'the line reached the hub');

  // And the hub's own door says the same to a chat or a phone.
  const said = await dispatch(/** @type {any} */ ({ cfg: box.cfg, fetch: box.fetch }), '/update --help');
  assert.equal(said.ok, true);
  assert.match(said.text, /^Usage: \/update \[--check\|--restart\]$/m, said.text);
  assert.equal(box.downloads, 0, 'the hub downloaded a release for --help');
});

test('fleetwright update --restart after an update says the release is already on disk and restarts onto it', noHelper, async (t) => {
  // SEEN ON A BOX, as root, one command after the update that landed it:
  //
  //   root@3226-lxc:~# fleetwright update --restart
  //   Installed main-1517 (was main-1507).
  //
  // The hub answering was main-1507, from before applyRelease looked at
  // `current`, and it downloaded and installed the same release a second time.
  // This hub is a process of its own under a pretend supervisor, so the
  // restart is real: it says so and then exits, as systemd's would.
  const box = packagedBox();
  t.after(() => rmSync(box.base, { recursive: true, force: true }));
  const tarball = readFileSync(path.join(box.base, 'build', 'r.tar.gz'));
  let downloads = 0;
  const files = http.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: 'new-2', file: 'r.tar.gz', sha256: createHash('sha256').update(tarball).digest('hex'), protocol: PROTOCOL_VERSION }));
      return;
    }
    downloads++;
    res.writeHead(200);
    res.end(tarball);
  });
  await new Promise((r) => files.listen(0, '127.0.0.1', () => r(undefined)));
  t.after(() => files.close());
  const cfg = { ...box.cfg, releaseManifest: `http://127.0.0.1:${/** @type {any} */ (files.address()).port}/manifest.json` };

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import http from 'node:http';
    import { dispatch } from ${JSON.stringify(new URL('../src/adapters/commands.js', import.meta.url).href)};
    const cfg = JSON.parse(process.env.HUB_CFG);
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        const r = await dispatch({ cfg }, JSON.parse(body).command);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r));
      });
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `], { env: { ...process.env, HUB_CFG: JSON.stringify(cfg), INVOCATION_ID: 'test' }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const exited = new Promise((r) => child.on('exit', r));
  const port = await new Promise((r) => child.stdout.once('data', (d) => r(Number(String(d).trim()))));

  const first = await cli(port, box, ['update']);
  assert.match(first, /^Installed new-2 \(was old-1\)\.$/m, first);
  const restart = await cli(port, box, ['update', '--restart']);
  assert.doesNotMatch(restart, /Installed/, restart);
  assert.match(restart, /^new-2 is already on disk, so nothing was downloaded again; this restarts onto it from old-1\.$/m, restart);
  assert.match(restart, /^Restarting now\./m, restart);
  assert.equal(downloads, 1, `the same release was downloaded again:\n${restart}`);
  // And it did restart: the pretend supervisor's hub is gone.
  assert.equal(await exited, 0);
});
