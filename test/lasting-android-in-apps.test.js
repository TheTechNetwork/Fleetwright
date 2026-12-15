// A lasting machine, on the Android phone (docs/hypervisors.md, "A lasting
// machine"): the same section, page and facts as the iPhone's
// (test/lasting-ios-in-apps.test.js), in the same words.
//
//   node --test test/lasting-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test. What is pinned is what a
// person or the wire sees:
//
//   1. THE WORDS, held to test/helpers/lasting-words.js, which the iPhone is
//      held to as well, so the two say the same thing.
//   2. MAKE IS OFFERED ONLY WHERE IT WORKS (C-2), and the reason in its place.
//   3. THE REQUEST: `lasting`, for the machine named, sizes as numbers.
//   4. CANNOT TELL IS NOT NONE (C-5), read field by field from the wire.
//   5. 48dp targets.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { KVM_WHY } from '../src/fleet/protocol/lasting.js';
import { LASTING_WORDS, blockAfter, literals } from './helpers/lasting-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/android/app/src/main/java/network/thetech/fleetwright/${p}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

const LASTING = bare(read('LastingMachine.kt'));
const FLEET = bare(read('Fleet.kt'));
const MACBOX = bare(read('MacBox.kt'));
const HYPERVISORS = bare(read('HypervisorsScreen.kt'));
const MACHINES = bare(read('MachinesScreen.kt'));
const SWIFT_RULE = /static let rule = "([^"]+)"/.exec(readFileSync(new URL('../apps/ios/Fleetwright/LastingMachineSheet.swift', import.meta.url), 'utf8'))?.[1];

test('Android says what the iPhone says about a lasting machine, from one table', () => {
  const table = blockAfter(LASTING, 'object LastingWords');
  assert.ok(table, 'LastingWords is one table');
  assert.deepEqual([...new Set(literals(table))].sort(), [...new Set(LASTING_WORDS)].sort());
  // The name rule, the protocol's, the same regex as the iPhone's.
  const rule = /val RULE = Regex\("([^"]+)"\)/.exec(blockAfter(LASTING, 'object LastingName'))?.[1];
  assert.equal(rule?.replace('\\$', '$'), SWIFT_RULE);
  assert.equal(SWIFT_RULE, '^(?!(?:holder|vm|gha)-)[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$');
});

