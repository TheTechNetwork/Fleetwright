// The account a machine runs as, named under Add a machine, as the iPhone
// draws it.
//
//   node --test test/run-as-ios-in-apps.test.js
//
// A pairing code for a machine can carry the local account the machine is to
// run as (`runAs`), and the install command the coordinator answers with then
// names it (`sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_ENROL_PIN=… /bin/sh`).
// The phone asks for it in one field under the Temporary toggle, says what it
// is for, refuses in its own words the names the coordinator would refuse,
// and does not offer the button while one is typed (C-2).
//
// AN OLDER COORDINATOR IS TOLD APART BY THE ECHO, with no protocol bump: one
// that knows the field answers with it, one that does not leaves it out. A
// code minted there would install a machine running as whoever pastes the
// line, the thing the person just said not to do, so the screen shows no
// install command for it, only the code and the line for a machine already
// installed, and says why (C-5).
//
// THIS READS THE WORDS, WHERE EACH IS DRAWN, AND THE WIRE. Which names the
// check takes, which sentence each refusal gets, and when an account counts as
// dropped is RunAsTests.swift's, which runs it. The Android half, in the same
// words, is test/run-as-android-in-apps.test.js: each phone lands as its own
// pull request and CI runs each alone, so each holds its own phone to the
// contract's sentences rather than to the other phone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as enrollment from '../src/fleet/coordinator/enrollment.js';
import { iosSources } from './helpers/ios-sources.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const IOS = bare(iosSources());
const ADD = bare(read('apps/ios/Fleetwright/AddMachineView.swift'));
const CLIENT = bare(read('apps/ios/Fleetwright/Fleet.swift'));

/**
 * THE PATTERN, as the contract writes it. The coordinator exports it as
 * `RUN_AS_PATTERN` once its half merges; until then this branch has only the
 * contract's string to hold the phone to, and after it both are held equal.
 */
const PATTERN = '^[A-Za-z_][A-Za-z0-9_.-]{0,31}$';

/** The contract's sentences, character for character, as both phones say them. */
const WORDS = {
  label: 'Account on the machine',
  prompt: 'The account that installs it',
  helper: 'Optional. Name a standard account made for this machine, and sessions there run as it instead of as you. It must already exist there.',
  // Wider than RUNAS-CONTRACT.md's first draft ("starting with a letter"),
  // by the coordinator's decision: the pattern takes a leading underscore,
  // and the sentence has to say so (C-5).
  badPattern: 'Letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32.',
  root: 'Not root. Name an account sessions can run as.',
  sidecar: "That account is Fleetwright's own. Name another.",
  dropped: 'Account not set: your fleet needs an update. Leave it blank to get the install command.',
  keeps: 'Already installed, it keeps the account it runs as now.',
};

/** Escape a sentence for a RegExp. */
const lit = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('P1: iOS carries every sentence of the contract, word for word, once each', () => {
  for (const [name, words] of Object.entries(WORDS)) {
    assert.equal(IOS.split(`"${words}"`).length - 1, 1, `${name}: "${words}" is not written exactly once`);
  }
  assert.equal((IOS.match(/"Runs as \\\(\w+\)"/g) ?? []).length, 1, 'the account the code carries is not said once as "Runs as …"');
});

