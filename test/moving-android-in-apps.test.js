// Moving, on the Android phone: the phone follows its fleet to an address of
// its own, and an admin sees what still uses the old one and moves its
// machines.
//
//   node --test test/moving-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.
// Whether a move verifies, which changes to it do not, and what a reply from
// /api/moving comes to are run on real JSON by MoveVerifyTest.kt against
// test/fixtures/parity/relocate-move.json. What is pinned here is what no
// Kotlin unit test sees and a person or the wire does:
//
//   1. THE CHECKS GATE THE ADDRESS: the stored address is rewritten in one
//      place, after Moving.verified said yes, and a failed check is said
//      (C-5) rather than followed or kept quiet.
//   2. THE ROUTES: /api/me's `moved`, /api/moving and the `relocate` intent,
//      asked with the app's own credentialed requests.
//   3. WHO SEES WHAT: the section for an admin, not viewing as a member, not
//      in the demo, and only once the fleet says it moved; a Move button only
//      where the coordinator says the machine can take one (C-2).
//   4. THE SHARED SENTENCES (test/helpers/moving-words.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { androidSources } from './helpers/android-sources.js';
import { ADDRESS_PLACEHOLDER, MOVING_TEMPLATES, MOVING_WIRE, MOVING_WORDS, SPEAKS_UNKNOWN } from './helpers/moving-words.js';
import { MOVE_TO_RE } from '../src/fleet/protocol/relocate.js';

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

const MOVING = bare(read(`${KT}Moving.kt`));
const FLEET = bare(read(`${KT}Fleet.kt`));
const YOU = bare(read(`${KT}YouScreen.kt`));
const ROOT = bare(read(`${KT}MainActivity.kt`));
const TESTS = read('test/java/network/thetech/fleetwright/MoveVerifyTest.kt');
const APP = bare(androidSources());

