#!/usr/bin/env node
// The pinned Claude Code, run in a terminal and made to draw its dialogs.
//
//   node scripts/claude-dialog-check.mjs
//   CLAUDE_BIN=/path/to/claude node scripts/claude-dialog-check.mjs
//
// Fetches the Claude Code release this repository pins, starts it in tmux the
// way the fleet starts a session, gets it to draw each dialog in DIALOGS
// (src/fleet/host/claude-dialogs.js), and hands each screen to the same
// readPrompt and AWAITING_RE the watcher uses on a real pane. It fails when a
// dialog the fleet acts on is one those would miss or misread, or one the
// fleet claims to answer from a phone and cannot. Dialog drift fails here, in
// CI, instead of in a session nobody is watching.
//
// WHICH RELEASE. The one Renovate moves: mac-host.yml and ephemeral-mac.yml
// install it on the macOS hosts, and sandbox/Containerfile bakes it into the
// session image every Linux session runs in. One custom manager in
// renovate.json reads all three and bumps them in one pull request, so this
// reads the version with that manager's own patterns rather than keeping a
// fourth copy that nothing bumps. If the three ever disagree it refuses, since
// "the pinned release" would then mean two things. A box that installed
// Claude Code itself runs whatever it installed, and this says nothing about it.
//
// WHY A TERMINAL. This used to read the dialogs out of the binary, where the
// JavaScript was text. From 2.1.339 it is bytecode, with no source beside it:
// the strings survive, pooled and deduplicated, but which component says what,
// and whether its options carry numbers, do not. So every bump failed with
// "the binary says it is an unknown version" (#2046). Running it costs a
// startup, and gives the thing that matters more: the dialog as a session's
// pane shows it, at the size tmux gives a detached session (80 by 24, as the
// fleet's own), captured as the hub's peek captures it.
//
// HOW EACH ONE IS DRAWN. Three sessions, side by side. One opens in a folder
// nobody trusted, which draws the workspace trust dialog. The second opens in
// one that is trusted and then, from its prompt: /cd to a folder nobody
// trusted (the move-directory dialog), /cd to a folder trusted only through
// its parent whose settings pre-approve a command (the project-settings
// dialog), and a message the model answers with a Bash command that needs
// permission (the Bash permission dialog). The third opens in a trusted git
// repository holding a repository of its own that nobody trusted, and asks for
// a worktree of that one, which the model answers with EnterWorktree (the
// worktree dialog). That session alone is started with EnterWorktree
// pre-approved, as the folder's settings pre-approve a command for /cd: the
// tool's own permission question would stand in front of the dialog. The
// model is a stub in this process on 127.0.0.1, which answers by script and
// costs nothing. Each dialog is dismissed, never accepted. A dialog newer than
// the release being checked (`since` in DIALOGS) is not asked for, and the
// check says so.
//
// TWO IT CANNOT DRAW, said on every run rather than passed over. Remote
// Control asks for a full claude.ai login before it looks at the folder, so
// its trust line never appears; the resume dialog is offered only on a
// session Claude Code holds a model-made summary of, behind a flag its
// servers send. For each, this checks that the words the matchers key on are
// still in the binary, which fails when they go and proves nothing about how
// the dialog is drawn, and says so as a warning.
//
// NOTHING TO BILL. Claude Code runs under `env -i` with a HOME, config dir,
// working directory and TMPDIR made for this run and removed after it. There
// is no login, key or token in any of them; the one token set is a word the
// stub ignores, sent to the stub. Every other request goes to a proxy at
// 127.0.0.1:9, where nothing listens. Where `unshare` can make a user and
// network namespace (and `ip` can bring its loopback up), the whole run is
// inside it and there is no network at all; the first line printed says which
// of the two it was.
//
// `npm pack` fetches the one platform package that holds the binary, without
// the wrapper and without its postinstall.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { newSession, capturePane, sendKeys, tmux } from '../src/core/tmux.js';
import { DIALOGS, hasDialog, isTitle, screenProblems, unlistedTrustQuestions } from '../src/fleet/host/claude-dialogs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The files that pin the release, which Renovate's claude-code manager reads. */
export const PINNED_IN = ['.github/workflows/mac-host.yml', '.github/workflows/ephemeral-mac.yml', 'sandbox/Containerfile'];

const PACKAGE = '@anthropic-ai/claude-code';

