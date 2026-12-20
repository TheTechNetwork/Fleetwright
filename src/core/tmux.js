// The only place in fleetwright that shells out to tmux. Everything is argv-array
// spawnSync — no shell string interpolation anywhere, so a session name can
// never become a command. (Names are validated separately in names.js; this is
// the second layer.)

import { spawnSync } from 'node:child_process';

/**
 * @param {string[]} args
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
export function tmux(args) {
  const r = spawnSync('tmux', args, { encoding: 'utf8' });
  return {
    status: r.status === null ? 1 : r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || (r.error ? r.error.message : ''),
  };
}

/** Is tmux installed and usable at all? Checked once at startup so the failure
 * is a clear message instead of every command silently returning nothing. */
export function tmuxAvailable() {
  return spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;
}

// Exact-match targeting. A bare `-t name` is a PREFIX match in tmux, so a
// session called "api" would happily answer for "api-staging" — and stopping
// the wrong session is not a recoverable mistake.
//
// The two forms differ, which is easy to get wrong: `=name` is a session
// target and works for has-session/kill-session, but pane-targeting commands
// (capture-pane, send-keys) parse their target as session:window.pane, where a
// bare `=name` is read as a PANE name and fails with "can't find pane". Those
// need the session-qualified `=name:`.
/** @param {string} name */
const sessionTarget = (name) => `=${name}`;
/** @param {string} name */
const paneTarget = (name) => `=${name}:`;

/** @param {string} name */
export function hasSession(name) {
  return tmux(['has-session', '-t', sessionTarget(name)]).status === 0;
}

/**
 * Live session names. `=name` exact-match targeting is used everywhere else;
 * here we just list. Returns [] when there is no tmux server running at all
 * (exit 1), which is the normal state on a freshly booted box.
 * @returns {string[]}
 */
