// A lasting machine, on the iPhone (docs/hypervisors.md, "A lasting
// machine"): a permanent VM with nested virtualization on, made from the
// hypervisor's page, signed on this phone for the one machine the fleet
// named, and deleted from there or from its own page.
//
//   node --test test/lasting-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// What is pinned is what a person or the wire sees:
//
//   1. THE WORDS, held to test/helpers/lasting-words.js, which Android's test
//      holds that phone to as well.
//   2. MAKE IS OFFERED ONLY WHERE IT WORKS (C-2): a machine named to ask and
//      nothing in the way; otherwise the reason, in the button's place.
//   3. THE REQUEST: `lasting`, for the machine named, sizes as numbers.
//   4. CANNOT TELL IS NOT NONE (C-5): nothing from an older coordinator draws
//      no section, and a machine that has not measured KVM is "Not checked
//      yet", never "Can't run them".

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { KVM_STATES, KVM_WHY } from '../src/fleet/protocol/lasting.js';
import { LASTING_WORDS, blockAfter, literals } from './helpers/lasting-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/ios/Fleetwright/${p}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/\s\/\/[^\n"]*$/gm, '');

const SHEET = bare(read('LastingMachineSheet.swift'));
const FLEET = bare(read('Fleet.swift'));
const HOST = bare(read('HostView.swift'));
const HYPERVISORS = bare(read('HypervisorsView.swift'));

test('the iPhone says what Android says about a lasting machine, from one table', () => {
  const table = blockAfter(SHEET, 'enum LastingWords');
  assert.ok(table, 'LastingWords is one table');
  assert.deepEqual([...new Set(literals(table))].sort(), [...new Set(LASTING_WORDS)].sort());
  // The name rule is the protocol's, outside the table, and the same regex.
  const pattern = /static let rule = "([^"]+)"/.exec(blockAfter(SHEET, 'enum LastingName'))?.[1];
  assert.equal(pattern, '^(?!(?:holder|vm|gha)-)[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$');
});

test('Make a lasting machine is offered only with a machine to ask and nothing in the way, and the reason takes its place', () => {
  const offer = blockAfter(SHEET, '@ViewBuilder private var offer');
  const why = offer.indexOf('LastingWords.why(h.lastingWhy');
  const make = offer.indexOf('LastingWords.make');
  assert.ok(why >= 0 && make > why, 'the reason first, the button in its else');
  assert.match(offer, /\} else if let by = h\.lastingBy, h\.lastingWhy == nil \{/);
  // Only images whose machines can nest are offered on its page.
  assert.match(offer, /\$0\.nested == "yes"/);
  // The ways forward each go where they lead, and only on Proxmox VE.
  assert.match(offer, /h\.onProxmox && h\.lastingWhy == "nested_off"[\s\S]*?NestedHowToView/);
  assert.match(offer, /h\.onProxmox && \(h\.lastingWhy == "nested_unknown" \|\| h\.lastingWhy == "no_image"\)[\s\S]*?AddProxmoxView/);
  // Delete only where a machine can be asked.
  assert.match(SHEET, /if h\.lastingBy != nil \{\s*Button\(LastingWords\.remove, role: \.destructive\)/);
});

test('nothing from an older coordinator draws no section, and only the reason when no machine could list them', () => {
  const body = blockAfter(blockAfter(SHEET, 'struct LastingSection'), 'var body: some View');
  assert.match(body, /^\s*if h\.lasting != nil \|\| h\.lastingWhy != nil \{/);
  assert.match(body, /if let machines = h\.lasting \{/);
  // And the section is on a hypervisor's page, never on one of your own machines'.
  assert.match(HYPERVISORS, /if let h = row\.fleet, !row\.ownBox \{\s*LastingSection\(settings: settings, start: h\)/);
});

test('a lasting machine is asked of the machine the fleet named, as `lasting`, its sizes numbers', () => {
  const make = blockAfter(FLEET, 'func makeLasting(');
  assert.match(make, /"op": "make", "name": name, "template": template/);
  assert.match(make, /intent\("lasting", params: params, host: host, numeric: \["cpus", "memory", "disk"\]\)/);
  assert.doesNotMatch(make, /"token"/, 'the join token is the fleet’s to add, never sent from here');
  assert.match(blockAfter(FLEET, 'func removeLasting('), /intent\("lasting", params: \["op": "remove", "name": name\], host: host\)/);
  // The host is `lastingBy`, on the hypervisor's page and on the machine's own.
  assert.match(SHEET, /LastingMachineSheet\(settings: settings, hypervisor: h, host: by,/);
  assert.match(SHEET, /removeLasting\(host: by, name: m\.name\)/);
  assert.match(SHEET, /removeLasting\(host: by, name: hostId\)/);
});

test('whether a machine can run microVMs is read in the protocol’s words, and not measured is not no', () => {
  const platform = blockAfter(FLEET, 'struct Platform: Codable, Hashable');
  assert.match(platform, /kvm = Platform\.word\(c, \.kvm, Platform\.ability\)/);
  const why = /kvmWhy = Platform\.word\(c, \.kvmWhy, \[([^\]]+)\]\)/.exec(platform)?.[1];
  assert.deepEqual(why?.split(',').map((w) => w.trim().replace(/"/g, '')), [...KVM_WHY]);
  assert.deepEqual([...KVM_STATES].sort(), ['available', 'unavailable']);
  assert.match(platform, /\|\| kvm != nil/, 'a box that said only this says something');
  const host = blockAfter(SHEET, 'struct LastingHostSection');
  assert.match(host, /platform\?\.kvm == "available" \? LastingWords\.canRun : platform\?\.kvm == "unavailable" \? LastingWords\.cantRun : LastingWords\.notChecked/);
});

test('a lasting machine’s own page says where it is, deletes it there, and Remove says its VM stays', () => {
  assert.match(HOST, /LastingHostSection\(settings: settings, hostId: hostId, lasting: lasting, platform: health\?\.platform\)/);
  assert.match(HOST, /lasting = mine\.lasting/);
  assert.match(HOST, /\(lasting\.map \{ " " \+ LastingWords\.revokeKeepsVm\(\$0\.address\) \} \?\? ""\)/);
  const host = blockAfter(SHEET, 'struct LastingHostSection');
  assert.match(host, /if let lasting, by != nil \{\s*Button\(LastingWords\.removeThis, role: \.destructive\)/);
  // The place it was made, from the fleet's row for this machine.
  const fleetHost = blockAfter(FLEET, 'struct FleetHost: Codable, Identifiable, Hashable');
  assert.match(fleetHost, /var lasting: LastingPlace\?/);
});

test('every control on these pages is a 44pt target', () => {
  // Each Button and NavigationLink is followed, before the next one, by a
  // 44pt minimum height; a Picker and a TextField are a Form's rows.
  const controls = SHEET.split(/(?<![A-Za-z.])(?=Button\(|NavigationLink[ ({])/).slice(1);
  assert.ok(controls.length >= 6);
  for (const c of controls) {
    if (/^Button\((LastingWords\.cancel|LastingWords\.remove), role: \.(cancel|destructive)\) \{\s*(?:Task|\})/.test(c)) continue; // an alert's own buttons
    assert.match(c, /minHeight: 44/, c.slice(0, 80));
  }
});
