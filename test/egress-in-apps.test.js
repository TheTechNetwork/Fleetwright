// What both phones say a machine's sessions, and each session, can reach on
// the internet (docs/egress.md, src/fleet/protocol/egress.js).
//
//   node --test test/egress-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI, and each phone's own test (EgressTests.swift, EgressTest.kt) runs the
// choice of row and line. What this holds:
//
//   1. THE SAME WORDS ON BOTH PHONES. Every sentence a person reads about it,
//      in Egress.swift and Egress.kt, as the build contract's §5 fixed them:
//      the machine page's section, row and sentence, the session's line and
//      New session's. A phone that drifted by a word would tell two people
//      holding two phones two different things about the same machine.
//   2. EVERY WORD A MACHINE CAN SEND, HANDLED ON BOTH. Each of EGRESS_FACTS
//      and each reason a phone words (`docker`, `args`) is named in both
//      files, and Android keeps exactly the protocol's lists when it reads a
//      machine's report, so a word the protocol adds fails here first rather
//      than reading as Unknown on one phone and something else on the other.
//   3. THE SESSION'S LINE IS NEVER DROPPED ON THE WAY: every Android caller
//      of the session's page hands it the machine's word, without which the
//      line is silently never drawn.
//
// The observe and docker words are here although no machine sends them yet:
// both phones word every fact the protocol fixes, so the day a machine sends
// one there is nothing to ship first. An interpolation is read as `{}`
// whatever it names, so renaming a variable changes nothing here and
// changing a sentence does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { EGRESS_FACTS, EGRESS_SOURCES, EGRESS_WHY } from '../src/fleet/protocol/egress.js';
import { androidSources } from './helpers/android-sources.js';

const IOS_FILE = 'apps/ios/Fleetwright/Egress.swift';
const ANDROID_FILE = 'apps/android/app/src/main/java/network/thetech/fleetwright/Egress.kt';

/** A phone's Egress file. The iOS one arrives in its own pull request, merged before this one. */
function source(/** @type {string} */ path) {
  assert.ok(existsSync(path), `${path} is missing: the words live there on that phone`);
  return readFileSync(path, 'utf8');
}

/**
 * Every string literal in a source, with each interpolation (`\(…)` in Swift,
 * `${…}` and `$name` in Kotlin) read as `{}`.
 * @param {string} src
 */
function literals(src) {
  /** @type {Set<string>} */
  const out = new Set();
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '"' || src[i - 1] === '\\') continue;
    let text = '';
    let j = i + 1;
    while (j < src.length && src[j] !== '"' && src[j] !== '\n') {
      const open = src.startsWith('\\(', j) ? ['(', ')'] : src.startsWith('${', j) ? ['{', '}'] : null;
      if (open) {
        let depth = 1;
        j += 2;
        while (j < src.length && depth > 0) {
          if (src[j] === open[0]) depth += 1;
          else if (src[j] === open[1]) depth -= 1;
          else if (src[j] === '"') {
            j += 1;
            while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
          }
          j += 1;
        }
        text += '{}';
        continue;
      }
      const bare = /^\$[A-Za-z_]\w*/.exec(src.slice(j, j + 64));
      if (bare) {
        text += '{}';
        j += bare[0].length;
        continue;
      }
      if (src[j] === '\\') {
        text += src[j + 1] ?? '';
        j += 2;
        continue;
      }
      text += src[j];
      j += 1;
    }
    out.add(text);
    i = j;
  }
  return out;
}

// The words as fixed (CONTRACT §5), `{}` where the phone puts the machine's
// name. The em dash is the product's joint between a thing and its
// qualification (CLAUDE.md, "The one rule we do not follow").
const WORDS = [
  // E1-E6: the machine page's section and its row.
  'Internet for sessions',
  'Limited', 'Watched', 'Open', 'No sandbox', 'Unknown',
  // E7, E19, E8, E20, E21, E9, E10: the sentence under the row.
  'Sessions here reach only the sites allowed for them.',
  'Nothing through this machine’s proxy is blocked yet; each session lists what a list would block.',
  'Sessions here can reach any site on the internet.',
  'Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman.',
  'Sessions here can reach any site: this machine’s configuration gives them network access of their own.',
  'Sessions here run without a container, so nothing here limits what they reach.',
  'This machine has not said what its sessions can reach. Update fleetwright on it.',
  // E11, E22: the mechanism, once, where something limits or watches.
  'Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only.',
  'A tool that skips the proxy, like ssh, cannot reach the internet here, even while nothing is blocked.',
  // E12-E18: a session's page.
  'Internet: limited',
  'Internet: watched',
  'Internet: open',
  'Internet: not limited',
  'Internet: unknown',
  'Internet: open — started before this machine limited it, and limited when it restarts',
  'Internet: limited — started before this machine opened it, and open when it restarts',
  // S1a-S1e: New session, beside the permission mode.
  'Internet: limited on {}',
  'Internet: watched on {}',
  'Internet: open on {}',
  'Internet: not limited — {} runs sessions without a container',
  'Internet: unknown on {}',
];

test('both phones say every sentence about what sessions reach on the internet in the same words', () => {
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const said = literals(source(path));
    for (const words of WORDS) assert.ok(said.has(words), `${name} does not say "${words}" in ${path}`);
  }
});

test('both phones handle every word a machine can send, and Android reads exactly the protocol’s', () => {
  // The reasons a phone words; `machines` is reserved and said as plain open.
  const worded = EGRESS_WHY.filter((w) => w !== 'machines');
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const src = source(path);
    for (const word of [...EGRESS_FACTS, ...worded]) {
      // A quoted word, or an enum case of that name in Swift.
      assert.match(src, new RegExp(`"${word}"|\\bcase \\.?${word}\\b`), `${name} does not handle "${word}" in ${path}`);
    }
  }
  /** The quoted words in the list after `marker`. */
  const list = (/** @type {string} */ src, /** @type {string} */ marker) => {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, `${marker} is gone from Egress.kt`);
    const m = /listOf\(([^)]*)\)/.exec(src.slice(at));
    return [...String(m?.[1]).matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  };
  const K = source(ANDROID_FILE);
  assert.deepEqual(list(K, 'val FACTS'), [...EGRESS_FACTS]);
  assert.deepEqual(list(K, 'val SOURCES'), [...EGRESS_SOURCES]);
  assert.deepEqual(list(K, 'val WHYS'), [...EGRESS_WHY]);
});

test('Android: every caller of a session’s page hands it its machine’s word', () => {
  const src = androidSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const calls = [];
  for (let at = src.indexOf('SessionSheet('); at >= 0; at = src.indexOf('SessionSheet(', at + 1)) {
    if (/fun\s+$/.test(src.slice(Math.max(0, at - 8), at))) continue;
    let depth = 0;
    let end = at + 'SessionSheet'.length;
    for (; end < src.length; end += 1) {
      if (src[end] === '(') depth += 1;
      if (src[end] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(at, end + 1));
  }
  assert.ok(calls.length >= 2, 'the session’s page is opened from the list and from a task');
  for (const call of calls) assert.match(call, /\bmachineEgress\s*=/, `a SessionSheet call drops the machine’s word:\n${call.slice(0, 200)}`);
});