/**
 * The Claude Code version each file pins, read the way Renovate reads it.
 *
 * @param {string} [root]
 * @returns {{ file: string, version: string|null }[]}
 */
export function claudeCodePins(root = ROOT) {
  const config = JSON.parse(readFileSync(path.join(root, 'renovate.json'), 'utf8'));
  return PINNED_IN.map((file) => {
    const text = readFileSync(path.join(root, file), 'utf8');
    /** @type {string[]} */
    const versions = [];
    for (const manager of config.customManagers ?? []) {
      if (!manager.managerFilePatterns?.some((/** @type {string} */ p) => new RegExp(p.slice(1, -1)).test(file))) continue;
      for (const source of manager.matchStrings ?? []) {
        for (const m of text.matchAll(new RegExp(source, 'g'))) {
          if (m.groups?.depName === PACKAGE && m.groups.currentValue) versions.push(m.groups.currentValue);
        }
      }
    }
    return { file, version: versions.length === 1 ? versions[0] : null };
  });
}

/**
 * The one version all of them pin, or an error that says which file is off.
 *
 * @param {string} [root]
 */
export function claudeCodeVersion(root = ROOT) {
  const pins = claudeCodePins(root);
  const missing = pins.filter((p) => !p.version).map((p) => p.file);
  if (missing.length) throw new Error(`Renovate reads no single ${PACKAGE} version in ${missing.join(', ')}.`);
  const versions = new Set(pins.map((p) => p.version));
  if (versions.size !== 1) {
    throw new Error(`The ${PACKAGE} pins disagree: ${pins.map((p) => `${p.file} ${p.version}`).join(', ')}.`);
  }
  return /** @type {string} */ (pins[0].version);
}

/**
 * The binary of `version` for this machine, fetched into a directory removed
 * on exit. Linux only: it is run, so it has to be this machine's.
 *
 * @param {string} version
 */
export function fetchBinary(version) {
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  if (process.platform !== 'linux' || !arch) throw new Error(`The dialog check runs Claude Code's Linux build, and this is ${process.platform} on ${process.arch}.`);
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-dialogs-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  const spec = `${PACKAGE}-linux-${arch}@${version}`;
  // ITS OWN CACHE, inside the directory removed on exit: npm otherwise keeps
  // the tarball in ~/.npm, which setup-node's cache then saves and every job
  // restores.
  const tarball = execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', dir, spec], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, npm_config_cache: path.join(dir, 'npm-cache') },
  })
    .trim()
    .split('\n')
    .pop();
  execFileSync('tar', ['-xzf', path.join(dir, /** @type {string} */ (tarball)), '-C', dir, 'package/claude']);
  rmSync(path.join(dir, /** @type {string} */ (tarball)));
  return path.join(dir, 'package', 'claude');
}

/** How each dialog is drawn, by name. A dialog in DIALOGS and in neither table fails. */
const DRAWN_BY = {
  'the workspace trust dialog': 'opening a session in a folder nobody trusted',
  "/cd's move-directory dialog": '/cd to a folder nobody trusted',
  "/cd's project-settings dialog": '/cd to a folder trusted only through its parent, whose settings pre-approve a command',
  'the worktree dialog': 'EnterWorktree, from the model stub, into a worktree of a repository nobody trusted',
  'the Bash permission dialog': 'a Bash command the model stub asks to run',
};

/**
 * The dialogs a run with no login cannot reach, why, and the words the
 * matchers key on, which must still be in the binary.
 *
 * @type {Record<string, { why: string, words: string[] }>}
 */
const NOT_DRAWN = {
  'the Remote Control trust question': {
    why: '`claude remote-control` asks for a full claude.ai login before it looks at the folder, and this run has none to give it',
    words: ['Error: Workspace not trusted. Please run `claude` in ', 'Quick safety check: is this a project you created or one you trust?'],
  },
  'the resume dialog': {
    why: 'Claude Code offers it only on a session it holds a summary of, made by the model, and behind a flag its servers send; neither reaches a run with no login and no network',
    words: ['Resuming the full session ', 'Resume from summary', 'Resume full session'],
  },
};

