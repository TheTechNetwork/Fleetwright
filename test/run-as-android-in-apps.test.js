// The account a new machine runs as, named under Add a machine, on the
// Android phone.
//
//   node --test test/run-as-android-in-apps.test.js
//
// A pairing code can carry a local account (`runAs` on POST /api/enroll), and
// the install line then names it as FLEETWRIGHT_USER, so a Mac other members
// use can run as a standard account made for it without anybody knowing the
// variable. Blank is what it always was: whoever runs the line. The
// coordinator checks the name; the installer checks it again on the machine.
//
// What this file holds, each a way the phone could be wrong while compiling
// fine:
//
//   - THE WORDS. Every sentence is the shared contract's, the same on the
//     iPhone character for character (test/run-as-ios-in-apps.test.js holds
//     its half against the same strings), and each is said once.
//   - BLANK IS NOT SENT. An empty `runAs` on the wire is an account somebody
//     meant; the phone trims and leaves the key out.
//   - A DROPPED ACCOUNT SHOWS NO INSTALL LINE. A coordinator older than the
//     field mints the pin anyway and answers without `runAs`. Its install line
//     would run the machine as whoever pastes it, which is the one outcome the
//     field exists to stop, so the phone shows the pin and the enrol command
//     and says why, never the line (C-5).
//   - THE PHONE'S PATTERN IS THE COORDINATOR'S. The inline check is a copy of
//     RUN_AS_PATTERN, so a name the phone lets through is one the coordinator
//     takes. Until the coordinator's pull request is on this branch the
//     export is absent, and the copy is held to the contract's literal.
//
// The rule itself, name by name, is the coordinator's table
// (test/enroll-run-as.test.js); the installer's checks are the host's.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as enrollment from '../src/fleet/coordinator/enrollment.js';
import { androidSources } from './helpers/android-sources.js';

/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const ANDROID = bare(androidSources());
const DIR = new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/', import.meta.url);
const CLIENT = bare(readFileSync(new URL('Fleet.kt', DIR), 'utf8'));

/** Add a machine, from its function to the next screen's helper. */
const SHEET = ANDROID.slice(ANDROID.indexOf('private fun AddMachineSheet('), ANDROID.indexOf('private fun logName('));

/** The contract's pattern, as written in docs and in RUNAS-CONTRACT §Shared constants. */
const PATTERN = '^[A-Za-z_][A-Za-z0-9_.-]{0,31}$';

/** A sentence as a regex that matches it and nothing looser. */
const lit = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The contract's sentences, as both phones say them. */
const WORDS = {
  label: 'Account on the machine',
  placeholder: 'The account that installs it',
  helper: 'Optional. Name a standard account made for this machine, and sessions there run as it instead of as you. It must already exist there.',
  badName: 'Letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32.',
  root: 'Not root. Name an account sessions can run as.',
  sidecar: "That account is Fleetwright's own. Name another.",
  dropped: 'Account not set: your fleet needs an update. Leave it blank to get the install command.',
  keeps: 'Already installed, it keeps the account it runs as now.',
};

test('Android says each of the contract’s sentences once, as the iPhone does', () => {
  for (const words of Object.values(WORDS)) {
    assert.equal(ANDROID.split(`"${words}"`).length - 1, 1, `not said, or said more than once: ${words}`);
  }
  // The one with the account in it, by its fixed words.
  assert.equal((ANDROID.match(/"Runs as \$\w+"/g) ?? []).length, 1, 'Runs as <account> is not said once');
});

