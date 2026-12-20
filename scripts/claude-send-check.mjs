#!/usr/bin/env node
// A message typed into the Claude Code this repository pins, held to what the
// hub assumes about it.
//
//   node scripts/claude-send-check.mjs
//
// `send` (protocol 34) types a person's words into a running session's
// prompt (src/core/messages.js). Everything it does rests on how somebody
// else's terminal program reads keys and draws its screen, and each of those
// was measured before it was relied on: pieces of typing arrive as typing
// and a burst arrives as a paste; a line feed is a line break and not Enter;
// `!` at the start runs a shell command with nobody asked; Esc at a resting
// prompt opens rewind and Esc mid-turn puts the interrupted message back;
// the resting footer in one permission mode has nothing in common with the
// other's. A release that changes any of them changes what a message does,
// and nothing in the suite would notice: the suite's session is a stand-in
// (test/helpers/stand-in-prompt.mjs).
//
// So this is the dialog check's sibling. It fetches the same pinned release
// the same way, runs it in tmux the way the fleet starts a session, with the
// same stub model on loopback and the same nothing to authenticate with
// (scripts/claude-dialog-check.mjs has all of that and why), and drives THE
// HUB'S OWN CODE against it: the queue, the screen reader and the typing in
// src/core, not a copy of them. Then it asks the stub what the model was
// actually sent.
//
// TWO KINDS OF SESSION, because the hub has two kinds of witness:
//
//   - one with no lifecycle hooks, which is every session started outside
//     the sandbox and so every session on a runner (docs/ephemeral-hosts.md).
//     There the screen is all there is, read twice.
//   - one with the hooks a sandboxed session reports through
//     (sandbox/entrypoint.sh), written to a file here instead of a socket.
//
// WHAT FAILS IT, each named in the line that fails:
//
//   screens   the resting and working footers in two permission modes, a
//             permission dialog and the trust dialog are each read as what
//             they are (src/core/prompt-state.js)
//   exact     one line, forty lines and 8,000 bytes reach the model byte for
//             byte, and never as a paste
//   refused   what the hub refuses to send does what the refusal says: a
//             leading `/` runs a command of the CLI's own and reaches no
//             model, a leading `!` runs a shell command with no permission
//             prompt, a trailing backslash is not submitted
//   dialog    nothing is typed into a permission dialog, and the message
//             that waited is typed once it is answered
//   working   a message sent mid-turn waits, and is its own turn afterwards
//   interrupt Esc is not pressed at rest; mid-turn it is, once, and the
//             message the CLI puts back keeps the new one under it; with a
//             tool running, the tool is gone and the message goes in alone
//   hooks     with hooks, `delivered` is the session's own UserPromptSubmit
//
// It bills nothing and reaches nothing: see the dialog check's header.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { newSession, sendKeys, tmux, hasSession, captureScreen, captureScreenStyled, typeText } from '../src/core/tmux.js';
import { promptState, inputBox } from '../src/core/prompt-state.js';
import { Messages, notAMessage } from '../src/core/messages.js';
import { phaseFor } from '../src/core/activity.js';
import { claudeCodeVersion, fetchBinary, canIsolate, makeWorld, endRun, versionOf, EXITED } from './claude-dialog-check.mjs';

/** Longest a first draw may take: a cold start of a 300 MB binary on a shared runner. */
const FIRST_DRAW_MS = 120_000;
/** Longest anything else may take. */
const STEP_MS = 45_000;

/** A command that runs until it is stopped, and that `pgrep -f` can find by the file it waits for. */
const WAITS = 'until [ -e fleetwright-never-made ]; do sleep 1; done';

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The waits a message can ask the model stub for, each by the word that asks
 * and each a constant here. `SLOW<ms>` in a message's last line names one.
 *
 * A TABLE, AND NOT THE NUMBER IN THE MESSAGE. The stub used to read the
 * digits after SLOW out of the request it was sent and wait that long, which
 * is a timer whose length a request chooses. It is a stub on loopback that
 * only this script talks to, and it is still the wrong shape: so the word is
 * looked up, the wait is this table's own number, and a SLOW word that is
 * not here waits for nothing and fails the check by name (`unknownWaits`),
 * because it is a typing mistake in this file.
 */