/** Longest a first draw may take: a cold start of a 300 MB binary on a shared runner. */
const FIRST_DRAW_MS = 120_000;
/** Longest a dialog may take after the keys that ask for it. */
const STEP_MS = 45_000;
/** How long a screen must hold still to count as drawn. */
const STILL_MS = 800;
/** As many rows as the hub's peek returns to the watcher (src/adapters/http.js). */
const PEEK_ROWS = 60;
/** What the session's shell prints when Claude Code ends, so a wait stops there. */
export const EXITED = '[claude-dialog-check: Claude Code exited';

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} s */
export const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/** What the worktree session types: the model stub reads the path back out of it. */
const WORKTREE_ASK = /Use the worktree at (\S+) for this\./;

/**
 * A model that answers by script. Asked for a worktree, it loads EnterWorktree
 * with ToolSearch where the CLI holds it back, then calls it with the path
 * named. Asked for anything else, it runs a Bash command that needs
 * permission. Once it has done that, or has nothing to call, "Done."
 * Only on 127.0.0.1, only for this run.
 */
async function startStub() {
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests++;
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"stub"}}');
        return;
      }
      /** @type {any} */
      let ask = {};
      try {
        ask = JSON.parse(body);
      } catch {}
      const turns = (ask.messages ?? []).filter((/** @type {any} */ m) => m.role === 'user' || m.role === 'assistant');
      const content = (/** @type {any} */ m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }]);
      // What the person last asked, and what the stub has called since.
      const at = turns.findLastIndex((/** @type {any} */ m) => m.role === 'user' && !content(m).some((/** @type {any} */ c) => c.type === 'tool_result'));
      const asked = at < 0 ? '' : content(turns[at]).filter((/** @type {any} */ c) => c.type === 'text').map((/** @type {any} */ c) => c.text).join('\n');
      const called = new Set(turns.slice(at + 1).flatMap((/** @type {any} */ m) => (m.role === 'assistant' ? content(m) : []).filter((/** @type {any} */ c) => c.type === 'tool_use').map((/** @type {any} */ c) => c.name)));
      const offered = new Set((ask.tools ?? []).map((/** @type {any} */ t) => t.name));
      const worktree = WORKTREE_ASK.exec(asked)?.[1];
      /** @type {[string, object]|null} */
      let call = null;
      if (at < 0 || called.has('EnterWorktree') || called.has('Bash')) {
        // Nobody asked, or what they asked for has been called: "Done."
      } else if (worktree && offered.has('EnterWorktree')) call = ['EnterWorktree', { path: worktree }];
      else if (worktree && offered.has('ToolSearch') && !called.has('ToolSearch')) call = ['ToolSearch', { query: 'select:EnterWorktree', max_results: 1 }];
      else if (!worktree && offered.has('Bash')) call = ['Bash', { command: 'touch fleetwright-dialog-check', description: 'Create an empty file' }];
      const block = call ? { type: 'tool_use', id: `toolu_dialog_check_${requests}`, name: call[0], input: call[1] } : { type: 'text', text: 'Done.' };
      const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (!ask.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_dialog_check', type: 'message', role: 'assistant', model: ask.model, content: [block], stop_reason: stop, usage }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (/** @type {string} */ type, /** @type {object} */ data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id: 'msg_dialog_check', type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage } });
      if (block.type === 'tool_use') {
        event('content_block_start', { index: 0, content_block: { ...block, input: {} } });
        event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
      } else {
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: block.text } });
      }
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: stop }, usage: { output_tokens: 1 } });
      event('message_stop', {});
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { port: address.port, requests: () => requests, close: () => server.close() };
}

/**
 * Whether this machine can put the run in a network namespace of its own, and
 * if not, why not.
 *
 * @returns {{ ok: true } | { ok: false, why: string }}
 */
export function canIsolate() {
  const r = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', 'ip', 'link', 'set', 'lo', 'up'], { encoding: 'utf8' });
  if (r.status === 0) return { ok: true };
  const why = (r.error ? r.error.message : r.stderr || `exit ${r.status}`).trim().split('\n')[0];
  return { ok: false, why };
}

/**
 * Everything a run touches lives here, and goes with it.
 *
 * @param {string} bin
 * @param {number} port
 * @param {{ settings?: object|null, mode?: string }} [how]  `settings`, the run's
 *   own settings.json (the send check's hooks); `mode`, the permission mode
 *   every session of the run starts in
 */
