// A pool's own machine names the hypervisor it holds, on iOS: on its row in
// Machines, on its card when it wants a look, and on its page.
//
//   node --test test/holder-names-ios-in-apps.test.js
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
// Swift for both kinds, and that every place a holder is drawn says them.
// test/holder-names-android-in-apps.test.js pins the same words on Android.

import test from 'node:test';
import assert from 'node:assert/strict';

import { iosSources } from './helpers/ios-sources.js';

const IOS = iosSources();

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

/** The Swift's three sentences, rendered for one holder as the app would. */
function render(/** @type {string|null} */ holds, /** @type {string|null} */ kind) {
  const fn = /func holderHolds\(_ address: String\?, kind: String\?\) -> String\? \{\s*guard let address, !address\.isEmpty else \{ return nil \}\s*switch kind \{\s*case "xo": return "([^"]*)"\s*case "proxmox": return "([^"]*)"\s*default: return address\s*\}\s*\}/.exec(IOS);
  const card = /func describeHolder\(holds: String\?, kind: String\?\) -> String \{\s*guard let what = holderHolds\(holds, kind: kind\) else \{ return holderLine \}\s*return "([^"]*)"\s*\}/.exec(IOS);
  const row = /func holderRowWords\(holds: String\?, kind: String\?\) -> String \{\s*holderHolds\(holds, kind: kind\)\.map \{ "([^"]*)" \} \?\? "([^"]*)"\s*\}/.exec(IOS);
  const fallback = /let holderLine = "([^"]*)"/.exec(IOS);
  assert.ok(fn && card && row && fallback, 'the holder’s words are where they were written');
  const what = !holds ? null : kind === 'xo' ? fn[1].replace('\\(address)', holds) : kind === 'proxmox' ? fn[2].replace('\\(address)', holds) : holds;
  return {
    card: what === null ? fallback[1] : card[1].replace('\\(what)', what),
    row: what === null ? row[2] : row[1].replace('\\($0)', what),
  };
}

test('iOS names the hypervisor a pool’s own machine holds, in the same words as Android', () => {
  for (const s of SAY) assert.deepEqual(render(s.holds, s.kind), { card: s.card, row: s.row }, `${s.kind ?? 'no kind'} at ${s.holds ?? 'no address'}`);
});

test('iOS reads the kind the fleet sends beside the address', () => {
  assert.match(IOS, /var holds: String\?\n(?:\s*\/\/\/[^\n]*\n)*\s*var holdsKind: String\?/);
});

test('iOS: the card and the page say it where another machine says who can start one', () => {
  assert.match(IOS, /if holder \{ return describeHolder\(holds: holds, kind: holdsKind\) \}/);
  // Both places describeWhoCanStart is drawn pass what the fleet said.
  const passes = IOS.match(/describeWhoCanStart\(accounts, [^)]*holder: holder,\s*holds: [\w.?]+, holdsKind: [\w.?]+\)/g) ?? [];
  assert.equal(passes.length, 2, 'the card in Machines and the machine’s page');
  assert.match(IOS, /holds: host\.holds, holdsKind: host\.holdsKind\)/, 'the card, from the list');
  assert.match(IOS, /initialHolds: reporting\?\.holds,\s*initialHoldsKind: reporting\?\.holdsKind,/, 'the page, from the list');
  assert.match(IOS, /holdsKind = initialHoldsKind/);
});

test('iOS: a calm holder’s row leads with what it holds, before what it runs', () => {
  // The regression: a row drew describeRunning alone, so a calm holder read
  // like any other machine. The same row shape, whichever hypervisor.
  assert.match(IOS, /state: "healthy", rest: rowRest\(host\),/);
  assert.match(IOS, /private func rowRest\(_ host: Fleet\.FleetHost\) -> String \{\s*let running = describeRunning\(host\)\s*guard host\.holder == true else \{ return running \}\s*return \[holderRowWords\(holds: host\.holds, kind: host\.holdsKind\), running\]\s*\.filter \{ !\$0\.isEmpty \}\s*\.joined\(separator: " · "\)/);
});
