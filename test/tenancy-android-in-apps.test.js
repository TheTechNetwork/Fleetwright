// The Android phone in a coordinator that holds several fleets (CONTRACT-T
// §15.13, B11): it signs for the fleet it is in where the box can check that,
// and an admin sees and changes who may sign in and what the fleet is called.
//
//   node --test test/tenancy-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.
// What the signing bytes are, and the rule run on real values, are
// IntentSigningTest.kt's, against test/fixtures/parity/intent-signing-fleet.json.
// What is held here is what no Kotlin test can see:
//
//   1. THE NUMBERS ARE THE PROTOCOL'S. The first protocol that checks a
//      signature with the fleet, and what a fleet id is, are read from
//      src/fleet/protocol/intents.js, so the day 27 moves the phone is red
//      rather than signing bytes no box checks.
//   2. NOTHING THIS PHONE SIGNS GOES AROUND THE RULE. Every delegation it
//      makes, and the signature on an intent to a named box, is made with a
//      fleet chosen for the boxes it can reach; a call that made its own
//      would sign v1 forever, or v2 for a box that calls it forged.
//   3. WHAT IS SENT IS WHAT THE COORDINATOR READS: `fleet` beside `sig`,
//      only when the signature was made for one, and `fleet` in a grant.
//   4. THE SCREEN SAYS THE SHARED SENTENCES (test/helpers/fleet-settings-words.js)
//      and draws a change only where the fleet takes one (C-2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FLEET_PROTOCOL, FLEET_ID_RE } from '../src/fleet/protocol/intents.js';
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

test('Android takes 27 and the shape of a fleet id from the protocol, not from memory', () => {
  assert.match(SIGNING, new RegExp(`const val FIRST_PROTOCOL = ${FLEET_PROTOCOL}\\b`), `FLEET_PROTOCOL is ${FLEET_PROTOCOL}`);
  assert.equal(FLEET_ID_RE.source, '^[a-z0-9]{20}$', 'the protocol changed what a fleet id is; change isFleetId with it');
  assert.match(SIGNING, /fun isFleetId\(s: String\?\): Boolean = s != null && s\.length == 20 && s\.all \{ it in 'a'\.\.'z' \|\| it in '0'\.\.'9' \}/);
});

test('Android reads the fleet from /api/me before the admin answer, and keeps none from a reply without one', () => {
  const me = body(FLEET, 'suspend fun me(): Result<Boolean>');
  assert.match(me, /get\("\/api\/me"\)/);
  assert.match(me, /SigningFleet\.heardFleet\(settings\.coordinatorUrl, reply\.optJSONObject\("fleet"\)\?\.optString\("id"\)\?\.takeIf \{ it\.isNotBlank\(\) && it != "null" \}\)/);
  assert.ok(me.indexOf('SigningFleet.heardFleet(') < me.indexOf('check(reply.has("admin"))'), 'the fleet is only kept when the reply also says who is an admin');
  // What each box speaks, from the list every screen already reads, and only
  // from a list that was read.
  assert.match(body(FLEET, 'suspend fun fleetHosts(): List<FleetHost>'),
    /\.onSuccess \{ hosts -> SigningFleet\.heardBoxes\(settings\.coordinatorUrl, hosts\.associate \{ it\.hostId to it\.protocol \}\) \}\s*\.getOrDefault\(emptyList\(\)\)/);
  // A read that failed is kept as no fleet, so a tap is not a request each time.
  assert.match(body(FLEET, 'suspend fun signingFleet(boxes: List<String>): String?'),
    /if \(!SigningFleet\.knowsFleet\(here\) && me\(\)\.isFailure && !SigningFleet\.knowsFleet\(here\)\) SigningFleet\.heardFleet\(here, null\)/);
});

