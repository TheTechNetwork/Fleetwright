// Where Android sends a person to list this phone's key: You › GitHub, which
// signs in and lists the key and has a button that asks again, and never
// under Runners, a heading this phone does not have any more.
//
//   node --test test/you-github-android-in-apps.test.js
//
// THE BUG THIS HOLDS. The GitHub sign-in moved from a "Runners" heading to
// You › GitHub, and four sentences that send a person there did not: what is
// said in place of the toggle that lets a session start sessions, an MCP
// client's delegation that could not be signed, an engine sign-in a box
// refused for want of a signature, and Remove member with no GitHub sign-in.
// Each said "under Runners", so a person was sent nowhere, and one signed in
// already was told only to sign in. The words are one list with iOS's
// (test/helpers/key-listing-words.js), which test/you-github-ios-in-apps.test.js
// holds the iPhone to.
//
// A read of the Kotlin, like every *-in-apps test: it compiles only in CI.

import test from 'node:test';
import assert from 'node:assert/strict';

import { androidSources } from './helpers/android-sources.js';
import { RUNNERS_AS_A_PLACE, YOU_GITHUB_WORDS, bare } from './helpers/key-listing-words.js';

const APP = bare(androidSources());

test('Android says every sentence that sends a person to list this phone’s key in the words iOS uses', () => {
  for (const words of [
    `const val NOT_LISTED = "${YOU_GITHUB_WORDS.notListed}"`,
    `"signature_required" -> "$box${YOU_GITHUB_WORDS.engineSignature}"`,
    `const val REMOVAL_NEEDS_GITHUB = "${YOU_GITHUB_WORDS.removalNeedsGitHub}"`,
  ]) assert.ok(APP.includes(words), `Android does not say: ${words}`);
  // An MCP client's delegation that could not be signed says the same as
  // the toggle, from the one constant, so the two cannot drift apart.
  const allowMcp = APP.slice(APP.indexOf('suspend fun allowMcp('), APP.indexOf('\n    }\n', APP.indexOf('suspend fun allowMcp(')));
  assert.match(allowMcp, /\?: return@withContext Reply\(false, SessionTreesWords\.NOT_LISTED, emptyList\(\)\)/);
});

test('no sentence Android says names the Runners heading as a place', () => {
  const said = APP.split('\n').filter((line) => RUNNERS_AS_A_PLACE.test(line)).map((line) => line.trim());
  assert.deepEqual(said, []);
});