export function listSessions() {
  const r = tmux(['list-sessions', '-F', '#{session_name}']);
  if (r.status !== 0) return [];
  return r.stdout
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Start a detached session running `command` under `bash -lc` in `cwd`.
 * bash -lc (login shell) so PATH and the claude credential helper resolve the
 * same way they do for an interactive operator — a plain exec finds neither.
 * @param {{ name: string, cwd: string, command: string, nice?: number }} opts
 */
export function newSession({ name, cwd, command, nice = 0 }) {
  // Under `nice` when asked (config.js sessionNice): everything the session
  // starts inherits it, so its builds yield to the services watching it.
  const lower = Number.isInteger(nice) && nice > 0 ? ['nice', '-n', String(Math.min(19, nice))] : [];
  return tmux(['new-session', '-d', '-s', name, '-c', cwd, ...lower, 'bash', '-lc', command]);
}

/** @param {string} name */
export function killSession(name) {
  return tmux(['kill-session', '-t', sessionTarget(name)]);
}

/**
 * Visible text of a session's pane, including `lines` of scrollback. Used to
 * detect the Remote Control status line and the resume dialog.
 * @param {string} name
 * @param {number} lines
 */
export function capturePane(name, lines = 120) {
  const r = tmux(['capture-pane', '-t', paneTarget(name), '-p', '-S', `-${lines}`]);
  return r.status === 0 ? r.stdout : '';
}

/**
 * @param {string} name
 * @param {string[]} keys tmux key names or literal text
 */
export function sendKeys(name, keys) {
  return tmux(['send-keys', '-t', paneTarget(name), ...keys]);
}

/**
 * The visible screen of a session's pane and none of its scrollback: what is
 * on it NOW. For reading where a session's prompt stands (prompt-state.js),
 * where a dialog that was answered ten lines of scrollback ago must not be
 * read as one that is up.
 *
 * @param {string} name
 */
export function captureScreen(name) {
  const r = tmux(['capture-pane', '-t', paneTarget(name), '-p']);
  return r.status === 0 ? r.stdout : '';
}

/**
 * The same screen with its colours and attributes kept (`-e`), for the one
 * question the plain text cannot answer: whether the words in an input box
 * were typed, or are a dim hint the CLI drew there itself (prompt-state.js,
 * inputIsHint).
 *
 * @param {string} name
 */
export function captureScreenStyled(name) {
  const r = tmux(['capture-pane', '-t', paneTarget(name), '-p', '-e']);
  return r.status === 0 ? r.stdout : '';
}

/**
 * How many bytes go to a pane in one `send-keys`, and how long to wait
 * before the next. MEASURED ON A REAL CLAUDE CODE PANE, not chosen: one burst
 * of 1,200 bytes or more is read as a PASTE, shown as "[Pasted text #1]" and
 * handed to the model wrapped in `<pasted_content>` tags, which is not "as if
 * a person typed it"; bursts of up to 800 arrive as typing. 8,000 bytes in
 * pieces of 64 every 15 ms and of 256 every 30 ms both arrived exact and
 * unwrapped. These sit inside that with room on both sides, and
 * scripts/claude-send-check.mjs holds them against the pinned release.
 */
export const TYPE_PIECE_BYTES = 120;
export const TYPE_GAP_MS = 20;

/**
 * `bytes` cut into pieces of at most `max`, never through the middle of a
 * UTF-8 character: a piece that ended on half of one would hand the pane a
 * byte sequence it has to hold until the next `send-keys`, and a terminal
 * that gives up on it first prints a replacement character.
 *
 * @param {Uint8Array} bytes @param {number} [max]
 * @returns {Uint8Array[]}
 */
export function typingPieces(bytes, max = TYPE_PIECE_BYTES) {
  /** @type {Uint8Array[]} */
  const pieces = [];
  for (let at = 0; at < bytes.length;) {
    let end = Math.min(bytes.length, at + max);
    // Back off continuation bytes (10xxxxxx) until `end` is a boundary.
    while (end < bytes.length && end > at + 1 && (bytes[end] & 0xc0) === 0x80) end--;
    pieces.push(bytes.subarray(at, end));
    at = end;
  }
  return pieces;
}

/**
 * Type bytes into a session's pane, exactly, as keys.
 *
 * `-H`, AND NEVER `-l`. A literal argument has to get past tmux's own
 * reading of it first, and that was measured too: one ending in `;` loses
 * the semicolon (tmux reads it as its command separator), and one beginning
 * with `-` fails as an unknown flag. `-H` takes each byte as two hex digits,
 * so there is nothing in a message for tmux to parse: not a flag, not a key
 * name like `Enter` or `C-c`, not a separator. What a byte MEANS to the
 * program in the pane is that program's business and the caller's to have
 * checked (core/text.js messageProblem, core/messages.js).
 *
 * One `send-keys` per call: pacing the pieces is the caller's, because it is
 * the only one that can wait (typeText).
 *
 * @param {string} name
 * @param {Uint8Array} bytes
 */
export function typeBytes(name, bytes) {
  if (!bytes.length) return { status: 0, stdout: '', stderr: '' };
  return tmux(['send-keys', '-t', paneTarget(name), '-H', ...Array.from(bytes, (b) => b.toString(16).padStart(2, '0'))]);
}

/**
 * Type text into a session's pane the way a person's typing arrives: in
 * small pieces, a moment apart (TYPE_PIECE_BYTES). Resolves false, having
 * stopped, the first time tmux refuses a piece: the session went away, and
 * what was typed so far is all that was.
 *
 * @param {string} name
 * @param {string} text
 * @param {{ sleep?: (ms: number) => Promise<void>, piece?: number, gap?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function typeText(name, text, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), piece = TYPE_PIECE_BYTES, gap = TYPE_GAP_MS } = {}) {
  const pieces = typingPieces(new TextEncoder().encode(text), piece);
  for (let i = 0; i < pieces.length; i++) {
    if (typeBytes(name, pieces[i]).status !== 0) return false;
    if (i + 1 < pieces.length) await sleep(gap);
  }
  return true;
}