test('Android: the account field sits between Temporary and New pairing code, and the code waits while the name would be refused', () => {
  const temporary = SHEET.indexOf('"Temporary machine (CI runner)"');
  const field = SHEET.indexOf(`label = { Text("${WORDS.label}") }`);
  const button = SHEET.indexOf('"New pairing code"');
  assert.ok(temporary >= 0 && field > temporary && button > field, 'the field is not after Temporary and before New pairing code');
  // An account name is typed as typed: no capitals added, nothing corrected.
  assert.match(SHEET.slice(field, button), /capitalization = KeyboardCapitalization\.None,\s*autoCorrectEnabled = false/);
  // The check's sentence is drawn in `bad`, and the button is off while there is one (C-2).
  assert.match(SHEET, /runAsWrong\?\.let \{ Hint\(it, color = Design\.Palette\.bad\.now\) \}/);
  assert.match(SHEET, /PrimaryButton\(\s*"New pairing code",\s*enabled = !busy && runAsWrong == null,/);
  // And what is typed is what is asked for.
  assert.match(SHEET, /mintHostPin\(ephemeralPin, runAs = runAs\)/);
});

test('Android refuses root, toor and fleetwright-sidecar in any case, trimmed, each in its own words', () => {
  assert.match(SHEET, /val name = typed\.trim\(\)\s*if \(name\.isEmpty\(\)\) return null/);
  assert.match(SHEET, new RegExp(String.raw`when \(name\.lowercase\(\)\) \{\s*"root", "toor" -> "${lit(WORDS.root)}"\s*"fleetwright-sidecar" -> "`));
});

test('Android leaves the account out of the request when it is blank, and sends it trimmed', () => {
  assert.match(CLIENT, /if \(!runAs\.isNullOrBlank\(\)\) body\.put\("runAs", runAs\.trim\(\)\)/);
  assert.equal((CLIENT.match(/put\("runAs"/g) ?? []).length, 1, 'the account is put on the request somewhere else too');
  // The bound pin on a machine's own page names no account: that machine is
  // installed, and enrol does not move it.
  const page = ANDROID.slice(ANDROID.indexOf('private fun MachinePage('), ANDROID.indexOf('private fun AddMachineSheet('));
  assert.doesNotMatch(page, /runAs/);
});

test('Android shows no install line for an account an older coordinator dropped, and says why where the line would be', () => {
  // Dropped is sent and not echoed, the echo read null-safe (org.json makes
  // "null" of a JSON null, which is not an account).
  assert.match(CLIENT, /val echoed = if \(json\.isNull\("runAs"\)\) null else json\.optString\("runAs"\)\.ifBlank \{ null \}/);
  assert.match(CLIENT, /accountDropped = sent != null && echoed != sent/);
  // The screen does not keep the line for one.
  assert.match(SHEET, /pinInstall = \(if \(it\.accountDropped\) null else it\.install\) \?: ""/);
  // The sentence is in the branch that draws no line, behind the flag, and
  // not in the one that does.
  const withLine = SHEET.indexOf('if (pinInstall.isNotBlank()) {');
  const without = SHEET.indexOf('} else {', withLine);
  const after = SHEET.indexOf('if (result.isNotBlank())', without);
  assert.ok(withLine >= 0 && without > withLine && after > without);
  assert.doesNotMatch(SHEET.slice(withLine, without), new RegExp(WORDS.dropped.slice(0, 20)));
  const branch = SHEET.slice(without, after);
  assert.doesNotMatch(branch, /pinInstall/);
  assert.match(branch, new RegExp(String.raw`if \(accountDropped\) \{\s*Hint\(\s*"${WORDS.dropped.slice(0, 20)}[^"]*",\s*color = Design\.Palette\.attention\.now,`));
});

test('Android says which account the line names, as the reply gives it, only beside the line', () => {
  const withLine = SHEET.indexOf('if (pinInstall.isNotBlank()) {');
  const without = SHEET.indexOf('} else {', withLine);
  const install = SHEET.slice(withLine, without);
  assert.match(install, /pinRunAs\?\.let \{ account ->\s*Text\("Runs as \$account"[\s\S]*?\}\s*Hint\("On a fresh machine/);
  assert.match(install, new RegExp(String.raw`Already installed: [\s\S]*?if \(pinRunAs != null\) \{\s*Text\(\s*"${lit(WORDS.keeps)}"`));
  assert.match(SHEET, /pinRunAs = it\.runAs/);
});

test('Android’s account pattern is the coordinator’s', () => {
  const found = ANDROID.match(/private val RUN_AS_PATTERN = Regex\("""(.*?)"""\)/);
  assert.ok(found, 'no RUN_AS_PATTERN on Android');
  assert.equal(found[1], PATTERN);
  // Once the coordinator's export is on the branch, the copy is held to it
  // as well, so the literal above cannot drift from the real one.
  const real = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (enrollment)).RUN_AS_PATTERN;
  if (real instanceof RegExp) assert.equal(found[1], real.source);
});
