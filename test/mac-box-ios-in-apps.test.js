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
// THIS READS THE WORDS AND THE GATE AT EACH CONTROL, and nothing else. What
// the block decodes to and what each helper answers for it (no block, an
// unreadable one, Linux, a Mac, a Check) is MacBoxTests.swift's, which runs
// it; a helper renamed or rewritten without a change anybody sees is not
// this file's business. The Android half, in the same words, is
// mac-box-android-in-apps.test.js.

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
  addMachine: 'Linux or macOS. On a Mac, run it from an administrator account, not a root shell. It installs Homebrew if the Mac has none.',
};

test('iOS carries the contract’s three sentences, word for word, once each', () => {
  for (const [name, words] of Object.entries(WORDS)) {
    assert.ok(IOS.includes(`static let ${name} = "${words}"`), `MacWords.${name} is not the contract’s sentence: ${words}`);
    assert.equal(IOS.split(`"${words}"`).length - 1, 1, `"${words}" is written more than once; the screens read MacWords`);
  }
});

test('iOS: a Mac’s machine page says who can start work there, and names no fix', () => {
  assert.match(PAGE, /if health\?\.macWithoutSandbox == true \{\s*Text\(MacWords\.noSandbox\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.inkDim\)/);
  // No way on is offered for it: nothing set on a Mac turns a sandbox on,
  // so the page never pairs the Mac with FLEETWRIGHT_SANDBOX.
  assert.doesNotMatch(IOS, /"[^"\n]*Mac[^"\n]*FLEETWRIGHT_SANDBOX[^"\n]*"/);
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
  assert.match(PAGE, /if health\?\.updates\?\.grants != nil && !\(health\?\.upgradesUnavailable == true && health\?\.rebootUnavailable == true\) \{\s*DisclosureGroup\("How this works"/);
  // And the controls go (C-2): the coordinator refuses both unsent.
  assert.match(PAGE, /\} else if health\?\.rebootUnavailable == true \{\s*EmptyView\(\)\s*\} else \{\s*Button\("Reboot", role: \.destructive\)/);
  assert.match(PAGE, /health\?\.upgradesUnavailable != true \{\s*Button\("Apply system upgrade"\)/);
  assert.match(PAGE, /health\?\.upgradesUnavailable != true \{\s*Button\(HeldWords\.button\)/);
});

test('iOS: Apply update asks for the restart only where the box restarts itself, and on an older box as before', () => {
  // The button's own gate is test/host-administers-in-apps.test.js's; what
  // restartsToApply answers for each block is MacBoxTests.swift's.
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
});

test('iOS: no Session image picker on a box with no sandbox, which its hub refuses', () => {
  assert.match(PAGE, /if health\?\.sandboxUnavailable != true \{\s*sandboxSection\s*\}/);
  assert.equal((PAGE.match(/^\s*sandboxSection\s*$/gm) ?? []).length, 1, 'the section is drawn somewhere the platform does not gate');
});

test('iOS: Add a machine says which machines, and what a Mac needs first', () => {
  assert.match(ADD, /Section \{\s*Text\(MacWords\.addMachine\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.inkDim\)/);
});