test('Android signs v2 only with an id and only where every box it can reach is at 27 or above', () => {
  assert.match(SIGNING, /if \(isFleetId\(fleet\) && boxes\.isNotEmpty\(\) && boxes\.all \{ \(it \?: 0\) >= FIRST_PROTOCOL \}\) fleet else null/);
  // `*` reaches every box the fleet listed; a name, that box.
  assert.match(SIGNING, /return if \("\*" in hosts\) boxes\.values\.toList\(\) else hosts\.map \{ boxes\[it\] \}/);
  assert.match(body(FLEET, 'suspend fun signingFleet(boxes: List<String>): String?'),
    /return SigningFleet\.choose\(fleet, SigningFleet\.speaks\(boxes, here\)\)/);
});

test('every grant and every signature Android makes goes through that choice', () => {
  const app = bare(androidSources());
  // A DeviceSigning made with no fleet signs v1 forever. One that only says
  // whether this phone signs (`signs`) signs nothing.
  for (const m of app.matchAll(/DeviceSigning\(settings\)(\.\w+)?/g)) {
    assert.equal(m[1], '.signs', `a DeviceSigning made without a chosen fleet: ${m[0]}`);
  }
  const made = [...app.matchAll(/DeviceSigning\(settings, (.+?)\)(?:\.|\s*$)/gm)].map((m) => m[1]);
  assert.ok(made.length >= 6, `only ${made.length} places sign with a chosen fleet`);
  for (const f of made) assert.match(f, /^(?:signingFleet\(listOf\("\*"\)\)|signingFleet\(hosts\)|signedFor|fleet)$/, `signed with a fleet nobody chose: ${f}`);
  // An intent to a named box is signed for that box alone, and a sign-in
  // finished for one box for that box.
  const intent = body(FLEET, 'private suspend fun intent(');
  assert.match(intent, /val signedFor = if \(verb in IntentSigning\.unsignedVerbs\) null else signingFleet\(listOf\(host\)\)\s*val signing = DeviceSigning\(settings, signedFor\)/);
  assert.match(body(FLEET, 'suspend fun finishSignIn('), /val hosts = listOf\(host\?\.takeIf \{ it\.isNotBlank\(\) \} \?: "\*"\)\s*DeviceSigning\(settings, signingFleet\(hosts\)\)\.delegation\(\s*listOf\("exchange", "link", "renew"\), hosts,/);
  // And a signature is made with the fleet the DeviceSigning carries, never a second one.
  assert.match(SIGNING, /val signedFor = fleet\.takeIf \{ SigningFleet\.isFleetId\(it\) \}\s*val sig = runCatching \{ key\.sign\(IntentSigning\.input\(email, id, issuedAt, params, verb, host, signedFor\)\) \}/);
});

test('Android sends `fleet` beside `sig` only for a signature made for one, and in the grant it signs', () => {
  const intent = body(FLEET, 'private suspend fun intent(');
  assert.match(intent, /if \(signed != null\) \{\s*body\.put\("sig", signed\.sig\)\.put\("kid", signed\.kid\)\.put\("issuedAt", signed\.issuedAt\)\s*if \(signedFor != null\) body\.put\("fleet", signedFor\)\s*\}/);
  // The bytes: v2 is the v1 object plus `fleet`, left out when there is none.
  assert.match(SIGNING, /return signingInput\("intent", if \(fleet\.isNullOrEmpty\(\)\) payload else payload \+ \("fleet" to fleet\)\)/);
  // Into the grant before its members, and so before it is signed and sent:
  // the bytes signed are the grant sent (test/delegations-apps.test.js holds
  // the members' half of that).
  assert.match(SIGNING, /val unnamed = if \(fleet != null && SigningFleet\.isFleetId\(fleet\)\) made \+ \("fleet" to fleet\) else made\s*val named = members\.distinct\(\)\.sorted\(\)\s*val grant = if \(named\.isEmpty\(\)\) unnamed else unnamed \+ \("members" to named\)/,
    'the fleet is in the grant before it is signed, so the bytes signed are the grant sent');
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