test('Make a lasting machine is offered only with a machine to ask and nothing in the way, and the reason takes its place', () => {
  const section = blockAfter(LASTING, 'fun LastingSection(');
  const why = section.indexOf('val why = LastingWords.why(h.lastingWhy');
  const make = section.indexOf('LastingWords.MAKE,');
  assert.ok(why >= 0 && make > why, 'the reason first, the button in its else');
  assert.match(section, /\} else if \(by != null && h\.lastingWhy == null\) \{\s*QuietButton\(LastingWords\.MAKE,/);
  assert.match(section, /it\.nested == "yes"/, 'only images whose machines can nest are offered');
  assert.match(section, /h\.onProxmox && h\.lastingWhy == "nested_off"\) \{\s*QuietButton\(LastingWords\.HOW_TO_TURN_ON/);
  assert.match(section, /h\.onProxmox && \(h\.lastingWhy == "nested_unknown" \|\| h\.lastingWhy == "no_image"\)\) \{\s*QuietButton\(LastingWords\.SET_UP_TO_CHECK, onClick = onSetUpAgain/);
  assert.match(section, /if \(h\.lastingBy != null\) \{\s*QuietButton\(LastingWords\.REMOVE,/);
  // Nothing from an older coordinator draws no section.
  assert.match(section, /if \(h\.lasting == null && h\.lastingWhy == null\) return/);
  // On a hypervisor's page, never on one of your own machines'.
  assert.match(HYPERVISORS, /if \(place != null && !row\.ownBox\) LastingSection\(settings, place, lasting, onSetUpAgain\)/);
});

test('a lasting machine is asked of the machine the fleet named, as `lasting`, its sizes numbers', () => {
  const make = blockAfter(FLEET, 'suspend fun makeLasting(');
  const call = FLEET.slice(FLEET.indexOf('suspend fun makeLasting('), FLEET.indexOf('suspend fun removeLasting('));
  assert.match(call, /intent\(\s*"lasting",/);
  assert.match(call, /put\("op", "make"\); put\("name", name\); put\("template", template\)/);
  assert.match(call, /numeric = buildMap \{\s*put\("cpus", cpus\); put\("memory", memory\)\s*if \(disk != null\) put\("disk", disk\)/);
  assert.match(call, /host = host,/);
  assert.doesNotMatch(call + make, /"token"/, 'the join token is the fleet’s to add, never sent from here');
  assert.match(FLEET, /suspend fun removeLasting\(host: String, name: String\): Reply =\s*intent\("lasting", mapOf\("op" to "remove", "name" to name\), host = host\)/);
  assert.match(LASTING, /LastingMachinePage\(\s*settings, h, by,/);
  assert.match(LASTING, /removeLasting\(asked, m\.name\)/);
  assert.match(LASTING, /removeLasting\(asked, hostId\)/);
});

test('every field is read as the wire says it, and absent is null, never none', () => {
  // The hypervisor's lasting machines: absent is null.
  assert.match(FLEET, /lasting = o\.optJSONArray\("lasting"\)\?\.let \{/);
  assert.match(FLEET, /lastingBy = text\(o, "lastingBy"\),\s*lastingWhy = text\(o, "lastingWhy"\),/);
  assert.match(FLEET, /diskResize = flag\(o, "diskResize"\)/);
  // An image's nested state: only the two words.
  assert.match(FLEET, /nested = o\.optString\("nested"\)\.takeIf \{ it == "yes" \|\| it == "no" \}/);
  // A machine's own place: only the two kinds, and both fields.
  assert.match(FLEET, /val kind = l\.optString\("kind"\)\.takeIf \{ it == "proxmox" \|\| it == "xo" \}/);
  // KVM, in the protocol's words.
  assert.match(MACBOX, /kvm = word\("kvm", ABILITY\)/);
  const why = /kvmWhy = word\("kvmWhy", setOf\(([^)]+)\)\)/.exec(MACBOX)?.[1];
  assert.deepEqual(why?.split(',').map((w) => w.trim().replace(/"/g, '')), [...KVM_WHY]);
  const host = blockAfter(LASTING, 'fun LastingHostSection(');
  assert.match(host, /"available" -> LastingWords\.CAN_RUN\s*"unavailable" -> LastingWords\.CANT_RUN\s*else -> LastingWords\.NOT_CHECKED/);
});

test('a lasting machine’s own page says where it is, deletes it there, and Remove says its VM stays', () => {
  assert.match(MACHINES, /LastingHostSection\(settings, hostId, host\?\.lasting, host\?\.platform\)/);
  assert.match(MACHINES, /\(host\?\.lasting\?\.let \{ " " \+ LastingWords\.revokeKeepsVm\(it\.address\) \} \?: ""\)/);
  const host = blockAfter(LASTING, 'fun LastingHostSection(');
  assert.match(host, /if \(lasting != null && by != null\) \{\s*QuietButton\(LastingWords\.REMOVE_THIS,/);
});

test('every control on these pages is a 48dp target', () => {
  // Each QuietButton and PrimaryButton outside a dialog carries a 48dp minimum
  // height; a dialog's own buttons are the platform's.
  const outside = LASTING.replace(/AlertDialog\([\s\S]*?dismissButton = \{[^\n]*\n\s*\)/g, '');
  /** Each call, to its own closing parenthesis. */
  const controls = [...outside.matchAll(/(?:Quiet|Primary)Button\(/g)].map((m) => {
    let depth = 0;
    for (let i = /** @type {number} */ (m.index) + m[0].length - 1; i < outside.length; i += 1) {
      if (outside[i] === '(') depth += 1;
      if (outside[i] === ')' && (depth -= 1) === 0) return outside.slice(m.index, i + 1);
    }
    return outside.slice(m.index);
  });
  assert.ok(controls.length >= 5);
  for (const c of controls) assert.match(c, /heightIn\(min = 48\.dp\)/, c.slice(0, 80));
  // A choice is a whole row, 48dp, with the radio button not its own target.
  assert.match(LASTING, /Modifier\.fillMaxWidth\(\)\.heightIn\(min = 48\.dp\)\s*\.selectable\(/);
  assert.match(LASTING, /RadioButton\(selected = option == chosen, onClick = null/);
});