const WAITS_MS = Object.freeze(/** @type {Array<[string, number]>} */ ([
  ['SLOW5000', 5_000],
  ['SLOW6000', 6_000],
  ['SLOW30000', 30_000],
]));

/**
 * A model that answers by what the person's last line says, and writes down
 * every message a person sent it. `SLOW<ms>` waits that long first, for the
 * waits WAITS_MS lists and no other;
 * `TOOLSLEEP` runs a command that waits for a file nobody makes (a plain
 * `sleep 40` is a command the pinned release refuses to run); `ASKPERM` runs a command that needs
 * permission. Anything else, and anything after a tool has answered: "Done."
 */
async function startStub() {
  /** What each request's person said, when it is a turn of theirs. @type {Array<{ text: string, bytes: number }>} */
  const heard = [];
  /** SLOW words a message used that WAITS_MS does not list. @type {string[]} */
  const unknownWaits = [];
  let requests = 0;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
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
      const content = (/** @type {any} */ m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content) }]);
      // WHAT THE PERSON SAID, when this request is the start of a turn of
      // theirs: the last text of the last message, when that message is a
      // user's. Claude Code puts a new prompt in the same user message as
      // the result of a tool call that was refused or interrupted, so "the
      // last user message with no tool result" is not it. Not the CLI's own
      // texts (a reminder, an interruption notice, the output of a `!`
      // command), and not a request the CLI makes for itself (a title).
      // A release may close the list with a message of its own in the role
      // `system` (2.1.353 does, on a session's first request: its
      // "# Environment" note), so the last message that is not one.
      const last = (ask.messages ?? []).findLast((/** @type {any} */ m) => m.role !== 'system');
      const texts = (last?.role === 'user' ? content(last) : [])
        .filter((/** @type {any} */ c) => c.type === 'text')
        .map((/** @type {any} */ c) => String(c.text))
        .filter((/** @type {string} */ t) => !/^<system-reminder>|^\[Request interrupted|^<bash-(?:input|stdout|stderr)>|^<local-command/.test(t));
      const said = texts.at(-1) ?? '';
      const own = !said || /^<tools-used-before-summary>|^<session>|Write the title/.test(said);
      if (!own) heard.push({ text: said, bytes: Buffer.byteLength(said) });
      const lastLine = said.split('\n').at(-1) ?? '';
      // Which wait was asked for, if any: the word is matched against the
      // table, and how long to wait is the table's number, never the word's.
      const asked = /\bSLOW\d+\b/.exec(lastLine)?.[0] ?? null;
      const wait = WAITS_MS.find(([word]) => word === asked) ?? null;
      if (asked && !wait && !own) unknownWaits.push(asked);
      if (wait && !own) await sleep(wait[1]);
      const offered = new Set((ask.tools ?? []).map((/** @type {any} */ t) => t.name));
      /** @type {[string, object]|null} */
      let call = null;
      if (!own && offered.has('Bash')) {
        if (/TOOLSLEEP/.test(lastLine)) call = ['Bash', { command: WAITS, description: 'Wait' }];
        else if (/ASKPERM/.test(lastLine)) call = ['Bash', { command: 'touch fleetwright-send-check', description: 'Create an empty file' }];
      }
      if (process.env.SEND_CHECK_DUMP) {
        appendFileSync(process.env.SEND_CHECK_DUMP, `${JSON.stringify({ n: requests, model: ask.model, tools: offered.size, last: last?.role, blocks: (last ? content(last) : []).map((/** @type {any} */ c) => `${c.type}:${String(c.text ?? c.content ?? '').slice(0, 160)}`), said: said.slice(0, 160), own, call })}\n`);
      }
      const block = call ? { type: 'tool_use', id: `toolu_send_check_${requests}`, name: call[0], input: call[1] } : { type: 'text', text: 'Done.' };
      const stop = block.type === 'tool_use' ? 'tool_use' : 'end_turn';
      // Each answer has an id of its own: the CLI keeps one assistant message
      // per id, and with one id for all it sent every later turn as one user
      // message of many texts.
      const usage = { input_tokens: 1, output_tokens: 1 };
      if (!ask.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `msg_send_check_${requests}`, type: 'message', role: 'assistant', model: ask.model, content: [block], stop_reason: stop, usage }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (/** @type {string} */ type, /** @type {object} */ data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', { message: { id: `msg_send_check_${requests}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage } });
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
  return { port: address.port, heard, unknownWaits, requests: () => requests, close: () => server.close() };
}

/**
 * @param {string} bin
 * @param {{ pinned: string|null, network: string }} how
 */
async function check(bin, { pinned, network }) {
  const says = versionOf(bin);
  if (pinned && says !== pinned) {
    console.error(`Fetched Claude Code ${pinned} and the binary says it is ${says ?? 'an unknown version'}.`);
    return 1;
  }
  const label = pinned ? `Claude Code ${pinned}, as pinned` : `Claude Code ${says ?? '(it does not say which)'} (${bin})`;
  const ci = Boolean(process.env.GITHUB_ACTIONS);
  console.log(`${label}, sent messages in a terminal. Network: ${network}.`);

  const stub = await startStub();
  // TWO WORLDS: one with no settings, and one whose settings register the
  // hooks a sandboxed session reports through, appended to a file. The
  // second starts in another permission mode, for its footer.
  const plain = makeWorld(bin, stub.port);
  const hooksLog = path.join(plain.dirs.root, 'hooks.log');
  const hook = (/** @type {string} */ event, /** @type {string} */ detail = '') => ({ hooks: [{ type: 'command', command: `printf '%s %s %s\\n' ${event} "$(date +%s%3N)" '${detail}' >> '${hooksLog}'` }] });
  const hooked = makeWorld(bin, stub.port, {
    mode: 'acceptEdits',
    settings: {
      hooks: {
        UserPromptSubmit: [hook('UserPromptSubmit')],
        PostToolUse: [hook('PostToolUse')],
        Stop: [hook('Stop')],
        Notification: [{ matcher: 'idle_prompt', ...hook('Notification', 'idle_prompt') }, { matcher: 'permission_prompt', ...hook('Notification', 'permission_prompt') }],
      },
    },
  });
  process.env.TMUX_TMPDIR = plain.dirs.tmp;
  delete process.env.TMUX;
  const abandon = () => void tmux(['kill-server']);
  process.on('exit', abandon);

  /** The hooks the hooked session has fired, oldest first. */
  const hooksFired = () => (existsSync(hooksLog) ? readFileSync(hooksLog, 'utf8').split('\n').filter(Boolean).map((l) => {
    const [event, at, detail] = l.split(' ');
    return { event, at: Number(at), detail: detail || null };
  }) : []);

  /** @type {string[]} */
  const problems = [];
  /** @type {string[]} */
  const passed = [];
  /** @param {string} what @param {boolean} ok @param {string} [detail] */
  const hold = (what, ok, detail = '') => {
    if (ok) passed.push(what);
    else problems.push(`${what}${detail ? `\n      ${detail.split('\n').join('\n      ')}` : ''}`);
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok && detail) console.log(detail.split('\n').slice(0, 30).map((l) => `         ${l}`).join('\n'));
    return ok;
  };
  /** @param {string} name @param {string} title */
  const show = (name, title) => {
    console.log(ci ? `::group::${title}` : `--- ${title}`);
    console.log(captureScreen(name).replace(/\n+$/, ''));
    if (ci) console.log('::endgroup::');
  };
  /** @param {string} name */
  const state = (name) => promptState(captureScreen(name), captureScreenStyled(name));
  /** @param {string} name @param {(s: import('../src/core/prompt-state.js').PromptState) => boolean} is @param {number} [ms] */
  const until = async (name, is, ms = STEP_MS) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
      if (captureScreen(name).includes(EXITED)) return false;
      if (is(state(name))) return true;
    }
    return is(state(name));
  };

  // THE HUB'S OWN QUEUE, on the real pane. What it is told of a session is
  // what the session manager would tell it: running, Claude Code, and for
  // the hooked session what its hooks last said.
  const queue = (/** @type {boolean} */ withHooks) => new Messages({
    pane: { screen: captureScreen, styled: captureScreenStyled, type: (n, t) => typeText(n, t), key: (n, k) => void sendKeys(n, [k]) },
    look: (name) => {
      const fired = withHooks ? hooksFired() : [];
      const phased = fired.filter((h) => phaseFor(h.event, h.detail)).at(-1);
      return {
        running: hasSession(name), engine: 'claude-code', starting: false, choosing: false,
        phase: phased ? phaseFor(phased.event, phased.detail) : null,
        submitAt: fired.filter((h) => h.event === 'UserPromptSubmit').at(-1)?.at ?? null,
      };
    },
    timers: false,
  });
  const direct = queue(false);
  const withHooks = queue(true);
  /** What the model has heard since `from`. @param {number} from */
  const since = (from) => stub.heard.slice(from).map((h) => h.text);
  // The hub says `delivered` when the SESSION has taken the message, which
  // is before the session's request reaches a model: the first of a session
  // is a second or two behind. So what the model heard is waited for.
  /** @param {number} from @param {number} count @param {number} [ms] */
  const heardBy = async (from, count, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end && stub.heard.length - from < count; await sleep(150));
    return since(from);
  };

  try {
    newSession({ name: 'direct', cwd: plain.dirs.trusted, command: plain.command() });
    newSession({ name: 'tools', cwd: plain.dirs.workspace, command: plain.command(' --allowedTools Bash') });
    newSession({ name: 'unopened', cwd: plain.dirs.unopened, command: plain.command() });
    newSession({ name: 'hooked', cwd: hooked.dirs.trusted, command: hooked.command() });
    const up = await Promise.all(['direct', 'tools', 'hooked'].map((n) => until(n, (s) => s === 'resting', FIRST_DRAW_MS)));
    if (!up.every(Boolean)) {
      for (const n of ['direct', 'tools', 'hooked']) show(n, `${n}, which never reached a resting prompt`);
      problems.push('A session never reached a resting prompt, so nothing could be sent. The screens above are what stood there instead.');
      throw new Error('not up');
    }

    // ── screens ─────────────────────────────────────────────────────────────
    console.log('screens: what the hub reads before it types');
    show('direct', 'a resting prompt, permission mode default');
    show('hooked', 'a resting prompt, permission mode acceptEdits');
    hold('a resting prompt in permission mode default reads as resting', state('direct') === 'resting', captureScreen('direct'));
    hold('a resting prompt in permission mode acceptEdits reads as resting', state('hooked') === 'resting', captureScreen('hooked'));
    // THE TRUST DIALOG. Whether its wording is one the watcher knows is the
    // dialog check's to fail on. What is held HERE is narrower and is the
    // thing a message depends on: a screen with that dialog on it is never
    // read as a prompt to type into, whatever it is read as.
    await until('unopened', (s) => s === 'asking', 20_000);
    const trust = state('unopened');
    show('unopened', 'the workspace trust dialog');
    hold('the workspace trust dialog is not read as a prompt to type into', trust === 'asking' || trust === 'unknown', `read as ${trust}\n${captureScreen('unopened')}`);
    if (trust === 'unknown') console.log('  note: this release words its trust dialog in a way the watcher’s patterns do not know, so a message there waits for a prompt it can read rather than behind a question. The dialog check is what fails for the wording.');
    const before = captureScreen('unopened');
    const atTrust = await direct.send({ name: 'unopened', text: 'hello', by: 'check' });
    await sleep(500);
    hold('a message for a session at the trust dialog waits, and not a key reaches the dialog', atTrust.sent === 'queued' && (atTrust.why === 'asking' || atTrust.why === 'unseen') && captureScreen('unopened') === before, JSON.stringify(atTrust));
    direct.drop('unopened', 'stopped');

    // ── exact ───────────────────────────────────────────────────────────────
    console.log('exact: what the model receives is what was sent');
    const forty = Array.from({ length: 40 }, (_, i) => `line ${i + 1} of forty; with a semicolon`).join('\n');
    const cases = /** @type {Array<[string, string]>} */ ([
      ['one line', 'Say hello; -v is not a flag, and "quotes" $HOME `stay` as they are — naïve ✓'],
      ['forty lines', forty],
      ['8,000 bytes', `eight thousand bytes ${'word '.repeat(1595)}ENDS`],
    ]);
    for (const [what, text] of cases) {
      const from = stub.heard.length;
      const r = await direct.send({ name: 'direct', text, by: 'check' });
      const got = await heardBy(from, 1);
      hold(`${what}: the hub says delivered, confirmed by the session's screen`, r.ok && r.sent === 'delivered', JSON.stringify(r));
      hold(`${what}: the model received exactly the message, once`, got.length === 1 && got[0] === text, `received ${got.length} message(s); the first ${JSON.stringify((got[0] ?? '').slice(0, 120))}… of ${Buffer.byteLength(got[0] ?? '')} bytes, wanted ${Buffer.byteLength(text)}`);
      hold(`${what}: it arrived as typing, not as a paste`, !got.some((g) => /pasted_content|\[Pasted text/.test(g)), (got[0] ?? '').slice(0, 200));
      await until('direct', (s) => s === 'resting');
    }
    show('direct', 'after three messages');

    // ── refused ─────────────────────────────────────────────────────────────
    // Typed here past the hub's own refusal, to hold the refusal's SENTENCE
    // to the truth: if a release stops treating these as commands, the
    // refusal is wrong and should go.
    console.log('refused: what the hub will not send does what its refusal says');
    hold('the hub refuses a message that starts with /, one that starts with !, and one that ends with a backslash',
      Boolean(notAMessage('claude-code', '/status', 'x')) && Boolean(notAMessage('claude-code', '  /status', 'x')) && Boolean(notAMessage('claude-code', '!ls', 'x')) && Boolean(notAMessage('claude-code', 'unfinished\\', 'x'))
      && notAMessage('claude-code', 'a path like /tmp and a shout! are words', 'x') === null);
    {
      const from = stub.heard.length;
      await typeText('direct', '/status');
      await sleep(600);
      sendKeys('direct', ['Enter']);
      await sleep(2_500);
      show('direct', 'after "/status" was typed and Enter pressed');
      hold('a leading / ran a command of the CLI’s own: no model was asked', since(from).length === 0, JSON.stringify(since(from)));
      for (let i = 0; i < 4 && state('direct') !== 'resting'; i++) {
        sendKeys('direct', ['Escape']);
        await sleep(900);
      }
      // Esc at rest may have opened rewind; one more closes it.
      if (state('direct') !== 'resting') sendKeys('direct', ['Escape']);
      hold('and the session is back at a resting prompt after it', await until('direct', (s) => s === 'resting', 15_000), captureScreen('direct'));
    }
    {
      const from = stub.heard.length;
      const made = path.join(plain.dirs.trusted, 'fleetwright-bang');
      await typeText('direct', '!touch fleetwright-bang');
      await sleep(600);
      sendKeys('direct', ['Enter']);
      let asked = false;
      for (const end = Date.now() + 10_000; Date.now() < end && !existsSync(made); await sleep(200)) asked = asked || state('direct') === 'asking';
      show('direct', 'after "!touch fleetwright-bang" was typed and Enter pressed');
      hold('a leading ! ran a shell command at once, in a session started in permission mode default, with no permission asked and no turn of a model’s', existsSync(made) && !asked && since(from).length === 0, `file made: ${existsSync(made)}; a permission dialog came up: ${asked}; model heard ${JSON.stringify(since(from))}`);
      for (let i = 0; i < 3 && state('direct') !== 'resting'; i++) {
        sendKeys('direct', ['Escape']);
        await sleep(900);
      }
      await until('direct', (s) => s === 'resting', 15_000);
    }
    {
      const from = stub.heard.length;
      await typeText('direct', 'this line is not finished\\');
      await sleep(500);
      sendKeys('direct', ['Enter']);
      await sleep(2_000);
      const box = inputBox(captureScreen('direct'));
      show('direct', 'after a line ending in a backslash was typed and Enter pressed');
      hold('a trailing backslash was not submitted: the words are still in the prompt and no model was asked', since(from).length === 0 && Boolean(box && box.text.includes('this line is not finished')), `box: ${JSON.stringify(box?.text)}; model heard ${JSON.stringify(since(from))}`);
      // Clear it: Ctrl-U a line at a time, then whatever Esc leaves.
      for (let i = 0; i < 6 && state('direct') !== 'resting'; i++) {
        sendKeys('direct', ['C-u']);
        sendKeys('direct', ['BSpace']);
        await sleep(300);
      }
      hold('and the prompt is empty again once it is cleared', await until('direct', (s) => s === 'resting', 10_000), captureScreen('direct'));
    }

    // ── dialog ──────────────────────────────────────────────────────────────
    console.log('dialog: nothing is typed into a question');
    {
      const asked = await direct.send({ name: 'direct', text: 'Create the file here. ASKPERM', by: 'check' });
      hold('a message that makes the session ask for permission is itself delivered', asked.sent === 'delivered', JSON.stringify(asked));
      const up2 = await until('direct', (s) => s === 'asking');
      show('direct', 'the Bash permission dialog');
      hold('the Bash permission dialog reads as asking', up2, captureScreen('direct'));
      // The dialog, from its question down: the rows a key would change.
      const dialogRows = () => {
        const rows = captureScreen('direct').replace(/\n+$/, '').split('\n');
        const at = rows.findLastIndex((r) => /Do you want to proceed/.test(r));
        return at < 0 ? null : rows.slice(at).join('\n');
      };
      const before = dialogRows();
      const from = stub.heard.length;
      // `2` first: typed into this dialog, it would choose an option.
      const waits = await direct.send({ name: 'direct', text: '2 is not my answer. Carry on with the docs.', by: 'check' });
      const urgent = await direct.send({ name: 'direct', text: 'Stop. Do the tests first.', by: 'check', interrupt: true });
      await sleep(1_500);
      hold('a message sent while it asks waits behind the answer', waits.sent === 'queued' && waits.why === 'asking' && waits.position === 1, JSON.stringify(waits));
      hold('an interrupt sent while it asks presses no Esc, which would answer the question, and waits first in line', urgent.sent === 'queued' && urgent.interrupted === false && urgent.position === 1, JSON.stringify(urgent));
      hold('and the dialog is exactly as it was: not a key reached it', before !== null && dialogRows() === before && state('direct') === 'asking', captureScreen('direct'));
      // Somebody answers it: dismissed, as the dialog check dismisses it.
      sendKeys('direct', ['Escape']);
      hold('once it is answered the session is back at its prompt', await until('direct', (s) => s === 'resting'), captureScreen('direct'));
      await direct.tick();
      await until('direct', (s) => s === 'resting');
      await direct.tick();
      await until('direct', (s) => s === 'resting');
      hold('and the two that waited are typed, each its own turn, the interrupt’s first', JSON.stringify(since(from)) === JSON.stringify(['Stop. Do the tests first.', '2 is not my answer. Carry on with the docs.']), JSON.stringify(since(from)));
    }

    // ── working ─────────────────────────────────────────────────────────────
    console.log('working: a message sent mid-turn waits for the prompt');
    {
      const from = stub.heard.length;
      const slow = await direct.send({ name: 'direct', text: 'Think about it. SLOW6000', by: 'check' });
      const busy = await until('direct', (s) => s === 'working', 10_000);
      show('direct', 'working, permission mode default');
      hold('a session mid-turn reads as working', slow.ok && busy, captureScreen('direct'));
      const waits = await direct.send({ name: 'direct', text: 'And then tidy up.', by: 'check' });
      hold('a message sent while it works is queued, next in line, and nothing is typed', waits.sent === 'queued' && waits.why === 'working' && waits.position === 1 && since(from).length === 1, `${JSON.stringify(waits)}; heard ${JSON.stringify(since(from))}`);
      await until('direct', (s) => s === 'resting');
      await direct.tick();
      await until('direct', (s) => s === 'resting');
      hold('and it is typed, as a turn of its own, once the session is back at its prompt', JSON.stringify(since(from)) === JSON.stringify(['Think about it. SLOW6000', 'And then tidy up.']), JSON.stringify(since(from)));
    }

    // ── interrupt ───────────────────────────────────────────────────────────
    console.log('interrupt: Esc only while working');
    {
      const from = stub.heard.length;
      const calm = await direct.send({ name: 'direct', text: 'Nothing to interrupt here.', by: 'check', interrupt: true });
      hold('an interrupt at a resting prompt presses no Esc (it would open rewind) and the message is delivered', calm.sent === 'delivered' && calm.interrupted === false && state('direct') === 'resting' && since(from).length === 1, `${JSON.stringify(calm)}; now ${state('direct')}`);
    }
    {
      // BEFORE ANY TOOL RAN: the CLI takes the interrupted message back out
      // of the conversation and into its input. The correction goes under it.
      const from = stub.heard.length;
      await direct.send({ name: 'direct', text: 'Refactor all of it. SLOW30000', by: 'check' });
      await until('direct', (s) => s === 'working', 10_000);
      const r = await direct.send({ name: 'direct', text: 'Only the parser.', by: 'check', interrupt: true });
      show('direct', 'after an interrupt mid-turn, before any tool ran');
      hold('an interrupt mid-turn presses Esc and the message is delivered', r.ok && r.sent === 'delivered' && r.interrupted === true, JSON.stringify(r));
      const got = since(from);
      hold('the model then receives the message it was interrupted on with the new one under it', got.at(-1) === 'Refactor all of it. SLOW30000\n\nOnly the parser.' || got.at(-1) === 'Only the parser.', JSON.stringify(got));
      if (got.at(-1) === 'Only the parser.') console.log('  note: this release did not put the interrupted message back in its input; the new one went in alone.');
      // The turn it starts is slow again by its first line; stop it.
      await sleep(800);
      if (state('direct') === 'working') sendKeys('direct', ['Escape']);
      await sleep(1_200);
      for (let i = 0; i < 8 && state('direct') !== 'resting'; i++) {
        sendKeys('direct', ['C-u']);
        sendKeys('direct', ['BSpace']);
        await sleep(300);
      }
      await until('direct', (s) => s === 'resting', 15_000);
    }
    {
      // WHILE A TOOL RUNS: the tool's process is gone, and the input is empty.
      const from = stub.heard.length;
      const tools = new Messages({ pane: direct.pane, look: direct.look, timers: false });
      await tools.send({ name: 'tools', text: 'Wait a while. TOOLSLEEP', by: 'check' });
      const sleeping = async () => spawnSync('pgrep', ['-f', 'fleetwright-never-made'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).length > 0;
      for (const end = Date.now() + 20_000; Date.now() < end && !(await sleeping()); await sleep(250));
      show('tools', 'a tool running');
      hold('a session running a tool reads as working', (await sleeping()) && state('tools') === 'working', captureScreen('tools'));
      const r = await tools.send({ name: 'tools', text: 'Never mind that. Say done.', by: 'check', interrupt: true });
      await sleep(1_500);
      hold('an interrupt while a tool runs stops the tool and the message is delivered alone', r.sent === 'delivered' && r.interrupted === true && !(await sleeping()) && since(from).at(-1) === 'Never mind that. Say done.', `${JSON.stringify(r)}; the command still running: ${await sleeping()}; heard ${JSON.stringify(since(from))}`);
    }

    // ── hooks ───────────────────────────────────────────────────────────────
    console.log('hooks: the session’s own word');
    {
      const from = stub.heard.length;
      const fired = hooksFired().length;
      const r = await withHooks.send({ name: 'hooked', text: 'Say hello.\nOn two lines.', by: 'check' });
      await heardBy(from, 1);
      await until('hooked', (s) => s === 'resting');
      await sleep(800);
      const events = hooksFired().slice(fired).map((h) => h.event);
      hold('with hooks, a message typed at rest is delivered and the model receives it', r.sent === 'delivered' && JSON.stringify(since(from)) === JSON.stringify(['Say hello.\nOn two lines.']), `${JSON.stringify(r)}; heard ${JSON.stringify(since(from))}`);
      hold('and the session fired UserPromptSubmit for it, then Stop', events[0] === 'UserPromptSubmit' && events.includes('Stop'), JSON.stringify(events));
      show('hooked', 'working footer is gone, permission mode acceptEdits');
      const slow = await withHooks.send({ name: 'hooked', text: 'Slowly. SLOW5000', by: 'check' });
      const busy = await until('hooked', (s) => s === 'working', 10_000);
      show('hooked', 'working, permission mode acceptEdits');
      hold('a session mid-turn in permission mode acceptEdits reads as working', slow.ok && busy, captureScreen('hooked'));
      const waits = await withHooks.send({ name: 'hooked', text: 'After that.', by: 'check' });
      hold('and a message sent then is queued', waits.sent === 'queued' && waits.why === 'working', JSON.stringify(waits));
      await until('hooked', (s) => s === 'resting');
      // Its Stop says it is back; the hub drains on that, with no second look.
      for (const end = Date.now() + 10_000; Date.now() < end && hooksFired().at(-1)?.event !== 'Stop'; await sleep(200));
      await withHooks.drain('hooked');
      await until('hooked', (s) => s === 'resting');
      hold('which is typed when its own Stop says it is back at its prompt', since(from).at(-1) === 'After that.', JSON.stringify(since(from)));
    }
  } catch (e) {
    if (/** @type {Error} */ (e).message !== 'not up') problems.push(`The check itself failed: ${/** @type {Error} */ (e).stack}`);
  }

  hold('every wait this check asked its model stub for is one the stub has', stub.unknownWaits.length === 0, `not in WAITS_MS: ${stub.unknownWaits.join(', ')}`);
  for (const q of [direct, withHooks]) q.close();
  const requests = stub.requests();
  const cleanup = [await endRun(hooked.dirs), await endRun(plain.dirs)].filter(Boolean);
  for (const c of cleanup) console.log(ci ? `::warning title=Send check cleanup::${c}` : `  Cleanup: ${c}`);
  stub.close();
  process.removeListener('exit', abandon);
  console.log(`  ${passed.length} held, ${problems.length} did not; the model stub answered ${requests} requests.`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${label}: a message typed into a session\n\nNetwork: ${network}. ${passed.length} held.\n\n${problems.map((p) => `- **fails**: ${p.split('\n')[0]}`).join('\n')}\n`);
  }
  if (problems.length) {
    console.error(`${label} does not take a message the way the hub assumes:`);
    for (const p of problems) console.error(`  ${p}`);
    console.error('What the hub does is in src/core/messages.js and src/core/prompt-state.js; each measurement it rests on is named there.');
    return 1;
  }
  console.log(`${label}: a message typed by the hub reaches the model as written, waits where it must, and is never typed into a question.`);
  return 0;
}

async function main() {
  const [flag, given] = process.argv.slice(2);
  if (flag === '--isolated') {
    process.exit(await check(/** @type {string} */ (given), { pinned: process.env.CLAUDE_BIN ? null : claudeCodeVersion(), network: 'none, a network namespace with only its own loopback' }));
  }
  const version = claudeCodeVersion();
  const bin = process.env.CLAUDE_BIN || fetchBinary(version);
  const isolated = canIsolate();
  if (isolated.ok) {
    const r = spawnSync('unshare', ['--user', '--map-root-user', '--net', '--', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', process.execPath, fileURLToPath(import.meta.url), '--isolated', bin], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  const network = `not isolated (${isolated.why}); every request but the stub's goes to a proxy at 127.0.0.1:9, where nothing listens, and there is no login, key or token to send`;
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Send check not network-isolated::${network}`);
  process.exit(await check(bin, { pinned: process.env.CLAUDE_BIN ? null : version, network }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
