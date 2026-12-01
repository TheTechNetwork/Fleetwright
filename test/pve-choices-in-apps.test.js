// WHAT A PROXMOX VE NODE HAS TO CHOOSE FROM, on both phones: the same
// read-only command as the box (src/fleet/host/pve-setup.js, CHOICES_FIND),
// read the same way, and the storage and the bridge picked from what it
// listed, typed in only when it could not be read. The Swift and Kotlin
// compile only in CI, so they are held to the JavaScript here, as text.
// docs/proxmox.md, "From the phone".
//
//   node --test test/pve-choices-in-apps.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CHOICES_FIND } from '../src/fleet/host/pve-setup.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const A = 'apps/android/app/src/main/java/network/thetech/fleetwright';
const IOS_SSH = read('apps/ios/Fleetwright/ProxmoxSSH.swift');
const ANDROID_SSH = read(`${A}/ProxmoxSsh.kt`);
const IOS_ADD = read('apps/ios/Fleetwright/AddProxmoxView.swift');
const ANDROID_SHEET = read(`${A}/ProxmoxSheet.kt`);

test('both phones run the box’s command to list the node’s storage and bridges', () => {
  assert.equal(/static let choicesFind = #"(.*)"#$/m.exec(IOS_SSH)?.[1], CHOICES_FIND);
  const kotlin = /const val CHOICES_FIND = "((?:[^"\\]|\\.)*)"$/m.exec(ANDROID_SSH)?.[1]?.replace(/\\\$/g, '$').replace(/\\"/g, '"');
  assert.equal(kotlin, CHOICES_FIND);
});

test('both phones read the answer as the box does: the same lines, fields and names the setup takes', () => {
  for (const src of [IOS_SSH, ANDROID_SSH]) {
    for (const field of ['"storage"', '"avail"', '"shared"', '"active"', '"iface"', '"cidr"', '"comments"']) assert.ok(src.includes(field), field);
  }
  assert.ok(IOS_SSH.includes('range(of: ProxmoxOptions.storagePattern') && IOS_SSH.includes('range(of: ProxmoxOptions.bridgePattern'));
  assert.ok(ANDROID_SSH.includes('ProxmoxOptions.STORAGE.matches(id)') && ANDROID_SSH.includes('ProxmoxOptions.BRIDGE.matches(name)'));
});

test('both phones pick from the list once read, keep the field to type in before, and say it in the same words', () => {
  for (const [s, k] of [['choicesRead', 'CHOICES_READ'], ['choicesReading', 'CHOICES_READING'], ['choicesKey', 'CHOICES_KEY'], ['choicesNone', 'CHOICES_NONE'], ['storageAuto', 'STORAGE_AUTO'], ['bridgeAuto', 'BRIDGE_AUTO']]) {
    const ios = new RegExp(`static let ${s} = "([^"]*)"`).exec(IOS_ADD)?.[1];
    assert.ok(ios, `iOS has no ${s}`);
    assert.equal(new RegExp(`const val ${k} = "([^"]*)"`).exec(ANDROID_SHEET)?.[1], ios, s);
    assert.ok(ios.length <= 100);
  }
  // Empty is still "found by itself" and vmbr0, as the script takes it.
  assert.ok(IOS_ADD.includes('Text(ProxmoxWords.storageAuto).tag("")') && IOS_ADD.includes('Text(ProxmoxWords.bridgeAuto).tag("")'));
  assert.ok(ANDROID_SHEET.includes('onChange(options.copy(storage = ""))') && ANDROID_SHEET.includes('onChange(options.copy(bridge = ""))'));
  // The key is checked as Start checks it before anything is sent.
  assert.match(IOS_ADD, /private func readChoices\(\) async \{[\s\S]*?guard known\[nodeKey\] == answered else \{[\s\S]*?offered = answered/);
  assert.match(ANDROID_SHEET, /suspend fun readChoices\(\) \{[\s\S]*?if \(known\.getString\(at, null\) != answered\) \{[\s\S]*?offered = answered/);
  // Another node is another list.
  assert.ok(IOS_ADD.includes('trusted = nil; choices = nil'));
  assert.ok(ANDROID_SHEET.includes('trusted = null; choices = null'));
});

// THE NODE'S OWN WORDS WHEN IT LISTED NOTHING. Asked for, about "show
// storage and networks" on the Proxmox page, from a phone whose Set it up
// worked over the same SSH: the command ends in `echo`, so it exits 0
// whatever pvesh said, and the screen read the empty answer as "The node
// listed no storage or bridges" with pvesh's refusal, on its error output,
// thrown away. The error output is now kept apart from what is parsed, and
// its last line is the sentence when nothing was listed.
test('iOS: a node that listed nothing is said in its own words, from its error output', () => {
  // Kept apart, so a warning never lands inside a line the screen parses.
  assert.match(IOS_SSH, /case \.channel: out \+= String\(buffer: buffer\)\s*case \.stdErr: err \+= String\(buffer: buffer\)/);
  // Read for the list, and said when the list came back empty.
  assert.match(IOS_ADD, /private func readChoices\(\) async \{[\s\S]*?ProxmoxSSH\.runSaying\([\s\S]*?\} else if let said = ProxmoxSSH\.lastSaid\(err\) \{\s*(?:\/\/[^\n]*\n\s*)*choicesText = ProxmoxWords\.choicesSaid\(said\)/);
  assert.match(IOS_ADD, /static func choicesSaid\(_ said: String\) -> String \{ "The node didn’t list them: \\\(said\)\. Type them in, or leave them empty\." \}/);
});

test('Android: a node that listed nothing is said in its own words, the same as iOS', () => {
  // Kept apart from what is parsed.
  assert.match(ANDROID_SSH, /val err = IOUtils\.readFully\(cmd\.errorStream\)/);
  assert.match(ANDROID_SHEET, /suspend fun readChoices\(\) \{[\s\S]*?ProxmoxSsh\.runSaying\([\s\S]*?val said = ProxmoxSsh\.lastSaid\(err\)[\s\S]*?else if \(said != null\) choicesText = ProxmoxWords\.choicesSaid\(said\)/);
  // One sentence on both phones.
  const ios = /static func choicesSaid\(_ said: String\) -> String \{ "(.*)" \}/.exec(IOS_ADD)?.[1].replace('\\(said)', '<said>');
  const android = /fun choicesSaid\(said: String\) = "(.*)"/.exec(ANDROID_SHEET)?.[1].replace('$said', '<said>');
  assert.ok(ios);
  assert.equal(android, ios);
});
