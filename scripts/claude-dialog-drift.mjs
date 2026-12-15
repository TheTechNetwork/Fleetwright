#!/usr/bin/env node
// Dialogs in the pinned Claude Code that nobody has listed, as a model reads
// them (docs/decide-design.md, section D; docs/ci.md).
//
//   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_AI_TOKEN=… node scripts/claude-dialog-drift.mjs
//
// ADVISORY, NEVER GATING. scripts/claude-dialog-check.mjs is the gate: it
// fails when a dialog DIALOGS names is one the matchers would miss. This finds
// the ones DIALOGS does not name, which is how the trust dialog's rewording
// got past everything once. Each component that looks like a dialog (a
// question and a choice-like option among its strings) and holds no DIALOGS
// anchor is asked the fleet's two pinned questions; a confident "asked" with
// a confident kind becomes a GitHub warning annotation and a line in the job
// summary. The model's label is a claim, and a claim does not make a required
// check red, so this exits 0 whatever it finds.
//
// NO SECRETS, NO STEP. A fork's pull request has neither variable, and then
// this prints a notice and does nothing, as apt-repo.yml does. Renovate's
// Claude Code bumps are in-repository, so they get it.
//
// WHAT IS SENT is the component's own string literals, from a public binary:
// nothing of any session, so no mask.

import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DIALOGS } from '../src/fleet/host/claude-dialogs.js';
import { decideRequest, readDecideAnswer, DECIDE_MODEL, DECIDE_P_AWAITING, DECIDE_KIND_CONFIDENCE } from '../src/core/decide-questions.js';
import { claudeCodeVersion, fetchBinary } from './claude-dialog-check.mjs';

/** Larger than any dialog component; a "function" that spans more than this is the bounds finder lost. */
const MAX_FUNCTION = 60_000;
/** More than any release has drawn; past it the walk has lost the plot and says so. */
const MAX_CLUSTERS = 400;
/** What one cluster may send: the same ceiling a host's pane has. */
const MAX_STATE_BYTES = 4096;

/** A string a dialog would offer as a choice. */
const CHOICE_RE = /^(?:\d\.\s+)?(?:Yes|No|Allow|Deny|Continue|Cancel|Exit|Approve|Reject|Trust|Proceed|Skip|Keep|Use)\b/;
/** A question a dialog would ask: prose, ending in a question mark. */
const QUESTION_RE = /^[A-Z][^\n]{8,200}\?$/;

/**
 * Every dialog-shaped component in the binary that holds no DIALOGS anchor,
 * as its string literals.
 *
 * @param {string} source  the CLI binary, read as latin1
 * @returns {{ at: number, strings: string[] }[]}
 */
export function dialogClusters(source) {
  const anchors = DIALOGS.map((d) => d.anchor);
  /** @type {Map<number, string[]>} */
  const seen = new Map();
  for (const m of source.matchAll(/"([A-Z][^"\\\n]{8,200}\?)"/g)) {
    if (!QUESTION_RE.test(m[1])) continue;
    const region = enclosingFunction(source, /** @type {number} */ (m.index));
    if (!region || seen.has(region.start)) continue;
    const code = source.slice(region.start, region.end);
    const strings = literals(code);
    if (!strings.some((s) => CHOICE_RE.test(s.trim()))) continue;
    if (anchors.some((a) => code.includes(a))) continue;
    seen.set(region.start, strings);
    if (seen.size > MAX_CLUSTERS) break;
  }
  return [...seen].map(([at, strings]) => ({ at, strings }));
}

/**
 * The innermost `function` whose body contains `at`.
 *
 * A component in the minified source is a plain function, and its hooks are
 * arrows, so the innermost named function around a dialog's title is the
 * dialog. Braces are counted with strings and template literals skipped; a
 * regex literal holding a quote or a brace would throw the count, and then no
 * function closes around `at` and the dialog is reported missing rather than
 * read from the wrong place.
 *
 * @param {string} source
 * @param {number} at
 * @returns {{ start: number, end: number }|null}
 */