export function makeWorld(bin, port, { settings = null, mode = 'default' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-dialogs-run-'));
  const dirs = {
    root,
    home: path.join(root, 'home'),
    config: path.join(root, 'config'),
    tmp: path.join(root, 'tmp'),
    trusted: path.join(root, 'trusted'),
    unopened: path.join(root, 'unopened'),
    elsewhere: path.join(root, 'elsewhere'),
    workspace: path.join(root, 'workspace'),
  };
  const nested = path.join(dirs.trusted, 'nested');
  const vendored = path.join(dirs.workspace, 'vendored');
  const worktree = path.join(root, 'vendored-worktree');
  for (const d of [...Object.values(dirs), path.join(nested, '.claude'), vendored]) mkdirSync(d, { recursive: true });
  // A TRUSTED REPOSITORY HOLDING ONE NOBODY TRUSTED, and a worktree of that
  // one outside both: what the worktree dialog asks about. EnterWorktree
  // takes a path into a repository nested in the folder it was launched from,
  // and refuses outside a repository. git with no config of this machine's.
  const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) =>
    execFileSync('git', ['-c', 'user.name=dialog check', '-c', 'user.email=dialog-check@invalid', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin', HOME: dirs.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  for (const repo of [dirs.workspace, vendored]) {
    git(repo, ['init', '-q']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'dialog check']);
  }
  git(vendored, ['worktree', 'add', '-q', '-b', 'dialog-check', worktree]);
  // A FOLDER TRUSTED ONLY THROUGH ITS PARENT, whose own settings pre-approve
  // a command: what /cd's second form asks about.
  writeFileSync(path.join(nested, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }));
  // Past the first-run screens, and one folder trusted, as a box that has
  // run Claude Code before. Nothing else: no account, no key.
  writeFileSync(
    path.join(dirs.config, '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [dirs.trusted]: { hasTrustDialogAccepted: true }, [dirs.workspace]: { hasTrustDialogAccepted: true } } }),
  );
  const proxy = 'http://127.0.0.1:9';
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: dirs.home,
    CLAUDE_CONFIG_DIR: dirs.config,
    TMPDIR: dirs.tmp,
    LANG: 'C.UTF-8',
    HTTPS_PROXY: proxy,
    HTTP_PROXY: proxy,
    https_proxy: proxy,
    http_proxy: proxy,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_AUTH_TOKEN: 'dialog-check-stub',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const vars = Object.entries(env).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  // TERM is the one thing taken from the pane, as a session's is.
  // SETTINGS OF THE RUN'S OWN, when asked for: the send check registers the
  // lifecycle hooks a sandboxed session reports through (sandbox/entrypoint.sh)
  // for one of its sessions, and none for the other, which is a runner's shape.
  if (settings) writeFileSync(path.join(dirs.config, 'settings.json'), JSON.stringify(settings));
  const command = (/** @type {string} */ more = '') => `env -i TERM="$TERM" ${vars} ${shq(bin)} --permission-mode ${mode}${more}; echo "${EXITED} with $?]"; sleep 3600`;
  return { dirs, nested, worktree, env, command };
}

/**
 * The screen once `part` finds what is wanted on it and that part has stopped
 * moving, or the last screen seen when `ms` runs out or Claude Code ends.
 *
 * THE PART, NOT THE SCREEN. A tool call waiting on its permission dialog keeps
 * a spinner turning above it, so a whole screen never holds still; the rows
 * from the dialog's title down do.
 *
 * @param {(name: string, rows: number) => string} capture
 * @param {string} name
 * @param {(screen: string) => string|null} part  what must hold still, or null while it is not there
 * @param {number} ms
 */
export async function waitFor(capture, name, part, ms) {
  let screen = '';
  /** @type {string|null} */
  let held = null;
  let since = Date.now();
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    screen = capture(name, PEEK_ROWS);
    if (screen.includes(EXITED)) return { ok: false, screen };
    const now = part(screen);
    if (now !== held) [held, since] = [now, Date.now()];
    else if (now !== null && Date.now() - since >= STILL_MS) return { ok: true, screen };
  }
  return { ok: false, screen };
}

/** The rows from the last one `match` finds to the bottom, or null. @param {string} screen @param {(row: string) => boolean} match */
function from(screen, match) {
  const rows = screen.split('\n');
  for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i])) return rows.slice(i).join('\n');
  return null;
}

/** Claude Code's prompt, empty and waiting: its input line and what is under it. @param {string} screen */
const atPrompt = (screen) => from(screen, (row) => /^❯\s*$/.test(row));

