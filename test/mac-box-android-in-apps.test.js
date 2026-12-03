// A Fleetwright box on a Mac, on the Android phone: the sandbox line, System
// upgrades and Reboot said as not available, no Session image where there is
// no sandbox, Apply update's restart only where the box restarts itself, and
// which machines Add a machine is for.
//
//   node --test test/mac-box-android-in-apps.test.js
//
// The box says what the machine under it is in its health, `platform` (the
// macOS box contract): `os`, `selfRestart`, `autoRevert`, and `sandbox`,
// `systemUpgrades` and `reboot` as "available" or "unavailable". An older box
// sends no block, and that is cannot tell (C-5): nothing on the page reads it
// as available or as unavailable, and a box with no block, or a Linux box, is
// drawn exactly as before. The coordinator refuses a reboot or upgrade the box
// says it has not got, unsent (core.js cannotFromHere), so a button there
// would be a dead control (C-2).
//
// THE WORDS ARE THE CONTRACT'S and the same on both phones. WORDS below is
// the shared source: the iPhone's half (test/mac-box-ios-in-apps.test.js)
// holds the same strings, character for character, so the two files are
// held equal by holding each to the contract. What the block decodes to, and
// each rule as a value, is run by MacBoxTest.kt; this reads where each line
// sits and what it is gated on. The buttons' gates sit beside their own:
// test/grants-in-apps.test.js, test/administers-android-in-apps.test.js and
// test/held-packages-android-in-apps.test.js.

import test from 'node:test';
import assert from 'node:assert/strict';

import { androidSources } from './helpers/android-sources.js';

/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const ANDROID = bare(androidSources());

/** The contract's sentences, as both phones say them. */
const WORDS = {
  sandbox: 'This Mac runs sessions without a sandbox, so only its admins can start them here.',
  notAvailable: 'Not available on macOS.',
  addAMachine: 'Linux or macOS. On a Mac, run it from an administrator account, not a root shell. It installs Homebrew if the Mac has none.',
};

/** The machine's page, from its function to the next screen's. */
const PAGE = ANDROID.slice(ANDROID.indexOf('private fun MachinePage('), ANDROID.indexOf('private fun withWaiting('));

test('Android says the contract’s three sentences, each once, as the iPhone does', () => {
  for (const words of Object.values(WORDS)) {
    assert.equal(ANDROID.split(`"${words}"`).length - 1, 1, `not said, or said more than once: ${words}`);
  }
  // Read under the key the box sends.
  assert.match(ANDROID, /optJSONObject\("platform"\)/);
});

test('Android: the machine page says a Mac has no sandbox, under what the machine runs, and names no way on', () => {
  // When it is said is MacBoxTest.kt's (theSandboxLineIsSaidOnlyOnAMacThatSaysItHasNone).
  // Here: on the page, in Hint's dim ink, a fact and not a fault, with no fix
  // after it, as the coordinator has none for `platform` (NOT_CONTAINED).
  assert.match(PAGE, /machineApiProvidersLine\(h\?\.apiProviders\)\?\.let \{ Hint\(it\) \}\s*h\?\.macSandboxLine\?\.let \{ Hint\(it\) \}\s*h\?\.restartWaitingFor/);
});

test('Android: System upgrades and Reboot say they are not available on macOS, in place of the grant and its line', () => {
  // The row, under Software where Off is said, instead of Off and the line
  // that turns it on, which nothing typed on a Mac does.
  assert.match(
    PAGE,
    /if \(h\.systemUpgradesUnavailable\) \{\s*if \(h\.onMac\) Hint\("System upgrades: \$\{MacWords\.NOT_AVAILABLE\}"\)\s*\} else \{\s*h\.grantUpgrades\?\.let \{ allowed ->/,
  );
  assert.match(
    PAGE,
    /if \(h\.rebootUnavailable\) \{\s*if \(h\.onMac\) Hint\("Reboot: \$\{MacWords\.NOT_AVAILABLE\}"\)\s*\} else \{\s*h\.grantReboot\?\.let \{ allowed ->/,
  );
  // And How this works, the grants' mechanism, is not opened for a grant
  // that is not drawn.
  assert.match(PAGE, /val upgradesOff = h\.grantUpgrades == false && !h\.systemUpgradesUnavailable/);
  assert.match(PAGE, /val rebootOff = h\.grantReboot == false && !h\.rebootUnavailable/);
  assert.match(PAGE, /if \(upgradesOff \|\| rebootOff\) \{\s*QuietButton\("How this works"/);
  // The buttons' own gates are held beside the grants'
  // (test/grants-in-apps.test.js) and the held plan's
  // (test/held-packages-android-in-apps.test.js).
});

test('Android: a machine with no sandbox has no Session image section', () => {
  // The hub refuses `/sandbox` on a Mac: no container, so no image to choose.
  assert.match(PAGE, /if \(!h\.sandboxUnavailable\) \{\s*SectionHead\("Session image"\)[\s\S]*?Hint\("Browser includes Chromium\. Running sessions keep the image they started in\."\)\s*\}/);
  // The one choice of image on the page is inside that gate.
  const gate = PAGE.indexOf('if (!h.sandboxUnavailable) {');
  const close = PAGE.indexOf('SectionHead("Labels")', gate);
  const choices = [...PAGE.matchAll(/run \{ it\.sandbox\(hostId, to = value\) \}/g)].map((m) => m.index ?? -1);
  assert.equal(choices.length, 1, 'more than one place chooses the image');
  assert.ok(choices[0] > gate && choices[0] < close, 'the image choice is outside the gate');
});

test('Android: Apply update asks for the restart as the box says, not always', () => {
  // When restartsToApply is true is MacBoxTest.kt's: no block as before,
  // and with one only where the box says it restarts itself.
  assert.match(PAGE, /QuietButton\("Apply update", enabled = !busy, onClick = \{ run \{ it\.update\(hostId, restart = h\.restartsToApply\) \} \}\)/);
  assert.equal((ANDROID.match(/\.update\(hostId, restart = /g) ?? []).length, 1, 'another Apply update that does not ask the box');
});

test('Android claims a broken update is put back on its own nowhere, until a claim is gated on autoRevert', () => {
  // The contract allows the claim only where `platform.autoRevert` is true.
  // No screen on this phone makes it, so the rule is that none does without
  // that gate: one added here must be gated, and this test changed with it.
  assert.doesNotMatch(ANDROID, /"[^"\n]*(?:back on its own|puts? (?:it|the release) back)[^"\n]*"/i);
});

test('Android: Add a machine says which machines, before the pairing code', () => {
  assert.match(ANDROID, /FullScreen\(title = "Add a machine", onDismiss = onDismiss\) \{\s*SectionHead\("A machine you have"\)\s*Hint\(MacWords\.ADD_A_MACHINE\)/);
});