function enclosingFunction(source, at) {
  let from = at;
  for (;;) {
    const start = source.lastIndexOf('function', from);
    if (start < 0 || at - start > MAX_FUNCTION) return null;
    from = start - 1;
    if (/[\w$]/.test(source[start - 1] ?? '') || !/[\s(*]/.test(source[start + 8] ?? '')) continue;
    const paren = source.indexOf('(', start + 8);
    if (paren < 0 || paren > at) continue;
    const params = closing(source, paren, '(', ')');
    if (params < 0 || source[params] !== '{') continue;
    const end = closing(source, params, '{', '}');
    if (end > at) return { start, end };
  }
}

/**
 * The index just past the bracket that closes the one at `open`, or -1.
 *
 * @param {string} source
 * @param {number} open
 * @param {string} left
 * @param {string} right
 */
function closing(source, open, left, right) {
  let depth = 0;
  const limit = Math.min(source.length, open + MAX_FUNCTION);
  for (let i = open; i < limit; i++) {
    const c = source[i];
    if (c === '"' || c === "'" || c === '`') {
      i = pastString(source, i) - 1;
      if (i < 0) return -1;
    } else if (c === left) depth++;
    else if (c === right && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * The index just past the string literal starting at `i`, or 0 when it does
 * not end where a literal can.
 *
 * @param {string} source
 * @param {number} i
 * @returns {number}
 */
function pastString(source, i) {
  const quote = source[i];
  for (let j = i + 1; j < source.length && j - i < MAX_FUNCTION; j++) {
    const c = source[j];
    if (c === '\\') j++;
    else if (c === quote) return j + 1;
    else if (quote === '`' && c === '$' && source[j + 1] === '{') {
      const end = closing(source, j + 1, '{', '}');
      if (end < 0) return 0;
      j = end - 1;
    } else if (quote !== '`' && c === '\n') return 0;
  }
  return 0;
}

/**
 * Every string a stretch of minified source contains, one per line: the words
 * the component can draw, give or take the ones it only logs.
 *
 * @param {string} code
 * @returns {string[]}
 */
function literals(code) {
  /** @type {string[]} */
  const out = [];
  for (const m of code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const raw = m[1] ?? m[2] ?? (m[3] ?? '').replace(/\$\{[^}]*\}/g, ' ');
    const text = raw
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, '\n')
      .replace(/\\(.)/g, '$1');
    if (/[A-Za-z]{2}/.test(text)) out.push(text);
  }
  return out;
}


/** @param {string[]} strings */
function stateOf(strings) {
  let state = '';
  for (const s of strings) {
    const next = state ? `${state}\n${s}` : s;
    if (Buffer.byteLength(next) > MAX_STATE_BYTES) break;
    state = next;
  }
  return state;
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_AI_TOKEN;
  if (!account || !token) {
    console.log('::notice::CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_AI_TOKEN is not set, so the pinned Claude Code was not checked for unlisted dialogs. See docs/ci.md.');
    return;
  }
  const version = claudeCodeVersion();
  const source = readFileSync(process.env.CLAUDE_BIN || fetchBinary(version), 'latin1');
  // NOTHING TO READ IS NOT NOTHING FOUND. From 2.1.339 the binary carries
  // bytecode and no source, so there are no components to walk, and zero
  // found would read as a clean bill.
  if (!/\/\/ Version: \d+\.\d+\.\d+/.test(source)) {
    console.log(`::notice::Claude Code ${version} carries no JavaScript source, only bytecode, so it was not read for unlisted dialogs. scripts/claude-dialog-check.mjs still checks the ones DIALOGS lists, on a screen.`);
    return;
  }
  const clusters = dialogClusters(source);
  if (clusters.length > MAX_CLUSTERS) console.log(`::warning::more than ${MAX_CLUSTERS} dialog-shaped components; only the first were read`);
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${DECIDE_MODEL}`;
  /** @type {string[]} */
  const found = [];
  let failed = 0;
  for (const { strings } of clusters.slice(0, MAX_CLUSTERS)) {
    const state = stateOf(strings);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(decideRequest(state)),
        signal: AbortSignal.timeout(20_000),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 401 || res.status === 403) {
        console.log(`::warning::Workers AI refused the token (HTTP ${res.status}); it needs Account → Workers AI → Read. No dialogs were checked.`);
        return;
      }
      const a = res.ok && body?.success ? readDecideAnswer(body.result) : null;
      if (!a) {
        failed++;
        continue;
      }
      if (a.p >= DECIDE_P_AWAITING && a.kind && (a.confidence ?? 0) >= DECIDE_KIND_CONFIDENCE) {
        const quoted = strings.slice(0, 8).map((s) => JSON.stringify(s.slice(0, 120))).join(', ');
        console.log(`::warning title=Unlisted Claude Code dialog::Claude Code ${version} draws what reads as a ${a.kind} dialog (asked ${a.p.toFixed(2)}, kind ${a.confidence?.toFixed(2)}) that DIALOGS does not list: ${quoted}`);
        found.push(`- **${a.kind}** (asked ${a.p.toFixed(2)}, kind ${a.confidence?.toFixed(2)}): ${quoted}`);
      }
    } catch {
      failed++;
    }
  }
  const head = `Claude Code ${version}: ${clusters.length} dialog-shaped components not in DIALOGS, ${found.length} read as a dialog${failed ? `, ${failed} not answered` : ''}.`;
  console.log(head);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Unlisted Claude Code dialogs\n\n${head}\n\n${found.join('\n')}\n\nA model's reading, not a check: add the ones that are real to DIALOGS in src/fleet/host/claude-dialogs.js.\n`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => {
    // Advisory: a broken drift check is a notice, never a red build.
    console.log(`::warning::the dialog drift check could not run: ${e?.message ?? e}`);
  });
}
