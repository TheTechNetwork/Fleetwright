// A permanent Fleetwright box on a Mac, as the iPhone draws its page.
//
//   node --test test/mac-box-ios-in-apps.test.js
//
// The macOS box contract: a box reports an additive `platform` block in its
// health (os, service, selfRestart, autoRevert, and whether it has a
// sandbox, system upgrades and a reboot from the fleet). A Mac has none of
// the last three, and the coordinator refuses a reboot or an upgrade there
// unsent (`platform_unavailable`). So a Mac's page says so in the
// contract's words, in place of the controls and of the grant line that
// turns on nothing there; Apply update asks for the restart only where the
// box restarts itself; the Session image picker, which a Mac's hub refuses,
// is not drawn; and a box that sends no block, or says it is Linux, is
// drawn exactly as before (C-5: absent is cannot tell, never available and
// never unavailable).
//
// `platform_unavailable` HAS NO WORD in ReasonWords this round: that table
// is held identical on both phones (test/reasons-in-apps.test.js) and the
// phones land as separate pull requests, so both show the coordinator's own
// sentence, which already says it is not available on macOS. Nor is there a
// "Restart to apply" control on either phone: Apply update is that restart.
//
// What the block decodes to, and what each answer draws, is run by
// MacBoxTests.swift; this reads where the words and the gates sit, the way
// every *-in-apps test reads a phone that does not build here. The Android
// half, in the same words, is mac-box-android-in-apps.test.js, which holds
// the two phones equal.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const IOS = bare(iosSources());
const PAGE = bare(read('apps/ios/Fleetwright/HostView.swift'));
const ADD = bare(read('apps/ios/Fleetwright/AddMachineView.swift'));

/** The contract's sentences, character for character, as both phones say them. */
const WORDS = {
  noSandbox: 'This Mac runs sessions without a sandbox, so only its admins can start them here.',
  notOnMacOS: 'Not available on macOS.',
  addMachine: 'Linux or macOS. A Mac needs Homebrew first.',
};

test('iOS carries the contract’s three sentences, word for word, once each', () => {
  for (const [name, words] of Object.entries(WORDS)) {
    assert.ok(IOS.includes(`static let ${name} = "${words}"`), `MacWords.${name} is not the contract’s sentence: ${words}`);
    assert.equal(IOS.split(`"${words}"`).length - 1, 1, `"${words}" is written more than once; the screens read MacWords`);
  }
});