test('the field sits under Temporary and above the button, says what it is for, and gates the button', () => {
  // The Mac's sentence stays first (test/mac-box-ios-in-apps.test.js); the
  // account belongs to the code being made, so it comes before the button.
  const toggle = ADD.indexOf('Toggle("Temporary machine (CI runner)"');
  const field = ADD.indexOf(`TextField(accountLabel, text: $runAs, prompt: Text("${WORDS.prompt}"))`);
  const button = ADD.indexOf('Button("New pairing code")');
  assert.ok(toggle > ADD.indexOf('Text(MacWords.addMachine)'), 'MacWords.addMachine is no longer first');
  assert.ok(toggle < field && field < button, 'Account on the machine is not between Temporary and New pairing code');
  // ITS NAME IS DRAWN, above it. A TextField's title is not shown inside a
  // Form on iOS, so without this the field is a placeholder that goes the
  // moment somebody types. One string, for the words and the field's label.
  assert.match(ADD, new RegExp(`private let accountLabel = "${lit(WORDS.label)}"`));
  assert.match(ADD, /VStack\(alignment: \.leading, spacing: Design\.Space\.hair\) \{\s*Text\(accountLabel\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.ink\)\s*\.accessibilityHidden\(true\)\s*TextField\(accountLabel, /, 'the field’s name is not drawn above it');
  // An account name, so no capital or correction put in by the keyboard.
  assert.match(ADD.slice(field, button), /\.fleetField\(\)\s*\.textInputAutocapitalization\(\.never\)\s*\.autocorrectionDisabled\(\)/);
  // The helper in the quiet tone, the refusal in the bad one.
  assert.match(ADD, new RegExp(`Text\\("${lit(WORDS.helper)}"\\)\\s*\\.fleetType\\(\\.label\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.inkDim\\)`));
  assert.match(ADD, /if let problem = RunAs\.problem\(runAs\) \{\s*Text\(problem\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.bad\)/);
  // C-2: no button for a name that would be refused.
  assert.match(ADD, /Button\("New pairing code"\) \{ Task \{ await mint\(\) \} \}\s*\.buttonStyle\(\.fleetPrimary\)\s*\.disabled\(RunAs\.problem\(runAs\) != nil\)/);
  // The three refusals are the check's own answers, and the check is one.
  for (const words of [WORDS.badPattern, WORDS.root, WORDS.sidecar]) {
    assert.match(IOS, new RegExp(`return "${lit(words)}"`), `"${words}" is not what the check answers`);
  }
});

test('P2: the account is trimmed, and left out of the request when blank', () => {
  // Absent is today's behaviour; an empty or padded string on the wire would
  // be a name the coordinator does not trim and refuses.
  const fn = /func mintHostPin\([^)]*runAs: String\? = nil\)[\s\S]*?\n {4}\}/.exec(CLIENT);
  assert.ok(fn, 'mintHostPin takes no runAs');
  assert.match(fn[0], /let account = RunAs\.trimmed\(runAs \?\? ""\)\s*if !account\.isEmpty \{ body\["runAs"\] = account \}/);
  assert.equal((fn[0].match(/body\["runAs"\]/g) ?? []).length, 1, 'runAs is put in the body somewhere the blank check does not guard');
  assert.match(IOS, /static func trimmed\(_ raw: String\) -> String \{\s*raw\.trimmingCharacters\(in: \.whitespacesAndNewlines\)/);
  // The reply's echo is read, and compared with what was sent, not the field.
  assert.match(fn[0], /let runAs: String\? \}/, 'the reply\'s runAs is not decoded');
  assert.match(fn[0], /accountDropped: RunAs\.dropped\(sent: account\.isEmpty \? nil : account, echoed: reply\.runAs\)/);
  assert.match(CLIENT, /struct MintedPin \{\n\s+let code: String\n\s+let install: String\?\n\s+let runAs: String\?\n\s+let accountDropped: Bool/);
  // Add a machine sends what is typed; a machine's own page mints a bound
  // code, which names no account (the account is the installer's).
  assert.match(ADD, /mintHostPin\(ephemeral: ephemeralPin, runAs: runAs\)/);
});

test('P3: an account the reply dropped shows no install command, and says why where the command would be', () => {
  // Fails closed when the reply is read: neither the line nor the account.
  assert.match(ADD, /pinInstall = minted\.accountDropped \? nil : minted\.install/);
  assert.match(ADD, /pinRunAs = minted\.accountDropped \? nil : minted\.runAs/);
  const withLine = ADD.indexOf('if let install = pinInstall {');
  const without = ADD.indexOf('} else {\n', withLine);
  const end = ADD.indexOf('Section', without);
  assert.ok(withLine > 0 && without > withLine && end > without, 'the install command is no longer drawn behind `if let install = pinInstall`');
  const lineBranch = ADD.slice(withLine, without);
  const codeBranch = ADD.slice(without, end);
  assert.match(codeBranch, new RegExp(`if accountDropped \\{\\s*Text\\("${lit(WORDS.dropped)}"\\)\\s*\\.fleetType\\(\\.label\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.attention\\)`));
  assert.doesNotMatch(codeBranch, /Text\(install\)/);
  assert.ok(!lineBranch.includes(WORDS.dropped), 'the attention sentence sits beside an install command');
  // Beside the command, and only when the reply echoed an account (as
  // Android gates them): the account it carries above it, and what joining an
  // installed machine does not change, below its enrol line.
  assert.match(lineBranch, /if let account = pinRunAs \{\s*Text\("Runs as \\\(account\)"\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.inkDim\)\s*\}\s*Text\("On a fresh machine/);
  assert.match(lineBranch, new RegExp(`Text\\("Already installed: fleetwright-sidecar enrol \\\\\\(pin\\)"\\)\\s*\\.fleetType\\(\\.microMono\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.inkDim\\)\\s*if pinRunAs != nil \\{\\s*Text\\("${lit(WORDS.keeps)}"\\)\\s*\\.fleetType\\(\\.label\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.inkDim\\)\\s*\\}`));
});

test('P4: the phone checks the coordinator’s pattern, character for character', () => {
  const swift = /static let pattern = "([^"\n]*)"/.exec(IOS);
  assert.ok(swift, 'RunAs.pattern is gone');
  assert.equal(swift[1], PATTERN);
  // Once the coordinator's half is on the branch, its export is the source.
  const exported = /** @type {any} */ (enrollment).RUN_AS_PATTERN;
  if (exported !== undefined) assert.equal(exported.source, swift[1]);
});
