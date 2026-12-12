// A fleet of its own, on Android: operator access, what the operator did,
// the fleet's deletion and its GitHub organizations, under You.
//
//   node --test test/operator-access-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.
// Whether a grant's bytes are the ones the coordinator checks, and that a
// state the phone could not read is unknown, is run on real bytes by
// OperatorGrantTest.kt against test/fixtures/parity/operator-grant.json. What
// is pinned here is what no Kotlin test sees and a person or the wire does:
//
//   1. UNKNOWN IS NEVER OFF (C-5): every way operator access can fail to be
//      read is said as unknown, with Try again, and Off is drawn from the
//      coordinator's answer alone.
//   2. NO CONTROL FOR A MEMBER (C-2): every button that changes something is
//      an admin's, and a member sees the state.
//   3. THE GRANT: made for the fleet /api/me names and this admin, for one of
//      the three lengths the coordinator keeps, signed with this phone's key.
//   4. THE FLEET IN EVERY VAULT REQUEST, carried from D1: the minter refuses
//      a change to a fleet of its own's organization from a request that does
//      not say which fleet it was made for.
//   5. THE ROUTES and THE SHARED SENTENCES (test/helpers/operator-access-words.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { androidSources } from './helpers/android-sources.js';
import {
  DELETION_WORDS, GRANT_CHOICES, OPERATOR_DATES, OPERATOR_TEMPLATES, OPERATOR_WIRE, OPERATOR_WORDS, ORG_WORDS,
} from './helpers/operator-access-words.js';
import { GRANT_DURATIONS_MS } from '../src/fleet/protocol/operator-grant.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/android/app/src/${p}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
const KT = 'main/java/network/thetech/fleetwright/';
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A string as Kotlin writes it between quotes: its backslashes, quotes and dollar signs escaped. */
const kotlinLiteral = (/** @type {string} */ s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`;

const OPS = bare(read(`${KT}OperatorAccess.kt`));
const FLEET = bare(read(`${KT}Fleet.kt`));
const VAULT = bare(read(`${KT}PhoneVault.kt`));
const YOU = bare(read(`${KT}YouScreen.kt`));
const TESTS = read('test/java/network/thetech/fleetwright/OperatorGrantTest.kt');
const APP = bare(androidSources());

/** The text from `start` to `end` in `src`, both required. @param {string} src @param {string} start @param {string} end */
function between(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `${start} is gone`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `${end} is gone`);
  return src.slice(a, b);
}

/** The body of `fun <name>` in `src`, to the closing brace at its indentation. @param {string} src @param {string} name */
function fn(src, name) {
  const at = src.indexOf(`fun ${name}(`);
  assert.ok(at >= 0, `fun ${name} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

const OPERATOR_OBJECT = () => between(OPS, 'object OperatorAccess {', 'object FleetDeletion {');
const DELETION_OBJECT = () => between(OPS, 'object FleetDeletion {', 'object GitHubOrgs {');
const ORG_OBJECT = () => between(OPS, 'object GitHubOrgs {', 'private class Said');
const SECTIONS = () => between(OPS, 'fun FleetOfItsOwnSections(', 'private fun UnknownLine(');

test('Android says operator access is unknown whenever it could not read it, and Off only from the answer', () => {
  const readFn = fn(OPERATOR_OBJECT(), 'read');
  // Anything but a 200 that reads as one is unknown, a 404 included: an older
  // coordinator's "no such route" is not an answer about this fleet.
  assert.doesNotMatch(readFn, /404/);
  assert.match(readFn, /if \(status != 200 \|\| o == null \|\| o\.opt\("ok"\) != true\) return State\.Unknown\(answered\(status\)\)/);
  assert.match(SECTIONS(), /fleet\.operatorAccess\(\)[\s\S]*?\{ OperatorAccess\.State\.Unknown\(it\.message \?: "no answer"\) \}/);
  // Off is drawn in one place, inside the answer that said on: false.
  assert.equal(APP.split('Text(OperatorAccess.OFF').length - 1, 1, 'Off is said in one place');
  const section = between(SECTIONS(), 'when (val a = access) {', 'when (val got = audit) {');
  assert.match(section, /is OperatorAccess\.State\.Known -> if \(a\.access\.applies\) \{[\s\S]*if \(now\.on\) \{[\s\S]*\} else \{\s*Text\(OperatorAccess\.OFF/);
  assert.match(section, /is OperatorAccess\.State\.Unknown -> \{\s*SectionHead\(OperatorAccess\.SECTION_TITLE\)\s*UnknownLine\(OperatorAccess\.UNKNOWN, a\.why\)\s*QuietButton\(OperatorAccess\.TRY_AGAIN/);
  // The same for what the operator did, and for the other two sections.
  assert.match(SECTIONS(), /UnknownLine\(OperatorAccess\.AUDIT_UNKNOWN, got\.why\)/);
  assert.match(SECTIONS(), /UnknownLine\(FleetDeletion\.UNKNOWN, d\.why\)/);
  assert.match(SECTIONS(), /UnknownLine\(GitHubOrgs\.UNKNOWN, o\.why\)/);
  // And OperatorGrantTest runs the reading on real replies.
  assert.match(TESTS, /fun aStateItCouldNotReadIsUnknownNeverOff\(\)/);
});

test('Android gives a member the state and nothing to press', () => {
  const sections = SECTIONS();
  assert.match(YOU, /if \(signedIn && !inDemo\) FleetOfItsOwnSections\(settings, admin = admin == true && !viewAsMember\)/);
  assert.equal(APP.split('FleetOfItsOwnSections(settings, admin').length - 1, 1, 'drawn in one place');
  // Every control that changes something, behind `admin`.
  assert.match(sections, /if \(admin\) QuietButton\(OperatorAccess\.TURN_OFF,/);
  assert.match(sections, /if \(admin\) QuietButton\(OperatorAccess\.TURN_ON, onClick = \{ granting = true \}/);
  assert.match(sections, /if \(admin\) \{\s*QuietButton\(FleetDeletion\.CANCEL,/);
  assert.match(sections, /\} else if \(admin\) \{\s*SectionHead\(FleetDeletion\.SECTION_TITLE\)\s*val request = d\.deletion\.requested/);
  assert.match(sections, /audit = if \(admin && /);
  assert.match(sections, /orgs = if \(admin\) \{/);
  // Each drawn once, so none is reachable some other way.
  for (const control of ['OperatorAccess.TURN_OFF', 'OperatorAccess.TURN_ON,', 'FleetDeletion.CANCEL', 'FleetDeletion.CONFIRM', 'FleetDeletion.ASK,', 'FleetDeletion.WITHDRAW', 'GitHubOrgs.ADD,']) {
    assert.equal(APP.split(`QuietButton(${control}`).length - 1, 1, `${control} is one button`);
  }
  // Confirm is offered to an admin who has not confirmed; cancel to any admin.
  assert.match(sections, /if \(me !in deleting\.confirmedBy\) \{\s*QuietButton\(FleetDeletion\.CONFIRM,/);
});

test('Android signs the grant for its own fleet and admin, for a length the coordinator keeps, with this phone\'s key', () => {
  const turnOn = fn(OPS, 'turnOn');
  // The fleet /api/me names, or no grant at all.
  assert.match(turnOn, /val id = fleet\.fleetId\(\)\s*if \(id == null\) \{\s*failed = OperatorAccess\.NO_FLEET_ID/);
  assert.match(turnOn, /OperatorAccess\.grant\(id, level, ms, settings\.signedInAs, System\.currentTimeMillis\(\), OperatorAccess\.nonce\(\)\)/);
  // Nothing is sent that is not signed.
  assert.match(turnOn, /runCatching \{ OperatorAccess\.signed\(grant, DeviceKey\.load\(\)\) \}\.getOrNull\(\)/);
  assert.match(turnOn, /if \(signed == null\) \{\s*failed = OperatorAccess\.NOT_SIGNED/);
  assert.ok(turnOn.indexOf('OperatorAccess.signed(') < turnOn.indexOf('fleet.grantOperator(signed)'), 'signed before it is sent');
  // The bytes, and the fields, are operator-grant.js's.
  assert.match(OPS, new RegExp(`IntentSigning\\.signingInput\\("${esc(OPERATOR_WIRE.context)}", grant\\)`));
  assert.match(OPS, /\.put\("v", 1\)\s*\.put\("fleet", fleet\)\s*\.put\("level", level\)\s*\.put\("from", nowMs\)\s*\.put\("until", nowMs \+ ms\)\s*\.put\("by", by\.trim\(\)\.lowercase\(\)\)\s*\.put\("nonce", nonce\)/);
  assert.match(OPS, /JSONObject\(\)\.put\("grant", grant\)\.put\("sig", sig\)\.put\("kid", key\.kid\)\.put\("key", key\.jwk\)/);
  // The three lengths, each with its word, and nothing else.
  const name = (/** @type {string} */ k) => k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  const lengths = [...OPS.matchAll(/Length\((\w+), ([\d_]+)L\)/g)].map((m) => [m[1], Number(m[2].replace(/_/g, ''))]);
  assert.deepEqual(lengths, GRANT_CHOICES.map(([key, ms]) => [name(String(key)), ms]));
  assert.deepEqual(lengths.map(([, ms]) => ms), [...GRANT_DURATIONS_MS]);
  // Look until an admin picks more, an hour until they pick longer.
  assert.match(between(OPS, 'private fun OperatorGrantDialog(', 'fun turnOn('), /var level by remember \{ mutableStateOf\("look"\) \}\s*var ms by remember \{ mutableLongStateOf\(3_600_000L\) \}/);
  // Run against the shared vectors.
  assert.ok(TESTS.includes(`"parity/${OPERATOR_WIRE.fixture}.json"`), 'OperatorGrantTest reads the fixture');
});

test('Android names its fleet inside every vault request it seals', () => {
  assert.equal(APP.split('Seal.VAULT_REQUEST_AAD, payload').length - 1, 1, 'one vault request builder');
  const ask = fn(VAULT, 'ask');
  assert.match(ask, /payload\.remove\("fleet"\)\s*fleet\.fleetId\(\)\?\.let \{ payload\.put\("fleet", it\) \}/);
  assert.ok(ask.indexOf('payload.put("fleet", it)') < ask.indexOf('Seal.seal(pin'), 'named before it is sealed');
  const id = fn(FLEET, 'fleetId');
  assert.match(id, /if \(!SigningFleet\.knowsFleet\(here\) && me\(\)\.isFailure && !SigningFleet\.knowsFleet\(here\)\) SigningFleet\.heardFleet\(here, null\)/);
  assert.match(id, /return SigningFleet\.fleet\(here\)/);
});

test('Android asks the coordinator\'s routes for operator access, deletion and organizations', () => {
  const route = (/** @type {string} */ method, /** @type {string} */ path) =>
    assert.match(FLEET, new RegExp(`exchange\\("${method}", "${esc(path)}`), `${method} ${path}`);
  route('GET', OPERATOR_WIRE.access);
  route('POST', OPERATOR_WIRE.access);
  route('DELETE', OPERATOR_WIRE.access);
  route('GET', `${OPERATOR_WIRE.audit}?limit=50`);
  route('GET', OPERATOR_WIRE.deletion);
  route('POST', OPERATOR_WIRE.deletion);
  route('DELETE', OPERATOR_WIRE.deletion);
  route('POST', OPERATOR_WIRE.deleteRequest);
  route('DELETE', OPERATOR_WIRE.deleteRequest);
  route('GET', OPERATOR_WIRE.orgs);
  route('POST', OPERATOR_WIRE.orgs);
  route('DELETE', `${OPERATOR_WIRE.orgs}/`);
  // An organization is added with a GitHub sign-in made for that add: its
  // code, verifier and redirect go to the coordinator, nothing kept here.
  assert.match(FLEET, /JSONObject\(\)\.put\("org", org\)\.put\("code", code\)\.put\("verifier", verifier\)\.put\("redirectUri", redirectUri\)/);
  const add = fn(between(OPS, 'private fun AddGitHubOrgDialog(', 'AlertDialog('), 'add');
  assert.match(add, /val back = DeviceSignIn\.run\(/);
  assert.match(add, /fleet\.addGitHubOrg\(name, back\.code, back\.verifier, back\.redirectUri\)/);
  assert.doesNotMatch(add, /githubSignIn|PhoneGitHub/);
  // The audit row's wire name.
  assert.match(OPS, /r\.opt\("operator"\) as\? String/);
});

test('Android says the same sentences as iOS', () => {
  const name = (/** @type {string} */ k) => k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  /** @param {string} src @param {Record<string, string>} words */
  const holds = (src, words) => {
    for (const [key, text] of Object.entries(words)) {
      assert.ok(src.includes(`const val ${name(key)} = ${kotlinLiteral(text)}`), `${key} is "${text}"`);
    }
  };
  holds(OPERATOR_OBJECT(), OPERATOR_WORDS);
  holds(DELETION_OBJECT(), DELETION_WORDS);
  holds(ORG_OBJECT(), ORG_WORDS);
  /** @param {string[]} pieces @param {string[]} values */
  const template = (pieces, values) => pieces.map((p, i) => esc(p) + (i < values.length ? values[i] : '')).join('');
  const v = (/** @type {string} */ n) => `\\$${n}`;
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.on, [v('level'), v('until'), v('by')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.auditRow, [v('time'), v('who'), v('route'), v('result')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.answered, [v('status')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.scheduled, [v('day')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.confirmedBy, [v('who')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.asked, [v('by')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.addedBy, [v('by'), v('day')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.removeAsk, [v('org')])}"`));
  // Times written the way iOS writes them: a grant's end in the phone's own
  // zone, the deletion day in UTC as the daily push has it.
  assert.ok(OPS.includes(`DateTimeFormatter.ofPattern("${OPERATOR_DATES.until}", Locale.ENGLISH).withZone(ZoneId.systemDefault())`));
  assert.ok(OPS.includes(`DateTimeFormatter.ofPattern("${OPERATOR_DATES.day}", Locale.ENGLISH).withZone(ZoneOffset.UTC)`));
  // What Ask says before it is sent, and the footnote under the state.
  assert.match(SECTIONS(), /title = \{ Text\(FleetDeletion\.ASK_TITLE\) \},\s*text = \{ Text\(FleetDeletion\.ASK_BODY\) \}/);
  assert.match(SECTIONS(), /Text\(OperatorAccess\.FOOTNOTE, style = Design\.Style\.micro/);
});

test('Android moves each change of state, and its rows are a thumb\'s size', () => {
  const sections = SECTIONS();
  assert.match(sections, /AnimatedContent\(\s*targetState = a\.access,\s*transitionSpec = \{ fadeIn\(Design\.Motion\.change\(\)\) togetherWith fadeOut\(Design\.Motion\.change\(\)\) \}/);
  assert.match(OPS, /AnimatedVisibility\(\s*visible = said != null && said\.section == section/);
  assert.match(sections, /Row\(Modifier\.fillMaxWidth\(\)\.heightIn\(min = 48\.dp\), verticalAlignment = Alignment\.CenterVertically\) \{\s*Column\(Modifier\.weight\(1f\)\) \{\s*Text\(org\.org/);
  assert.match(between(OPS, 'private fun GrantChoice(', 'private fun OperatorGrantDialog('), /heightIn\(min = 48\.dp\)\.selectable\(selected = picked, role = Role\.RadioButton/);
});