/** The body of `fun <name>` in `src`, to the closing brace at its indentation. @param {string} src @param {string} name */
function fn(src, name) {
  const at = src.indexOf(`fun ${name}(`);
  assert.ok(at >= 0, `fun ${name} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('Android rewrites the fleet address in one place, after every check held, and says when one did not', () => {
  const follow = fn(MOVING, 'follow');
  assert.equal(APP.split('settings.coordinatorUrl = moved').length - 1, 1, 'one place follows a move');
  const checked = follow.indexOf('verified(offer.move');
  assert.ok(checked >= 0 && checked < follow.indexOf('settings.coordinatorUrl = moved'), 'the address changes only after the checks');
  assert.match(follow, /if \(moved == null\) \{\s*doubt = true\s*return\s*\}/);
  assert.match(YOU, /if \(Moving\.doubt\) Hint\(Moving\.CANNOT_TELL, color = Design\.Palette\.bad\.now\)/);
  // A run that finds the address changed under it says nothing about it, as
  // on iOS; two runs never overlap, since a new LaunchedEffect key cancels
  // the one under way.
  const changed = follow.indexOf('if (settings.coordinatorUrl != here) return');
  assert.ok(changed >= 0 && changed < checked, 'a run that finds the address changed sets no doubt');
  assert.match(follow, /SigningFleet\.carry\(here, moved\)/);
  assert.match(follow, /LocalNotice\.post\(context, NOTICE_TITLE, noticeBody\(host\(moved\)\)\)/);
  // Asked once signed in, and on every return to the front, from the app's
  // root, never in the demo.
  assert.match(ROOT, /LaunchedEffect\(signedIn, resumes\) \{\s*if \(signedIn\) Moving\.follow\(context, settings\)\s*\}/);
  assert.match(ROOT, /Lifecycle\.Event\.ON_RESUME\) resumes\+\+/);
  assert.match(follow, /if \(here\.isBlank\(\) \|\| settings\.credential\.isBlank\(\) \|\| Demo\.isActive\(here\)\) return/);
  // You reads the address again the moment the phone follows.
  assert.match(YOU, /val followed = Moving\.followed/);
});

test('Android checks the move the way a box does: one label under fltwrt.com, its own fleet and address, the window, one minter key, and the signature', () => {
  const verified = fn(MOVING, 'verified');
  const kotlin = /val TO_RE = Regex\("([^"]+)"\)/.exec(MOVING)?.[1];
  assert.equal(kotlin?.replace(/\\\\/g, '\\'), MOVE_TO_RE.source.replace(/\\\//g, '/'));
  assert.match(verified, /!TO_RE\.matches\(to\) \|\| tidy\(from\) != tidy\(storedUrl\)/);
  assert.match(verified, /fleet != fleetId/);
  assert.match(verified, /nowMs < notBefore \|\| nowMs > notAfter/);
  assert.match(verified, /keyHere\.optString\("x"\) != keyThere\.optString\("x"\) \|\| keyHere\.optString\("y"\) != keyThere\.optString\("y"\)/);
  assert.match(verified, new RegExp(`IntentSigning\\.signingInput\\("${esc(MOVING_WIRE.context)}", payload\\)`));
  assert.match(verified, /XoSetup\.verifyKeySig\(keyThere, signature, input\)/);
  assert.match(MOVING, new RegExp(`const val MINTER_KEY_PATH = "${esc(MOVING_WIRE.minterKeyPath)}"`));
  assert.ok(TESTS.includes(`"parity/${MOVING_WIRE.fixture}.json"`), 'MoveVerifyTest reads the fixture');
});

test('Android asks /api/me, /api/moving and relocate with its own credentialed requests', () => {
  const offer = fn(FLEET, 'movedOffer');
  assert.match(offer, new RegExp(`get\\("${esc(MOVING_WIRE.me)}"\\)`));
  assert.match(offer, new RegExp(`reply\\.optJSONObject\\("${esc(MOVING_WIRE.movedField)}"\\)`));
  assert.match(FLEET, new RegExp(`fun moving\\(\\): Result<Pair<Int, String>> = withContext\\(Dispatchers\\.IO\\) \\{\\s*runCatching \\{ exchange\\("GET", "${esc(MOVING_WIRE.route)}", null\\) \\}`));
  assert.match(FLEET, new RegExp(`fun relocate\\(host: String\\): Reply = intent\\("${esc(MOVING_WIRE.verb)}", host = host\\)`));
  // The wire's name for a machine's protocol.
  assert.match(MOVING, /o\.opt\("protocol"\) as\? Int/);
});

test('Android shows the fleet address to an admin alone, once the fleet moved, and Move only where a machine can take it', () => {
  assert.match(YOU, /if \(signedIn && admin == true && !viewAsMember && !inDemo\) \{\s*when \(val got = moving\) \{\s*is Moving\.Loaded\.Moved -> FleetAddressSection\(/);
  assert.equal(APP.split('FleetAddressSection(settings,').length - 1, 1, 'drawn in one place');
  assert.match(YOU, /if \(!signedIn \|\| admin != true \|\| viewAsMember \|\| inDemo\) \{\s*moving = Moving\.Loaded\.Hidden/);
  const loaded = fn(MOVING, 'loaded');
  assert.match(loaded, /if \(status == 404 \|\| status == 403\) return Loaded\.Hidden/);
  assert.match(loaded, /if \(reply\.opt\("moved"\) != true\) return Loaded\.Hidden/);
  assert.match(loaded, /return Loaded\.Failed\(answered\(status\)\)/);
  assert.match(MOVING, /if \(h\.canMove\) \{\s*QuietButton\(\s*Moving\.MOVE_BUTTON/);
  assert.equal(APP.split('Moving.MOVE_BUTTON').length - 1, 1, 'one Move button');
  assert.doesNotMatch(MOVING, />= ?2[0-9]\b/);
  assert.match(MOVING, /h\.handEdit\?\.let \{ edit ->\s*Hint\(Moving\.speaks\(h\.protocol\)\)/);
  assert.match(MOVING, /setPrimaryClip\(android\.content\.ClipData\.newPlainText\("[^"]+", edit\)\)/);
  // A target a thumb can hit: QuietButton is 48dp tall, and so is each row.
  assert.ok(MOVING.split('heightIn(min = 48.dp)').length - 1 >= 2, 'rows are 48dp tall');
});

test('Android says the same sentences as iOS', () => {
  const name = (/** @type {string} */ k) => k.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
  for (const [key, words] of Object.entries(MOVING_WORDS)) {
    assert.ok(MOVING.includes(`const val ${name(key)} = "${words}"`), `${key} is "${words}"`);
  }
  /** @param {string[]} pieces @param {string[]} values */
  const template = (pieces, values) => pieces.map((p, i) => esc(p) + (i < values.length ? values[i] : '')).join('');
  const v = (/** @type {string} */ n) => `\\$${n}`;
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.noticeBody, [v('host')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.here, [v('to'), v('from'), v('until')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.lastUsed, [v('relative')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.speaks, [v('version')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.answered, [v('status')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.copyFor, [v('host')])}"`));
  assert.ok(MOVING.includes(`const val SPEAKS_UNKNOWN = "${SPEAKS_UNKNOWN}"`));
  // The date in the sentence is written the way iOS writes it.
  assert.match(MOVING, /DateTimeFormatter\.ofPattern\("d MMMM yyyy", Locale\.ENGLISH\)\.withZone\(ZoneOffset\.UTC\)/);
});

test('Android suggests a fleet address of its own when a person first types one', () => {
  assert.ok(YOU.includes(`placeholder = { Text("${ADDRESS_PLACEHOLDER}") }`));
});
