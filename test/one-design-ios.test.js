// One design for every page, on iOS. docs/design-system.md §4.
//
// Asked for: "all pages need to be on same design cant have multiple
// design". The Sessions list, the Machines list and a session's page had been
// rebuilt and the other screens only recoloured, so the app had three designs
// at once: cards of one shape for every item, the platform's grouped form with
// every row a cell filled in the card colour, and the platform's own button
// styles beside the design's two. Every page is now built from the pieces in
// Page.swift and Rows.swift, and this keeps a screen from drifting back.
//
// A read of the sources, like the rest of the app tests: Swift compiles only
// in CI. Comments are stripped first, so a note explaining what a style
// replaced is not read as the style.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../apps/ios/Fleetwright/', import.meta.url);
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const FILES = readdirSync(DIR)
  .filter((name) => name.endsWith('.swift'))
  .map((name) => ({ name, src: bare(readFileSync(new URL(name, DIR), 'utf8')) }));

/** Each file and line where `re` matches, as "File.swift:12". */
function where(/** @type {RegExp} */ re, { except = [] } = {}) {
  const found = [];
  for (const { name, src } of FILES) {
    if (except.includes(name)) continue;
    src.split('\n').forEach((line, i) => {
      if (re.test(line)) found.push(`${name}:${i + 1}`);
    });
  }
  return found;
}

test('iOS: no page draws its rows as cards', () => {
  // `.listRowBackground(Design.Palette.card)` filled every row of a Form in
  // the card colour; `fleetPage()` puts them on the page's ground.
  assert.deepEqual(where(/\.listRowBackground\(Design\.Palette\.card\)/), []);
});

test('iOS: a page has two kinds of button, the design’s', () => {
  // The platform's bordered, prominent and glass styles were three more kinds
  // beside `.fleetPrimary` and `.fleetQuiet`.
  assert.deepEqual(where(/\.buttonStyle\(\.(?:bordered|borderedProminent|glass|glassProminent)\)/), []);
});

test('iOS: one section heading, shared', () => {
  // Fourteen screens each declared their own heading function; SectionHead
  // (Page.swift) is the one.
  assert.deepEqual(where(/func \w*[sS]ectionHead\(/), []);
  assert.ok(FILES.find((f) => f.name === 'Page.swift')?.src.includes('struct SectionHead: View'));
});