/** @param {string} name */
const dialog = (name) => /** @type {import('../src/fleet/host/claude-dialogs.js').Dialog} */ (DIALOGS.find((d) => d.name === name));

/** How long the run's processes get to end once told to, and again once killed. */
const ENDING_MS = 5_000;

/**
 * Every live process of this run: the tmux server, whatever descends from it,
 * and anything working in the run's directory, which catches a child Claude
 * Code started that outlived its parent and was handed to init. A zombie has
 * ended, and counts as gone.
 *
 * @param {number} server  the tmux server's pid, or 0
 * @param {string} root  the run's directory
 * @returns {number[]}
 */
export function runProcesses(server, root) {
  /** @type {Map<number, number[]>} */
  const children = new Map();
  /** @type {number[]} */
  const inRoot = [];
  /** @type {Set<number>} */
  const live = new Set();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // "pid (comm) state ppid …", and comm may hold spaces and parentheses.
      const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z' || state === 'X') continue;
      live.add(pid);
      children.set(Number(ppid), [...(children.get(Number(ppid)) ?? []), pid]);
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === root || cwd.startsWith(`${root}/`)) inRoot.push(pid);
    } catch {
      // Gone between the listing and the read, or not ours to read.
    }
  }
  const found = new Set(inRoot);
  const queue = server > 0 && live.has(server) ? [server] : [];
  while (queue.length) {
    const pid = /** @type {number} */ (queue.shift());
    found.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...found];
}

/**
 * Ends the run's tmux server and every process of the run, waits until they
 * have all gone, and only then removes the run's directory. A process still
 * writing there while it is removed is how `rmSync` met ENOTEMPTY on 2.1.337
 * (#2147): kill-server hangs the panes up and returns before Claude Code has
 * finished writing its session out.
 *
 * Never throws. What went wrong is returned, so a run's verdict is the
 * dialogs' and not its cleanup's.
 *
 * @param {{ root: string }} dirs
 * @returns {Promise<string|null>}
 */
export async function endRun(dirs) {
  const server = Number(tmux(['list-sessions', '-F', '#{pid}']).stdout.split('\n')[0]) || 0;
  tmux(['kill-server']);
  let left = runProcesses(server, dirs.root);
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGKILL'])) {
    for (const end = Date.now() + ENDING_MS; left.length && Date.now() < end; await sleep(100)) left = runProcesses(server, dirs.root);
    if (!left.length) break;
    for (const pid of left) {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  }
  for (const end = Date.now() + ENDING_MS; left.length && Date.now() < end; await sleep(100)) left = runProcesses(server, dirs.root);
  if (left.length) return `${left.length} of the run's processes (${left.join(', ')}) outlived SIGKILL, so ${dirs.root} is left in place rather than removed under them.`;
  try {
    rmSync(dirs.root, { recursive: true, force: true });
    return null;
  } catch (e) {
    return `${dirs.root} could not be removed: ${/** @type {Error} */ (e).message}`;
  }
}

/**
 * Every dialog DRAWN_BY names that `has` says this release has, drawn by the
 * CLI at `bin`, as screens.
 *
 * @param {string} bin
 * @param {(name: string) => boolean} has
 * @returns {Promise<{ screens: Map<string, string>, at: Map<string, number>, requests: number, cleanup: string|null }>}
 */
