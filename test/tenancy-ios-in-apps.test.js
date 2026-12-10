// The iPhone in a coordinator that holds several fleets (CONTRACT-T §15.13,
// B10): it signs for the fleet it is in where the box can check that, and an
// admin sees and changes who may sign in and what the fleet is called.
//
//   node --test test/tenancy-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// WHAT THE PHONE DOES is IntentSigningTests.swift's, on real values: the
// bytes against test/fixtures/parity/intent-signing-fleet.json, when it
// signs for the fleet, which ways a grant to every box is made, and that an
// old list of boxes is no answer. This file used to hold copies of those
// lines of Swift as well, and was rewritten under the test-audit skill to
// keep only what no Swift test can see and a person or the wire can:
//
//   1. THE NUMBER IS THE PROTOCOL'S: the first protocol that checks a
//      signature with the fleet, read from src/fleet/protocol/intents.js.
//   2. THE WIRE NAMES the coordinator reads: `fleet` beside `sig`, and in a
//      grant; and the settings routes it serves.
//   3. THE SCREEN SAYS THE SHARED SENTENCES (test/helpers/fleet-settings-words.js)
//      and draws a change only where the fleet takes one (C-2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { FLEET_PROTOCOL, VERBS } from '../src/fleet/protocol/intents.js';
import { MAX_FLEET_NAME } from '../src/fleet/coordinator/fleet-settings.js';
import { FLEET_SETTINGS_ROUTES, FLEET_SETTINGS_WORDS } from './helpers/fleet-settings-words.js';

const read = (/** @type {string} */ f) => {
  const at = new URL(`../apps/ios/Fleetwright/${f}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

const SIGNING = bare(read('DeviceSigning.swift'));
const FLEET = bare(read('Fleet.swift'));
const SCREEN = bare(read('FleetSettings.swift'));
const PEOPLE = bare(read('People.swift'));

/** The body of `name` in `src`: from its declaration to the next one at its indentation. @param {string} src @param {string} decl */
function body(src, decl) {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `${decl} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('iOS takes 27 from the protocol, not from memory', () => {
  assert.match(SIGNING, new RegExp(`static let firstProtocol = ${FLEET_PROTOCOL}\\b`), `FLEET_PROTOCOL is ${FLEET_PROTOCOL}`);
});

test('iOS sends the fleet under the names the coordinator reads: `fleet` beside `sig`, and in a grant', () => {
  assert.match(FLEET, /body\["fleet"\] = /);
  assert.match(SIGNING, /grant\["fleet"\] = /);
});

// THE PARAMETERS THE FLEET WRITES ARE THE PROTOCOL'S, and the bytes leave
// them out (IntentSigningTests.swift checks that on the fixture). A list
// that fell behind the protocol would sign a parameter a box leaves out, and
// the box would call the signature changed.
test('iOS leaves out of what it signs exactly the parameters the protocol says the fleet writes', () => {
  const expected = Object.fromEntries(Object.entries(VERBS).flatMap(([verb, d]) => {
    const set = Object.entries(/** @type {any} */ (d).params ?? {}).filter(([, p]) => p.setBy === 'fleet').map(([k]) => k).sort();
    return set.length ? [[verb, set]] : [];
  }));
  const at = SIGNING.indexOf('static let fleetSetParams');
  assert.ok(at >= 0, 'static let fleetSetParams is gone');
  const list = SIGNING.slice(at, SIGNING.indexOf('\n    ]', at));
  const said = Object.fromEntries([...list.matchAll(/"([a-z]+)": \[([^\]]*)\]/g)].map((m) => [m[1], [...m[2].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]).sort()]));
  assert.deepEqual(said, expected);
});

test('People says the shared sentences about who may sign in and the fleet’s name', () => {
  for (const [key, words] of Object.entries(FLEET_SETTINGS_WORDS)) {
    // A long sentence is written in two literals joined with `+`.
    const joined = SCREEN.replace(/"\s*\+\s*"/g, '');
    assert.ok(joined.includes(`"${words}"`), `iOS does not say FleetSettingsWords.${key}: ${JSON.stringify(words)}`);
  }
  // The sections are People's, under the invitations.
  assert.match(PEOPLE, /FleetSettingsSections\(settings: settings, shown: \$fleetSettings, failed: fleetSettingsFailed\)/);
  assert.match(PEOPLE, /Text\(fleetSettings != nil \? FleetSettingsWords\.invitedNone/);
  // The longest name the screen offers to save is the fleet's own limit.
  assert.match(SCREEN, new RegExp(`static let nameMax = ${MAX_FLEET_NAME}\\b`));
});

test('iOS offers a change to the list or the name only where the fleet keeps its own', () => {
  // `changeable` is `from == "fleet"`, and nothing else.
  assert.match(FLEET, /var changeable: Bool \{ from == "fleet" \}/);
  const allowSection = SCREEN.slice(SCREEN.indexOf('let allow = shown.allow ?? []'), SCREEN.indexOf('SectionHead(FleetSettingsWords.allowHead)'));
  assert.match(allowSection, /if shown\.changeable \{\s*Button\(FleetSettingsWords\.remove, role: \.destructive\)/);
  assert.match(allowSection, /if shown\.changeable \{\s*TextField\(FleetSettingsWords\.entryPlaceholder[\s\S]*?Button\(FleetSettingsWords\.add\)/);
  const nameSection = SCREEN.slice(SCREEN.indexOf('SectionHead(FleetSettingsWords.allowHead)'), SCREEN.indexOf('SectionHead(FleetSettingsWords.nameHead)'));
  assert.match(nameSection, /if shown\.changeable \{\s*TextField\(FleetSettingsWords\.nameHead[\s\S]*?Button\(FleetSettingsWords\.saveName\)/);
  // Nowhere else is a change sent from.
  assert.equal([...SCREEN.matchAll(/setSignInAllow\(|setFleetName\(/g)].length, 2);
  // Could not load is said as that; an older coordinator draws nothing.
  assert.match(SCREEN, /\} else if let failed \{\s*Section \{\s*Text\(FleetSettingsWords\.couldNotLoad\)/);
  assert.match(body(FLEET, 'func fleetSettings() async throws'), /if status == 404 \{ return nil \}/);
});

test('iOS reads and changes the settings at the routes the fleet serves', () => {
  const [read, allow, name] = FLEET_SETTINGS_ROUTES;
  assert.match(FLEET, new RegExp(`exchange\\("GET", "${read}", body: nil\\)`));
  assert.match(FLEET, new RegExp(`send\\("PUT", "${allow}", body: \\["allow": allow\\]\\)`));
  assert.match(FLEET, new RegExp(`send\\("PUT", "${name}", body: \\["name": name\\]\\)`));
});
