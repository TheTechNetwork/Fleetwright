// The Android phone in a coordinator that holds several fleets (CONTRACT-T
// §15.13, B11): it signs for the fleet it is in where the box can check that,
// and an admin sees and changes who may sign in and what the fleet is called.
//
//   node --test test/tenancy-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.
// WHAT THE PHONE DOES is IntentSigningTest.kt's, on real values: the bytes
// against test/fixtures/parity/intent-signing-fleet.json, when it signs for
// the fleet, which ways a grant to every box is made, and that an old list of
// boxes is no answer. This file used to hold copies of those lines of Kotlin
// as well, and was rewritten under the test-audit skill to keep only what no
// Kotlin test can see and a person or the wire can:
//
//   1. THE NUMBER IS THE PROTOCOL'S: the first protocol that checks a
//      signature with the fleet, read from src/fleet/protocol/intents.js.
//   2. THE WIRE NAMES the coordinator reads: `fleet` beside `sig`, and in a
//      grant; and the settings routes it serves.
//   3. THE SCREEN SAYS THE SHARED SENTENCES (test/helpers/fleet-settings-words.js)
//      and draws a change only where the fleet takes one (C-2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FLEET_PROTOCOL, VERBS } from '../src/fleet/protocol/intents.js';
import { MAX_FLEET_NAME } from '../src/fleet/coordinator/fleet-settings.js';
import { FLEET_SETTINGS_ROUTES, FLEET_SETTINGS_WORDS } from './helpers/fleet-settings-words.js';
import { androidSources } from './helpers/android-sources.js';

const read = (/** @type {string} */ f) =>
  readFileSync(new URL(`../apps/android/app/src/main/java/network/thetech/fleetwright/${f}`, import.meta.url), 'utf8');
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

const SIGNING = bare(read('DeviceSigning.kt'));
const FLEET = bare(read('Fleet.kt'));
const PEOPLE = bare(read('PeopleSheet.kt'));

/** The body of a declaration: from it to the next line at its indentation that closes it. @param {string} src @param {string} decl */
function body(src, decl) {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `${decl} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('Android takes 27 from the protocol, not from memory', () => {
  assert.match(SIGNING, new RegExp(`const val FIRST_PROTOCOL = ${FLEET_PROTOCOL}\\b`), `FLEET_PROTOCOL is ${FLEET_PROTOCOL}`);
});

test('Android sends the fleet under the names the coordinator reads: `fleet` beside `sig`, and in a grant', () => {
  assert.match(FLEET, /body\.put\("fleet", /);
  // In a grant as a key of what is signed and sent, beside its other fields.
  assert.match(SIGNING, /\+ \("fleet" to fleet\)/);
});

// THE PARAMETERS THE FLEET WRITES ARE THE PROTOCOL'S, and the bytes leave
// them out (IntentSigningTest.kt checks that on the fixture). A list that
// fell behind the protocol would sign a parameter a box leaves out, and the
// box would call the signature changed.
test('Android leaves out of what it signs exactly the parameters the protocol says the fleet writes', () => {
  const expected = Object.fromEntries(Object.entries(VERBS).flatMap(([verb, d]) => {
    const set = Object.entries(/** @type {any} */ (d).params ?? {}).filter(([, p]) => p.setBy === 'fleet').map(([k]) => k).sort();
    return set.length ? [[verb, set]] : [];
  }));
  const at = SIGNING.indexOf('val fleetSetParams');
  assert.ok(at >= 0, 'val fleetSetParams is gone');
  const list = SIGNING.slice(at, SIGNING.indexOf('\n    )', at));
  const said = Object.fromEntries([...list.matchAll(/"([a-z]+)" to setOf\(([^)]*)\)/g)].map((m) => [m[1], [...m[2].matchAll(/"([A-Za-z]+)"/g)].map((x) => x[1]).sort()]));
  assert.deepEqual(said, expected);
});

test('People says the shared sentences about who may sign in and the fleet’s name', () => {
  // A long sentence is written in two literals joined with `+`.
  const joined = PEOPLE.replace(/"\s*\+\s*"/g, '');
  for (const [key, words] of Object.entries(FLEET_SETTINGS_WORDS)) {
    assert.ok(joined.includes(`"${words}"`), `Android does not say FleetSettingsWords.${key}: ${JSON.stringify(words)}`);
  }
  assert.match(PEOPLE, /FleetSettingsSections\(settings, fleetSettings, fleetSettingsFailed\) \{ fleetSettings = it \}/);
  assert.match(PEOPLE, /if \(fleetSettings != null\) FleetSettingsWords\.INVITED_NONE/);
  assert.match(PEOPLE, new RegExp(`const val NAME_MAX = ${MAX_FLEET_NAME}\\b`));
});

test('Android offers a change to the list or the name only where the fleet keeps its own', () => {
  assert.match(FLEET, /val changeable: Boolean get\(\) = from == "fleet"/);
  const sections = PEOPLE.slice(PEOPLE.indexOf('private fun FleetSettingsSections('));
  assert.match(sections, /if \(shown\.changeable\) \{\s*QuietButton\(\s*text = FleetSettingsWords\.REMOVE,/);
  assert.match(sections, /if \(shown\.changeable\) \{\s*val add = \{[\s\S]*?QuietButton\(\s*text = FleetSettingsWords\.ADD,/);
  const name = sections.slice(sections.indexOf('SectionHead(FleetSettingsWords.NAME_HEAD)'));
  assert.match(name, /^SectionHead\(FleetSettingsWords\.NAME_HEAD\)\s*if \(shown\.changeable\) \{\s*OutlinedTextField\([\s\S]*?QuietButton\(\s*text = FleetSettingsWords\.SAVE_NAME,/);
  // Nowhere else is a change sent from.
  assert.equal([...androidSources().matchAll(/\.setSignInAllow\(|\.setFleetName\(/g)].length, 2);
  // Could not load is said as that; an older coordinator draws nothing.
  assert.match(sections, /if \(shown == null\) \{\s*if \(failed != null\) \{\s*SectionHead\(FleetSettingsWords\.ALLOW_HEAD\)\s*Hint\(FleetSettingsWords\.COULD_NOT_LOAD/);
  assert.match(body(FLEET, 'suspend fun fleetSettings(): FleetSettings?'), /if \(status == 404\) return@withContext null/);
});

test('Android reads and changes the settings at the routes the fleet serves', () => {
  const [get, allow, name] = FLEET_SETTINGS_ROUTES;
  assert.ok(FLEET.includes(`exchange("GET", "${get}", null)`));
  assert.ok(FLEET.includes(`send("PUT", "${allow}", JSONObject().put("allow", JSONArray(allow)))`));
  assert.ok(FLEET.includes(`send("PUT", "${name}", JSONObject().put("name", name))`));
});
