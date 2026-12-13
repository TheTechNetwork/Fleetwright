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
//      not say which fleet it was made for. And an organization's proof is
//      sealed to the minter, naming the fleet, never sent in the clear.
//   5. THE ROUTES and THE SHARED SENTENCES (test/helpers/operator-access-words.js).
//   6. A LIST OR A FIELD IS A PAGE, never a dialog (docs/design-system.md).
//
// How the Kotlin decides is held by OperatorGrantTest (`read`, the audit
// line): this file pins what the code is for, not how it is written
// (.claude/skills/test-audit).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { androidSources } from './helpers/android-sources.js';
import {
  DELETION_WORDS, GRANT_CHOICES, OPERATOR_DATES, OPERATOR_TEMPLATES, OPERATOR_WIRE, OPERATOR_WORDS, ORG_WORDS, ZONED_SAMPLE,
} from './helpers/operator-access-words.js';
import { GRANT_DURATIONS_MS } from '../src/fleet/protocol/operator-grant.js';
import { ORG_PROOF_AAD } from '../src/fleet/seal.js';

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

/** An `if` whose condition names `admin`, alone or as one of its conjuncts, never `!admin`. */
const ADMIN_IF = /\bif\b[^{\n]*?(?<![!.\w])admin\b/;

/**
 * Whether the call `QuietButton(<control>` at its first place in `src` is
 * drawn only for an admin: behind `if (admin)` on its own line, or inside a
 * block whose `if` names `admin`, found by walking out through the braces
 * that enclose it as far as the function it is in.
 *
 * @param {string} src @param {string} control
 */
function adminOnly(src, control) {
  const at = src.indexOf(`QuietButton(${control}`);
  assert.ok(at >= 0, `${control} is gone`);
  if (ADMIN_IF.test(src.slice(src.lastIndexOf('\n', at) + 1, at))) return true;
  let depth = 0;
  for (let i = at - 1; i >= 0; i -= 1) {
    const c = src[i];
    if (c === '}') depth += 1;
    else if (c === '{') {
      if (depth > 0) { depth -= 1; continue; }
      const header = src.slice(src.lastIndexOf('\n', i) + 1, i);
      if (/\bfun\b/.test(header)) return false;
      if (ADMIN_IF.test(header)) return true;
    }
  }
  return false;
}

const OPERATOR_OBJECT = () => between(OPS, 'object OperatorAccess {', 'object FleetDeletion {');
const DELETION_OBJECT = () => between(OPS, 'object FleetDeletion {', 'object GitHubOrgs {');
const ORG_OBJECT = () => between(OPS, 'object GitHubOrgs {', 'private class Said');
const SECTIONS = () => between(OPS, 'fun FleetOfItsOwnSections(', 'private fun UnknownLine(');
const MODEL = () => between(OPS, 'class FleetOfItsOwn {', 'fun ScheduledDeletionSection(');
const SCHEDULED = () => between(OPS, 'fun ScheduledDeletionSection(', 'fun FleetOfItsOwnSections(');
const SEAL = bare(read(`${KT}Seal.kt`));

test('Android says operator access is unknown whenever it could not read it, and Off only from the answer', () => {
  assert.equal(APP.split('Text(OperatorAccess.OFF').length - 1, 1, 'Off is said in one place');
  for (const [sentence, why] of [['OperatorAccess.UNKNOWN', 'a.why'], ['OperatorAccess.AUDIT_UNKNOWN', 'got.why'], ['FleetDeletion.UNKNOWN', 'd.why'], ['GitHubOrgs.UNKNOWN', 'o.why']]) {
    assert.ok(SECTIONS().includes(`UnknownLine(${sentence}, ${why})`), sentence);
  }
  // What decides is pure and run on real replies in OperatorGrantTest.
  assert.match(TESTS, /fun aStateItCouldNotReadIsUnknownNeverOff\(\)/);
  // THE ONE 404 THAT IS AN ANSWER: a coordinator whose /api/me names no
  // fleet has no operator, and the section is not drawn (review item 3).
  assert.ok(MODEL().includes('saysNoFleet()'), 'a 404 is asked about before it is called unknown');
  // A grant that ends while the screen is open is asked about again.
  const watch = between(OPS, 'fun rememberFleetOfItsOwn(', 'fun ScheduledDeletionSection(');
  assert.match(watch, /delay\(/);
  // And when the coordinator's clock is behind and it is still on, a minute later, not every second.
  assert.ok(watch.includes('model.askedAtEnd == until') && watch.includes('60_000L'), 'a skewed clock asks every second');
});

test('Android gives a member the state and nothing to press', () => {
  const sections = SECTIONS();
  const scheduled = SCHEDULED();
  /** @type {Array<[string, () => string]>} */
  const controls = [
    ['OperatorAccess.TURN_OFF', () => sections], ['OperatorAccess.TURN_ON,', () => sections], ['FleetDeletion.ASK,', () => sections],
    ['FleetDeletion.WITHDRAW', () => sections], ['GitHubOrgs.ADD,', () => sections], ['GitHubOrgs.REMOVE,', () => sections],
    ['FleetDeletion.CANCEL,', () => scheduled], ['FleetDeletion.AGREE,', () => scheduled],
  ];
  for (const [control, src] of controls) assert.ok(adminOnly(src(), control), `${control} is drawn for whoever looks`);
  // AND THE CHECK CAN FAIL: with every `if (admin` taken away, no control
  // is found admin-only. A check that passed here would pass on anything.
  const open = (/** @type {string} */ src) => src.replace(/(\bif\b[^{\n]*?)(?<![!.\w])admin\b/g, '$1true');
  for (const [control, src] of controls) assert.ok(!adminOnly(open(src()), control), `${control} reads as an admin's with no if (admin) around it`);
  for (const control of ['OperatorAccess.TURN_OFF', 'OperatorAccess.TURN_ON,', 'FleetDeletion.AGREE', 'FleetDeletion.ASK,', 'FleetDeletion.WITHDRAW', 'GitHubOrgs.ADD,']) {
    assert.equal(APP.split(`QuietButton(${control}`).length - 1, 1, `${control} is one button`);
  }
  // What only an admin reads is only an admin's to ask.
  assert.ok(MODEL().includes('if (admin &&') && MODEL().includes('orgs = if (admin)'), 'a member is asked for the record or the organizations');
});

test('Android puts a scheduled deletion first under You, says what goes, and asks before a cancel', () => {
  const column = YOU.slice(YOU.indexOf('Column('));
  assert.ok(column.indexOf('ScheduledDeletionSection(') >= 0 && column.indexOf('ScheduledDeletionSection(') < column.indexOf('if (!signedIn)'), 'a scheduled deletion is not first');
  assert.equal(APP.split('ScheduledDeletionSection(settings,').length - 1, 1);
  assert.equal(APP.split('FleetOfItsOwnSections(settings,').length - 1, 1);
  assert.equal(APP.split('rememberFleetOfItsOwn(settings,').length - 1, 1, 'two models, which could disagree');
  const scheduled = SCHEDULED();
  // What goes, and for a member who has no Export, who to ask instead.
  assert.ok(scheduled.includes('if (admin) FleetDeletion.WHAT_GOES else FleetDeletion.WHAT_GOES_MEMBER'), 'a member is sent to a button they do not have');
  // The moment in this phone's zone, named, as the push names UTC.
  assert.ok(scheduled.includes('OperatorAccess.zoned(deleting.purgeAt)'), 'the day is not in this phone\'s time with its zone');
  // While the purge runs there is nothing to cancel: it says so, and offers nothing.
  assert.ok(scheduled.includes('if (deleting.purging)') && scheduled.includes('FleetDeletion.UNDER_WAY'), 'a purge under way is offered a cancel');
  assert.ok(scheduled.includes('if (admin && !deleting.purging)'), 'Cancel and Agree are drawn while the purge runs');
  assert.match(OPS, /d\.opt\("purging"\) == true/);
  assert.match(scheduled, /title = \{ Text\(FleetDeletion\.CANCEL_TITLE\) \},\s*text = \{ Text\(FleetDeletion\.CANCEL_BODY\) \}/);
  assert.ok(scheduled.includes('FleetDeletion.KEEP_SCHEDULED'));
  assert.doesNotMatch(scheduled, /QuietButton\(FleetDeletion\.AGREE[^)]*destructive = true/);
});

test('Android signs the grant for its own fleet and admin, for a length the coordinator keeps, with this phone\'s key', () => {
  const page = between(OPS, 'private fun OperatorGrantPage(', 'private fun AddGitHubOrgPage(');
  const turnOn = fn(page, 'turnOn');
  assert.ok(turnOn.includes('fleet.fleetIdOrWhy()') && turnOn.includes('why ?: OperatorAccess.NO_FLEET_ID'), 'a grant for no fleet is made, or offline is called no fleet');
  assert.ok(turnOn.indexOf('OperatorAccess.signed(') >= 0 && turnOn.indexOf('OperatorAccess.signed(') < turnOn.indexOf('fleet.grantOperator('), 'signed before it is sent');
  assert.ok(turnOn.includes('OperatorAccess.NOT_SIGNED'));
  // A request that did not come back says why, not that it could not sign (review item 10).
  assert.match(turnOn, /\.onFailure \{ failed = OperatorAccess\.failure\(it\) \}/);
  assert.match(OPS, new RegExp(`IntentSigning\\.signingInput\\("${esc(OPERATOR_WIRE.context)}", grant\\)`));
  const name = (/** @type {string} */ k) => k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  const lengths = [...OPS.matchAll(/Length\((\w+), ([\d_]+)L\)/g)].map((m) => [m[1], Number(m[2].replace(/_/g, ''))]);
  assert.deepEqual(lengths, GRANT_CHOICES.map(([key, ms]) => [name(String(key)), ms]));
  assert.deepEqual(lengths.map(([, ms]) => ms), [...GRANT_DURATIONS_MS]);
  // A page, as on iOS, that says when it would end, with Turn on as the one filled button.
  assert.ok(page.includes('FullScreen(OperatorAccess.SHEET_TITLE, onDismiss, dismissLabel = OperatorAccess.CANCEL)'), 'the grant is a dialog, or leaving it says Done');
  assert.ok(page.includes('OperatorAccess.grantEnds('), 'the end is not previewed');
  assert.ok(page.includes('PrimaryButton(OperatorAccess.TURN_ON_BUTTON'));
  assert.ok(TESTS.includes(`"parity/${OPERATOR_WIRE.fixture}.json"`), 'OperatorGrantTest reads the fixture');
});

test('Android never takes a failed /api/me for "no fleet"', () => {
  // A NETWORK FAILURE recorded as "known, no fleet" signed every intent v1
  // and hid the operator section. The one place that says which fleet this
  // is, is /api/me's answer itself.
  assert.equal(FLEET.split('SigningFleet.heardFleet(').length - 1, 1, 'something other than an answer from /api/me records which fleet this is');
  assert.ok(fn(FLEET, 'me').includes('SigningFleet.heardFleet('), 'the one record is not /api/me\'s answer');
  // Closing the grant page mid-request asks again, so a grant that landed is shown.
  assert.ok(SECTIONS().includes('onDismiss = { granting = false; model.asked++ }'), 'a grant that landed after the page closed reads as off');
});

test('Android names its fleet inside every vault request it seals, and seals an organization\'s proof to the minter', () => {
  assert.equal(APP.split('Seal.VAULT_REQUEST_AAD, payload').length - 1, 1, 'one vault request builder');
  const ask = fn(VAULT, 'ask');
  assert.ok(ask.indexOf('payload.put("fleet", it)') >= 0 && ask.indexOf('payload.put("fleet", it)') < ask.indexOf('Seal.seal(pin'), 'named before it is sealed');
  assert.ok(SEAL.includes(`const val ORG_PROOF_AAD = ${kotlinLiteral(ORG_PROOF_AAD)}`), 'the proof\'s name is not the minter\'s');
  const page = between(OPS, 'private fun AddGitHubOrgPage(', '\n}\n');
  const add = fn(page, 'add');
  assert.ok(add.includes('DeviceSignIn.run('));
  assert.ok(add.includes('Seal.ORG_PROOF_AAD'), 'the proof is not sealed');
  assert.match(add, /\.put\("fleet", fleetId\)/);
  assert.ok(add.indexOf('fleet.fleetIdOrWhy()') >= 0 && add.indexOf('fleet.fleetIdOrWhy()') < add.indexOf('DeviceSignIn.run('), 'GitHub is asked before the fleet is known');
  assert.match(FLEET, /fun addGitHubOrg\(sealed: JSONObject\)/);
  assert.doesNotMatch(FLEET, /\.put\("verifier", verifier\)\.put\("redirectUri"/, 'a verifier goes to the coordinator in the clear');
  // A page, with a field, as on iOS.
  assert.ok(page.includes('FullScreen(GitHubOrgs.SHEET_TITLE, onDismiss, dismissLabel = OperatorAccess.CANCEL)'), 'adding is a dialog, or leaving it says Done');
  assert.doesNotMatch(OPS, /AlertDialog\([\s\S]{0,200}OutlinedTextField/, 'a field in a dialog');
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
  assert.ok(FLEET.includes('&before='), 'older rows are never asked for');
  assert.ok(SECTIONS().includes('OperatorAccess.AUDIT_MORE'), 'more rows are cut off quietly');
  // One older page at a time, and one that did not come says why.
  assert.ok(SECTIONS().includes('enabled = !model.loadingOlder') && fn(MODEL(), 'loadOlder').includes('if (loadingOlder) return'), 'two taps add a page twice');
  assert.ok(SECTIONS().includes('model.olderFailed?.let { UnknownLine(OperatorAccess.AUDIT_UNKNOWN, it) }'), 'an older page that failed is silent');
  // A suspended or deleted fleet is one sentence, the coordinator's.
  assert.ok(/targetState = model\.halted,[\s\S]{0,200}label = "halted"/.test(SECTIONS()) && MODEL().includes('OperatorAccess.halted('), 'a suspended fleet is three unknowns, or its sentence jumps');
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
  /** @param {string[]} pieces */
  const template = (pieces) => pieces.map((p) => esc(p)).join('\\$\\w+');
  for (const [key, pieces] of Object.entries(OPERATOR_TEMPLATES)) {
    assert.match(OPS, new RegExp(`"${template(pieces)}"`), key);
  }
  // Times in this phone's own zone, written as iOS writes them.
  for (const format of Object.values(OPERATOR_DATES)) {
    assert.ok(OPS.includes(`DateTimeFormatter.ofPattern("${format}", Locale.ENGLISH).withZone(ZoneId.systemDefault())`), format);
  }
  assert.doesNotMatch(OPS, /ZoneOffset\.UTC/);
  // And the deletion's moment, the one with a zone, is held in OperatorGrantTest to the shared sample.
  assert.ok(TESTS.includes(`TimeZone.getTimeZone("${ZONED_SAMPLE.zone}")`) && TESTS.includes(`assertEquals("${ZONED_SAMPLE.text}", OperatorAccess.zoned(${String(ZONED_SAMPLE.ms).replace(/\B(?=(\d{3})+(?!\d))/g, '_')}L))`), 'the zone is written however Android likes');
  assert.match(SECTIONS(), /title = \{ Text\(FleetDeletion\.ASK_TITLE\) \},\s*text = \{ Text\(FleetDeletion\.ASK_BODY\) \}/);
  assert.match(SECTIONS(), /Text\(OperatorAccess\.FOOTNOTE, style = Design\.Style\.micro/);
});

test('Android moves each change of state, and its rows are a thumb\'s size', () => {
  const sections = SECTIONS();
  for (const label of ['halted', 'operator access', 'deletion', 'organizations']) {
    assert.match(sections, new RegExp(`transitionSpec = \\{ \\(fadeIn\\(Design\\.Motion\\.change\\(\\)\\) togetherWith fadeOut\\(Design\\.Motion\\.change\\(\\)\\)\\)\\.using\\(null\\) \\},\\s*label = "${label}"`), label);
  }
  // A crossfade, not a resize that slides: no transition keeps the default SizeTransform.
  assert.equal(OPS.split('transitionSpec = {').length - 1, OPS.split('.using(null) },').length - 1, 'a transition keeps the default SizeTransform');
  // `using` is AnimatedContentTransitionScope's own, reached inside the
  // transitionSpec lambda; there is no top-level one to import, and the
  // import failed compileDebugKotlin with UNRESOLVED_IMPORT.
  assert.doesNotMatch(read(`${KT}OperatorAccess.kt`), /^import androidx\.compose\.animation\.using$/m);
  // What each one moves on compares by what it holds, so a reload that read the same does not move.
  for (const shape of ['data class Deleting(', 'data class Asked(', 'data class Org(', 'data class AuditRow(']) {
    assert.ok(OPS.includes(shape), `${shape.slice(11, -1)} compares by identity`);
  }
  assert.match(SCHEDULED(), /label = "scheduled deletion"/);
  assert.match(OPS, /AnimatedVisibility\(\s*visible = said != null && said\.section == section/);
  assert.match(sections, /Row\(Modifier\.fillMaxWidth\(\)\.heightIn\(min = 48\.dp\), verticalAlignment = Alignment\.CenterVertically\)/);
  assert.match(between(OPS, 'private fun GrantChoice(', 'private fun OperatorGrantPage('), /heightIn\(min = 48\.dp\)\.selectable\(selected = picked, role = Role\.RadioButton/);
});
