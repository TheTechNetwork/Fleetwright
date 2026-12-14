// Whether this phone's key is listed, on Android: said under You › GitHub,
// listed when the phone signs in to GitHub and before it signs an operator
// grant, and never refused in silence.
//
//   node --test test/key-listing-android-in-apps.test.js
//
// THE BUG THIS HOLDS. An admin signed in to GitHub turned operator access on
// and was refused "This phone's key is not listed yet … Sign in to GitHub
// under Runners on this phone": the grant was signed and sent with whatever
// the minter held, a key was listed only on the way to sending a machine a
// command, at most once in ten minutes, and a refusal was dropped where it
// fell, so nothing on the phone could say why and signing in again listed
// nothing. KeyListingTest.kt holds which sentence each state is; this file
// pins what no Kotlin test sees: when the phone lists, that a refusal reaches
// the screen, and the words, which test/helpers/key-listing-words.js holds to
// iOS's and the coordinator's not_listed sentence names.
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { androidSources } from './helpers/android-sources.js';
import { KEY_LISTING_WORDS } from './helpers/key-listing-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/android/app/src/main/java/network/thetech/fleetwright/${p}`, import.meta.url);
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

const SIGNING = bare(read('DeviceSigning.kt'));
const OPS = bare(read('OperatorAccess.kt'));
const GITHUB = bare(read('RunnersFromPhone.kt'));
const APP = bare(androidSources());

/** The body of `fun <name>` in `src`, to the closing brace at its indentation. @param {string} src @param {string} name */
function fn(src, name) {
  const at = src.indexOf(`fun ${name}(`);
  assert.ok(at >= 0, `fun ${name} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('the words are the ones iOS says and the coordinator names', () => {
  const kotlin = {
    listed: 'LISTED', notYet: 'NOT_YET', refusedLead: 'REFUSED_LEAD', listing: 'LISTING', listKey: 'LIST_KEY', grantLead: 'GRANT_LEAD', noAnswer: 'NO_ANSWER',
  };
  for (const [word, name] of Object.entries(kotlin)) {
    const said = new RegExp(`const val ${name} = "([^"]*)"`).exec(SIGNING)?.[1];
    assert.equal(said, KEY_LISTING_WORDS[/** @type {keyof typeof KEY_LISTING_WORDS} */ (word)], `KeyListing.${name}`);
  }
});

test('turning operator access on lists this phone\'s key first, and says the vault\'s reason rather than send a grant it cannot back', () => {
  const turnOn = fn(OPS, 'turnOn');
  const listed = turnOn.indexOf('.listNow(');
  const signed = turnOn.indexOf('OperatorAccess.signed(');
  assert.ok(listed >= 0 && signed > listed, 'the grant is signed without listing the key first');
  // Stopped, before anything is signed, with the vault's own sentence.
  const stop = turnOn.slice(listed, signed);
  assert.match(stop, /isFailure/);
  assert.match(stop, /failed = KeyListing\.grantStopped\(KeyListing\.refusal\)/);
  assert.match(stop, /return@launch/);
  // A key the fleet says the minter does not hold is not marked listed here.
  assert.match(turnOn, /"not_listed"\) signing\.forgetListed\(\)/);
});

test('signing in to GitHub lists the key, and You › GitHub says whether it is listed, with a button only while it is not', () => {
  // THE SIGN-IN LISTS IT, as every sentence that sends a person there says.
  const signIn = GITHUB.slice(GITHUB.indexOf('phone.signInWith('));
  assert.match(signIn.slice(0, signIn.indexOf('\n                    },')), /if \(it\.isSuccess\) listKey\(\)/, 'signing in to GitHub lists nothing');
  // listKey asks now, whatever the ten minutes say.
  const listKey = fn(GITHUB, 'listKey');
  assert.match(listKey, /\.listNow\(/);
  assert.doesNotMatch(listKey, /listIfNeeded/);
  // THE LINE, from the vault's last word, and the one button that changes it (C-2).
  assert.match(GITHUB, /KeyListing\.line\(listed, keyRefusal\)/);
  assert.match(GITHUB, /if \(!listed\) \{\s*QuietButton\(KeyListing\.LIST_KEY,[^\n]*listKey\(\)/);
  // Drawn under the sign-in, and only while signed in: it is that sign-in that lists the key.
  const shown = GITHUB.indexOf('KeyListing.line(');
  assert.ok(shown > GITHUB.indexOf('if (signedIn) {') && shown < GITHUB.indexOf('} else {', GITHUB.indexOf('if (signedIn) {')));
});

test('a refused listing is kept for the screen, never dropped, wherever it was asked from', () => {
  // ONE CALL to the vault for it, and that one keeps what the vault said.
  assert.equal(APP.split('.listDeviceKey(').length - 1, 1, 'the key is listed from somewhere that does not keep the refusal');
  const listNow = fn(SIGNING, 'listNow');
  assert.match(listNow, /\.listDeviceKey\(/);
  assert.match(listNow, /KeyListing\.refusal = /);
  // The ten-minute listing on the way to a machine goes through it.
  assert.match(fn(SIGNING, 'listIfNeeded'), /listNow\(fleet\)/);
});
