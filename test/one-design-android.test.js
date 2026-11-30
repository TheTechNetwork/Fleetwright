// One design for every page, on Android. docs/design-system.md §4.
//
// Asked for: "all pages need to be on same design cant have multiple
// design". Material's own components had drawn a second design beside the
// app's: an outlined button on almost every page, a filled one in Material's
// primary, a bottom sheet, eight dialogs posing as screens, and fields in
// Material's colours. Every page is now built from Screens.kt and Rows.kt,
// and this keeps a screen from drifting back. A Material TextButton is still
// allowed: in the theme it is the accent's words with no box, which is the
// quiet button's look.
//
// A read of the sources, like the rest of the app tests: Kotlin compiles only
// in CI. Comments are stripped first.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/', import.meta.url);
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const FILES = readdirSync(DIR)
  .filter((name) => name.endsWith('.kt'))
  .map((name) => ({ name, src: bare(readFileSync(new URL(name, DIR), 'utf8')) }));

/** Each file and line where `re` matches, as "File.kt:12". */
function where(/** @type {RegExp} */ re) {
  const found = [];
  for (const { name, src } of FILES) {
    src.split('\n').forEach((line, i) => {
      if (re.test(line)) found.push(`${name}:${i + 1}`);
    });
  }
  return found;
}

/** The text of every call to `fn(…)`, parenthesis-matched, with where it starts. */
function calls(/** @type {string} */ fn) {
  const out = [];
  for (const { name, src } of FILES) {
    let at = src.indexOf(`${fn}(`);
    while (at >= 0) {
      let depth = 0;
      let end = at + fn.length;
      for (; end < src.length; end += 1) {
        if (src[end] === '(') depth += 1;
        if (src[end] === ')' && --depth === 0) break;
      }
      out.push({ at: `${name}:${src.slice(0, at).split('\n').length}`, text: src.slice(at, end + 1) });
      at = src.indexOf(`${fn}(`, end);
    }
  }
  return out;
}

test('Android: a page has the design’s buttons, not Material’s outlined or filled ones', () => {
  assert.deepEqual(where(/\bOutlinedButton\(/), [], 'an outlined button: QuietButton is every other button');
  assert.deepEqual(where(/(?<![A-Za-z])Button\(/), [], 'Material’s filled button: PrimaryButton is the one filled button');
  assert.deepEqual(where(/\bFilledTonalButton\(|\bElevatedButton\(/), []);
});

test('Android: a screen is a page, never a bottom sheet', () => {
  assert.deepEqual(where(/\bModalBottomSheet\(/), []);
});

test('Android: every field is on the design’s ground', () => {
  const plain = calls('OutlinedTextField').filter((c) => !c.text.includes('fleetFieldColors()')).map((c) => c.at);
  assert.deepEqual(plain, [], 'a field in Material’s own colours');
});
