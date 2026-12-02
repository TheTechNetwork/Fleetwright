// Packages a plain upgrade keeps back, said and offered on the iPhone's
// machine page.
//
//   node --test test/held-packages-ios-in-apps.test.js
//
// A Raspberry Pi's page said "1 package can be upgraded" and Apply system
// upgrade never installed it: apt counts what it keeps back, and
// `apt-get upgrade` never installs a package whose new version adds or
// removes another. After a Check the host names those (`waiting.system.held`)
// and the plan for upgrading them (`heldPlan`), and the page says which are
// held and asks before it does it. A read of the sources, like every
// *-in-apps test: Swift builds only in CI. What `held` and `heldPlan` decode
// to, the line's sentence, an upgrade's row and which plans are offered are
// run by HeldPackagesTests.swift; this reads what a person is offered and
// what leaves the phone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const FLEET = bare(read('apps/ios/Fleetwright/Fleet.swift'));
const PAGE = bare(read('apps/ios/Fleetwright/HostView.swift'));
const HELD = bare(read('apps/ios/Fleetwright/HeldPackages.swift'));

test('iOS reads held and heldPlan under the host’s names, beside a check and beside a refusal', () => {
  assert.match(FLEET, /struct System: Codable, Hashable \{[\s\S]*?let held: \[HeldPackage\]\?\s*let heldPlan: HeldPlan\?/);
  assert.match(FLEET, /struct HeldPackage: Codable, Hashable \{\s*let name: String\?\s*let from: String\?\s*let to: String\?\s*\}/);
  assert.match(FLEET, /struct HeldPlan: Codable, Hashable \{\s*let id: String\?\s*let install: \[HeldPackage\]\?\s*let upgrade: \[HeldPackage\]\?\s*let remove: \[HeldPackage\]\?/);
  // The refusal's plan as it is now, from beside its text.
  assert.match(FLEET, /struct Reply: Codable \{[\s\S]*?var heldPlan: HostHealth\.HeldPlan\?/);
});

test('iOS says what is held, in the spec’s words, and offers the upgrade only where it would work', () => {
  assert.match(HELD, /"Held back: \\\(names\.joined\(separator: ", "\)\)\. Apply system upgrade leaves \\\(one \? "it" : "them"\), "\s*\+ "because upgrading \\\(one \? "it" : "them"\) adds or removes other packages\."/);
  assert.match(HELD, /static let button = "Upgrade held packages…"/);
  // Nil is cannot tell and empty is none: neither is a line, and so neither
  // is a button (C-5).
  assert.match(PAGE, /if let names = HeldWords\.held\(held\) \{\s*Text\(HeldWords\.line\(names\)\)/);
  // A plan to show, this person may act on the machine, and the machine
  // takes upgrades from the app (C-2), which a Mac does not.
  assert.match(PAGE, /if mayActOnBox, let plan = heldPlan, health\?\.updates\?\.grants\?\.upgrades == true, health\?\.upgradesUnavailable != true \{\s*Button\(HeldWords\.button\) \{ heldAsk = HeldAsk\(id: UUID\(\), plan: plan, note: nil\) \}/);
  // Only a plan with a good id and something in it is kept to offer.
  assert.match(PAGE, /heldPlan = system\.heldPlan\?\.isWhole == true \? system\.heldPlan : nil/);
});

test('iOS confirms with the plan on a page of its own, and Upgrade is destructive when anything is removed', () => {
  assert.match(HELD, /static let title = "Upgrade held packages\?"/);
  assert.match(HELD, /static let upgrades = "Upgrades"\s*static let installs = "Installs"\s*static let removes = "Removes"\s*static let confirm = "Upgrade"\s*static let cancel = "Cancel"/);
  // A page, since it is lists; Cancel only closes it, and Upgrade cannot be
  // pressed again while the machine has the request.
  assert.match(PAGE, /\.sheet\(item: \$heldAsk\) \{ ask in\s*HeldUpgradeConfirm\(plan: ask\.plan, note: ask\.note, sending: busy\) \{ upgradeHeld\(ask\.plan\) \}/);
  assert.match(HELD, /ToolbarItem\(placement: \.cancellationAction\) \{\s*Button \{ dismiss\(\) \} label:/);
  // A section only for a list with something in it.
  for (const [list, head] of [['upgrade', 'upgrades'], ['install', 'installs'], ['remove', 'removes']]) {
    assert.match(HELD, new RegExp(`if let \\w+ = plan\\.${list}, !\\w+\\.isEmpty \\{[\\s\\S]*?SectionHead\\(HeldWords\\.${head}\\)`));
  }
  assert.match(HELD, /if plan\.removes \{\s*Button\(HeldWords\.confirm, role: \.destructive\) \{ upgrade\(\) \}\s*\.buttonStyle\(\.fleetQuiet\)\s*\.disabled\(sending\)/);
  assert.match(HELD, /\} else \{\s*Button\(HeldWords\.confirm\) \{ upgrade\(\) \}\s*\.buttonStyle\(\.fleetPrimary\)\s*\.disabled\(sending\)/);
});

test('iOS sends upgrade with held and the plan’s id alone, and asks again with the plan a refusal brings', () => {
  assert.match(FLEET, /func upgradeHeld\(host: String, plan: String\) async throws -> Reply \{\s*try await intent\("upgrade", params: \["held": plan\], host: host\)/);
  assert.doesNotMatch(FLEET, /"held": [^\]]*"apply"|"apply": [^\]]*"held"/, 'apply and held never travel together');
  assert.match(PAGE, /reply = try await fleet\.upgradeHeld\(host: hostId, plan: id\)/);
  // The reply's text is shown by `run`, as every action's is. A refusal with
  // a different plan keeps the confirmation open on it, with that text; any
  // other answer, or none, closes it.
  assert.match(PAGE, /reply\.ok != true,\s*let now = reply\.heldPlan \?\? reply\.waiting\?\.system\?\.heldPlan,\s*now\.isWhole, now\.id != id \{[\s\S]*?if let open = heldAsk \{ heldAsk = HeldAsk\(id: open\.id, plan: now, note: reply\.text\) \}\s*\} else \{\s*heldAsk = nil/);
  assert.match(PAGE, /\} catch \{\s*heldAsk = nil\s*throw error\s*\}/);
  assert.match(PAGE, /private func run\([\s\S]*?result = reply\.text \?\? ""/);
});