test('iOS reads the platform block as the box sent it, field by field, and keeps it across a Check', () => {
  // Additive and optional: a box from before it sends none, and a field
  // this phone cannot read is nil on its own, never either answer.
  assert.match(IOS, /var platform: Platform\? = nil/);
  for (const [key, type] of [['os', 'String'], ['service', 'String'], ['selfRestart', 'Bool'], ['autoRevert', 'Bool'], ['sandbox', 'String'], ['systemUpgrades', 'String'], ['reboot', 'String']]) {
    assert.ok(
      IOS.includes(`${key} = (try? c?.decodeIfPresent(${type}.self, forKey: .${key})) ?? nil`),
      `platform.${key} is not read leniently as ${type}`,
    );
  }
  // Every rebuild of a health report carries it, so a Check, a new channel,
  // image or label does not forget it and redraw a Mac as an older box.
  const rebuilds = IOS.match(/return HostHealth\(|^\s*HostHealth\(/gm) ?? [];
  const carried = IOS.match(/engines: engines, platform: platform,/g) ?? [];
  assert.ok(rebuilds.length >= 4, `found ${rebuilds.length} rebuilds; the grep is broken`);
  assert.equal(carried.length, rebuilds.length, 'a rebuild drops the platform block');
});

test('only the box’s own word takes a control away; no block keeps every control as before', () => {
  // `unavailable` is the one word that hides; nil, `available` and anything
  // else ask as before, and the coordinator refuses only on that word too.
  assert.match(IOS, /var upgradesUnavailable: Bool \{ platform\?\.systemUpgrades == "unavailable" \}/);
  assert.match(IOS, /var rebootUnavailable: Bool \{ platform\?\.reboot == "unavailable" \}/);
  assert.match(IOS, /var sandboxUnavailable: Bool \{ platform\?\.sandbox == "unavailable" \}/);
  // The restart rides where the box restarts itself, and on every box that
  // has not said, as before; a block that does not say true is not one.
  assert.match(IOS, /var restartsToApply: Bool \{ platform\.map \{ \$0\.selfRestart == true \} \?\? true \}/);
  // A Mac is a box that says darwin, and nothing else is; it has no sandbox
  // by either of the box's ways of saying so.
  assert.match(IOS, /var isMac: Bool \{ os == "darwin" \}/);
  assert.match(
    IOS,
    /var macWithoutSandbox: Bool \{\s*let none = sandboxUnavailable \|\| sandboxedWhy == "platform" \|\| \(sandboxedAlso \?\? \[\]\)\.contains\("platform"\)\s*return platform\?\.isMac == true && none\s*\}/,
  );
});

test('iOS: a Mac’s machine page says who can start work there, and names no fix', () => {
  assert.match(PAGE, /if health\?\.macWithoutSandbox == true \{\s*Text\(MacWords\.noSandbox\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.inkDim\)/);
  // No way on is offered for it: nothing set on a Mac turns a sandbox on,
  // so the page never pairs the Mac with FLEETWRIGHT_SANDBOX.
  assert.doesNotMatch(IOS, /"[^"\n]*Mac[^"\n]*FLEETWRIGHT_SANDBOX[^"\n]*"/);
  // A member reading a stopped session there is told who can resume it,
  // the same sentence as any machine that does not contain a session.
  assert.match(IOS, /var resumeKept: String\? \{\s*guard administers == false, health\?\.sandboxed != true else \{ return nil \}/);
});

test('iOS: System upgrades and Reboot on a Mac say "Not available on macOS." in place of the controls and the grant line', () => {
  // The rows: the Mac's sentence first, and the grant with its turn-on line
  // only where the box did not say unavailable.
  for (const [row, unavailable, grant] of [['System upgrades', 'upgradesUnavailable', 'upgrades'], ['Reboot', 'rebootUnavailable', 'reboot']]) {
    const shape = new RegExp(
      `if health\\?\\.${unavailable} == true \\{\\s*if health\\?\\.platform\\?\\.isMac == true \\{\\s*` +
        `LabeledContent\\("${row}"\\) \\{ Text\\(MacWords\\.notOnMacOS\\)\\.fleetType\\(\\.label\\) \\}\\s*\\}\\s*` +
        `\\} else if let ${grant} = health\\?\\.updates\\?\\.grants\\?\\.${grant} \\{`,
    );
    assert.match(PAGE, shape, `${row}: the Mac’s sentence does not stand in place of the grant and its line`);
  }
  // The section is drawn for a Mac that says so with no grants at all, and
  // How this works only beside a grant it explains.
  assert.match(PAGE, /if health\?\.updates\?\.grants != nil \|\| macSaysNotFromHere \{/);
  assert.match(PAGE, /private var macSaysNotFromHere: Bool \{\s*health\?\.platform\?\.isMac == true && \(health\?\.upgradesUnavailable == true \|\| health\?\.rebootUnavailable == true\)\s*\}/);
  assert.match(PAGE, /if health\?\.updates\?\.grants != nil && !\(health\?\.upgradesUnavailable == true && health\?\.rebootUnavailable == true\) \{\s*DisclosureGroup\("How this works"/);
  // And the controls go (C-2): the coordinator refuses both unsent.
  assert.match(PAGE, /\} else if health\?\.rebootUnavailable == true \{\s*EmptyView\(\)\s*\} else \{\s*Button\("Reboot", role: \.destructive\)/);
  assert.match(PAGE, /health\?\.upgradesUnavailable != true \{\s*Button\("Apply system upgrade"\)/);
  assert.match(PAGE, /health\?\.upgradesUnavailable != true \{\s*Button\(HeldWords\.button\)/);
});

test('iOS: Apply update asks for the restart only where the box restarts itself, and on an older box as before', () => {
  // The button's own gate is test/host-administers-in-apps.test.js's.
  assert.match(PAGE, /Button\("Apply update"\) \{ run \{ try await fleet\.update\(host: hostId, restart: health\?\.restartsToApply != false\) \} \}/);
  assert.equal((IOS.match(/fleet\.update\(host: /g) ?? []).length, 1, 'another Apply update that does not ask the box');
  // What is left where it installs without restarting is said by the line
  // that was already there.
  assert.ok(PAGE.includes('"\\(waiting) is installed and not yet running. A restart applies it."'));
  // "Puts it back on its own" is the update watchdog's promise, true only
  // where `platform.autoRevert` is. The host says it in its own reply when
  // its watchdog is armed; this phone does not say it, and a line that
  // does belongs behind `autoRevert == true`.
  assert.doesNotMatch(IOS, /"[^"\n]*(?:back on its own|puts? (?:it|the release) back)[^"\n]*"/i, 'iOS claims a revert without reading platform.autoRevert');
  assert.match(IOS, /let autoRevert: Bool\?/);
});

test('iOS: no Session image picker on a box with no sandbox, which its hub refuses', () => {
  assert.match(PAGE, /if health\?\.sandboxUnavailable != true \{\s*sandboxSection\s*\}/);
  assert.equal((PAGE.match(/^\s*sandboxSection\s*$/gm) ?? []).length, 1, 'the section is drawn somewhere the platform does not gate');
});

test('iOS: Add a machine says which machines, and what a Mac needs first', () => {
  assert.match(ADD, /Section \{\s*Text\(MacWords\.addMachine\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.inkDim\)/);
});