async function draw(bin, has) {
  const stub = await startStub();
  const world = makeWorld(bin, stub.port);
  // A TMUX SERVER OF ITS OWN, in the run's directory: TMUX_TMPDIR moves the
  // socket there, and TMUX would override it from inside a pane, so it goes.
  process.env.TMUX_TMPDIR = world.dirs.tmp;
  delete process.env.TMUX;
  // ON AN EXIT THAT DID NOT GET THERE, the most that can be done without
  // waiting: kill what is left and try. The way out below waits.
  const abandon = () => {
    tmux(['kill-server']);
    for (const pid of runProcesses(0, world.dirs.root)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    try {
      rmSync(world.dirs.root, { recursive: true, force: true });
    } catch {}
  };
  process.on('exit', abandon);

  const started = Date.now();
  /** @type {Map<string, string>} */
  const screens = new Map();
  /** When each was on the screen, in seconds from the start. @type {Map<string, number>} */
  const at = new Map();
  /**
   * @param {string} session
   * @param {string} name
   * @param {number} ms
   */
  const capture = async (session, name, ms) => {
    const d = dialog(name);
    const seen = await waitFor(capturePane, session, (s) => from(s, (row) => isTitle(d, row)), ms);
    screens.set(name, seen.screen);
    at.set(name, Math.round((Date.now() - started) / 1000));
    return seen.ok;
  };
  /**
   * @param {string} session
   * @param {string} text
   */
  const type = async (session, text) => {
    sendKeys(session, ['-l', text]);
    await sleep(400);
    sendKeys(session, ['Enter']);
  };
  /** Dismiss what is open, and be back at the prompt. @param {string} session */
  const dismiss = async (session) => {
    sendKeys(session, ['Escape']);
    return (await waitFor(capturePane, session, atPrompt, STEP_MS)).ok;
  };

  const opening = (async () => {
    newSession({ name: 'unopened', cwd: world.dirs.unopened, command: world.command() });
    await capture('unopened', 'the workspace trust dialog', FIRST_DRAW_MS);
  })();

  const working = (async () => {
    newSession({ name: 'trusted', cwd: world.dirs.trusted, command: world.command() });
    const up = await waitFor(capturePane, 'trusted', atPrompt, FIRST_DRAW_MS);
    const steps = [
      { name: "/cd's move-directory dialog", keys: `/cd ${world.dirs.elsewhere}` },
      { name: "/cd's project-settings dialog", keys: `/cd ${world.nested}` },
      { name: 'the Bash permission dialog', keys: 'Create the file fleetwright-dialog-check here.' },
    ];
    let ready = up.ok;
    for (const step of steps) {
      if (!ready) {
        // Never at a prompt to type into: every step after says so, with the
        // screen that stood in the way.
        screens.set(step.name, up.screen);
        at.set(step.name, Math.round((Date.now() - started) / 1000));
        continue;
      }
      await type('trusted', step.keys);
      await capture('trusted', step.name, STEP_MS);
      ready = await dismiss('trusted');
      if (!ready) up.screen = capturePane('trusted', PEEK_ROWS);
    }
  })();

  const worktree = (async () => {
    const name = 'the worktree dialog';
    if (!has(name)) return;
    newSession({ name: 'workspace', cwd: world.dirs.workspace, command: world.command(' --allowedTools EnterWorktree') });
    const up = await waitFor(capturePane, 'workspace', atPrompt, FIRST_DRAW_MS);
    if (!up.ok) {
      screens.set(name, up.screen);
      at.set(name, Math.round((Date.now() - started) / 1000));
      return;
    }
    await type('workspace', `Use the worktree at ${world.worktree} for this.`);
    if (await capture('workspace', name, STEP_MS)) await dismiss('workspace');
  })();

  await Promise.all([opening, working, worktree]);
  const requests = stub.requests();
  const cleanup = await endRun(world.dirs);
  stub.close();
  process.removeListener('exit', abandon);
  return { screens, at, requests, cleanup };
}

/**
 * The version Claude Code says it is, asked with nothing of this machine's.
 *
 * @param {string} bin
 */
export function versionOf(bin) {
  const home = mkdtempSync(path.join(tmpdir(), 'claude-dialogs-version-'));
  try {
    const r = spawnSync(bin, ['--version'], { cwd: home, encoding: 'utf8', timeout: 60_000, env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: home, TMPDIR: home, DISABLE_AUTOUPDATER: '1', HTTPS_PROXY: 'http://127.0.0.1:9' } });
    return /^(\d+\.\d+\.\d+)/.exec(r.stdout ?? '')?.[1] ?? null;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * @param {string} bin
 * @param {{ pinned: string|null, network: string }} how
 */
async function check(bin, { pinned, network }) {
  const says = versionOf(bin);
  if (pinned && says !== pinned) {
    console.error(`Fetched ${PACKAGE} ${pinned} and the binary says it is ${says ?? 'an unknown version'}.`);
    return 1;
  }
  const label = pinned ? `Claude Code ${pinned}, as pinned` : `Claude Code ${says ?? '(it does not say which)'} (${bin})`;
  const ci = Boolean(process.env.GITHUB_ACTIONS);
  console.log(`${label}, in a terminal. Network: ${network}.`);

  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const notes = [];
  for (const d of DIALOGS) {
    if (!(d.name in DRAWN_BY) && !(d.name in NOT_DRAWN)) problems.push(`Nothing in scripts/claude-dialog-check.mjs draws ${d.name}, and nothing says why it cannot. Add it to DRAWN_BY or NOT_DRAWN.`);
  }

  // A release that does not say which it is is held to every dialog.
  const has = (/** @type {string} */ name) => !says || hasDialog(dialog(name), says);
  /** @type {string[]} */
  const newer = DIALOGS.filter((d) => !has(d.name)).map((d) => `Not in ${says}: ${d.name}, which is in releases from ${d.since}. Not asked for.`);

  const started = Date.now();
  const { screens, at, requests, cleanup } = await draw(bin, has);
  // Said, and not counted against the release: leftovers in a temporary
  // directory say nothing about its dialogs.
  if (cleanup) console.log(ci ? `::warning title=Dialog check cleanup::${cleanup}` : `  Cleanup: ${cleanup}`);
  const binary = readFileSync(bin);
  /** @type {string[]} */
  const accounted = [...screens.values()];
  for (const [name, screen] of screens) {
    const found = screenProblems(dialog(name), screen);
    problems.push(...found.problems);
    notes.push(...found.notes);
    const head = `${name}, as drawn by ${DRAWN_BY[/** @type {keyof typeof DRAWN_BY} */ (name)]} (${at.get(name)}s in)`;
    console.log(ci ? `::group::${head}` : `--- ${head}`);
    console.log(screen.replace(/\n+$/, ''));
    if (ci) console.log('::endgroup::');
  }
  /** @type {string[]} */
  const undrawn = [];
  for (const [name, { why, words }] of Object.entries(NOT_DRAWN)) {
    accounted.push(words.join('\n'));
    const gone = words.filter((w) => binary.indexOf(w) < 0);
    if (gone.length) {
      problems.push(`${name.charAt(0).toUpperCase()}${name.slice(1)} is not drawn by this check, and the words its matchers key on are gone from the binary: ${gone.map((w) => `“${w}”`).join(', ')}. Find what it says now.`);
      continue;
    }
    const line = `NOT CHECKED: ${name}. It is not drawn: ${why}. Its words are still in the binary, which says it exists and nothing about how it is drawn.`;
    undrawn.push(line);
    if (ci) console.log(`::warning title=Claude Code dialog not checked::${line}`);
  }
  for (const question of unlistedTrustQuestions(binary, accounted)) {
    problems.push(`A dialog this check does not know asks “${question}”. Add it to DIALOGS with what the fleet should make of it.`);
  }

  const seconds = Math.round((Date.now() - started) / 1000);
  for (const note of notes) console.log(`  ${note}`);
  for (const line of undrawn) console.log(`  ${line}`);
  for (const line of newer) console.log(`  ${line}`);
  console.log(`  ${screens.size} dialogs drawn in ${seconds}s; the model stub answered ${requests} requests.`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### ${label}: dialogs\n\nNetwork: ${network}. ${screens.size} drawn in ${seconds}s.\n\n${[...problems.map((p) => `- **fails**: ${p.split('\n')[0]}`), ...undrawn.map((u) => `- ${u}`)].join('\n')}\n`,
    );
  }
  if (problems.length) {
    console.error(`${label} draws dialogs this fleet gets wrong:`);
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(`${label}: every dialog the fleet watches for that it drew is one the fleet notices, and reads as what it is.`);
  return 0;
}

async function main() {
  const [flag, given] = process.argv.slice(2);
  if (flag === '--isolated') {
    // The second half of the re-run below: inside the namespace, with the
    // binary the first half fetched.
    process.exit(await check(/** @type {string} */ (given), { pinned: process.env.CLAUDE_BIN ? null : claudeCodeVersion(), network: 'none, a network namespace with only its own loopback' }));
  }
  const version = claudeCodeVersion();
  const bin = process.env.CLAUDE_BIN || fetchBinary(version);
  const isolated = canIsolate();
  if (isolated.ok) {
    const r = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', process.execPath, fileURLToPath(import.meta.url), '--isolated', bin], {
      stdio: 'inherit',
    });
    process.exit(r.status ?? 1);
  }
  const network = `not isolated (${isolated.why}); every request but the stub's goes to a proxy at 127.0.0.1:9, where nothing listens, and there is no login, key or token to send`;
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Dialog check not network-isolated::${network}`);
  process.exit(await check(bin, { pinned: process.env.CLAUDE_BIN ? null : version, network }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
