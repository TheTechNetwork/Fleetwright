// A pool's own machine names the hypervisor it holds, on Android: on its row
// in Machines, on its card when it wants a look, and on its page.
//
//   node --test test/holder-names-android-in-apps.test.js
//
// ASKED: "Which holder is for which hypervisor?". One owner had two, one for
// Xen Orchestra at 10.10.10.230 and one for the Proxmox VE cluster at
// 10.69.10.10:8006. The first wanted a look, so it was a card, and said
// "Manages this pool. Runs no sessions.", which names no pool; the second was
// calm, so it was a row, and a row drew only what the machine runs, as if it
// were any other machine. The fleet already told the owner's phone the
// address (`holds`) and now tells it the kind (`holdsKind`, core.js
// holdsFor, run in test/coordinator.test.js).
//
// Read from the source the way every *-in-apps test is: the app does not
// build here. What is pinned is the words a person reads, rendered from the
// Kotlin for both kinds, and that every place a holder is drawn says them.
// test/holder-names-ios-in-apps.test.js pins the same words on iOS.

import test from 'node:test';
import assert from 'node:assert/strict';

import { androidSources } from './helpers/android-sources.js';

const ANDROID = androidSources();

// The words, the same on both phones. A kind the phone does not know, and a
// coordinator from before `holdsKind`, give the address alone; no address
// at all is cannot tell (C-5), and the old sentence stays for that.
const XO = '10.10.10.230';
const PVE = '10.69.10.10:8006';
const SAY = [
  { holds: XO, kind: 'xo', card: 'Holds Xen Orchestra at 10.10.10.230. Runs no sessions.', row: 'holds Xen Orchestra at 10.10.10.230' },
  { holds: PVE, kind: 'proxmox', card: 'Holds Proxmox VE at 10.69.10.10:8006. Runs no sessions.', row: 'holds Proxmox VE at 10.69.10.10:8006' },
  { holds: PVE, kind: null, card: 'Holds 10.69.10.10:8006. Runs no sessions.', row: 'holds 10.69.10.10:8006' },
  { holds: null, kind: null, card: 'Manages this pool. Runs no sessions.', row: 'runs no sessions' },
];

/** The Kotlin's three sentences, rendered for one holder as the app would. */
function render(/** @type {string|null} */ holds, /** @type {string|null} */ kind) {
  const fn = /fun holderHolds\(address: String\?, kind: String\?\): String\? \{\s*if \(address\.isNullOrBlank\(\)\) return null\s*return when \(kind\) \{\s*"xo" -> "([^"]*)"\s*"proxmox" -> "([^"]*)"\s*else -> address\s*\}\s*\}/.exec(ANDROID);
  const card = /fun describeHolder\(host: Fleet\.FleetHost\): String =\s*holderHolds\(host\.holds, host\.holdsKind\)\?\.let \{ "([^"]*)" \} \?: HOLDER_LINE/.exec(ANDROID);
  const row = /fun holderRowWords\(host: Fleet\.FleetHost\): String =\s*holderHolds\(host\.holds, host\.holdsKind\)\?\.let \{ "([^"]*)" \} \?: "([^"]*)"/.exec(ANDROID);
  const fallback = /const val HOLDER_LINE = "([^"]*)"/.exec(ANDROID);
  assert.ok(fn && card && row && fallback, 'the holder’s words are where they were written');
  const what = !holds ? null : kind === 'xo' ? fn[1].replace('$address', holds) : kind === 'proxmox' ? fn[2].replace('$address', holds) : holds;
  return {
    card: what === null ? fallback[1] : card[1].replace('$it', what),
    row: what === null ? row[2] : row[1].replace('$it', what),
  };
}

test('Android names the hypervisor a pool’s own machine holds, in the same words as iOS', () => {
  for (const s of SAY) assert.deepEqual(render(s.holds, s.kind), { card: s.card, row: s.row }, `${s.kind ?? 'no kind'} at ${s.holds ?? 'no address'}`);
});

test('Android reads the kind the fleet sends beside the address', () => {
  assert.match(ANDROID, /val holds: String\? = null,\s*(?:\/\*\*[\s\S]*?\*\/\s*)?val holdsKind: String\? = null,/);
  assert.match(ANDROID, /holdsKind = o\.optString\("holdsKind"\)\.takeIf \{ it\.isNotBlank\(\) && it != "null" \},/);
});

test('Android: the card and the page say it where another machine says who can start one', () => {
  // One function draws that line on the card and on the page (HealthLines).
  assert.match(ANDROID, /if \(host\.holder\) return describeHolder\(host\)/);
});

test('Android: a calm holder’s row leads with what it holds, before what it runs', () => {
  // The regression: a row drew describeRunning alone, so a calm holder read
  // like any other machine. The same row shape, whichever hypervisor.
  assert.match(ANDROID, /state = "healthy",\s*rest = if \(host\.holder\) listOf\(holderRowWords\(host\), describeRunning\(host\)\)\.filter \{ it\.isNotBlank\(\) \}\.joinToString\(" · "\) else describeRunning\(host\),/);
});
