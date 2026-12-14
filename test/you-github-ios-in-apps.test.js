// Where iOS sends a person to list this phone's key: You › GitHub, which
// signs in and lists the key and has a button that asks again, and never
// under Runners, a heading this phone does not have any more.
//
//   node --test test/you-github-ios-in-apps.test.js
//
// THE BUG THIS HOLDS. The GitHub sign-in moved from a "Runners" heading to
// You › GitHub, and four sentences that send a person there did not: what is
// said in place of the toggle that lets a session start sessions, an MCP
// client's delegation that could not be signed, an engine sign-in a box
// refused for want of a signature, and Remove member with no GitHub sign-in.
// Each said "under Runners", so a person was sent nowhere, and one signed in
// already was told only to sign in. The words are one list with Android's
// (test/helpers/key-listing-words.js), which
// test/you-github-android-in-apps.test.js holds the other phone to.
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.

import test from 'node:test';
import assert from 'node:assert/strict';

import { iosSources } from './helpers/ios-sources.js';
import { RUNNERS_AS_A_PLACE, YOU_GITHUB_WORDS, bare } from './helpers/key-listing-words.js';

const APP = bare(iosSources());

test('iOS says every sentence that sends a person to list this phone’s key in the words Android uses', () => {
  for (const words of [
    `static let notListed = "${YOU_GITHUB_WORDS.notListed}"`,
    `case "signature_required": return "\\(box)${YOU_GITHUB_WORDS.engineSignature}"`,
    `let removalNeedsGitHub = "${YOU_GITHUB_WORDS.removalNeedsGitHub}"`,
  ]) assert.ok(APP.includes(words), `iOS does not say: ${words}`);
  // An MCP client's delegation that could not be signed says the same as
  // the toggle, from the one constant, so the two cannot drift apart.
  const allowMCP = APP.slice(APP.indexOf('func allowMCP(days: Int, members:'), APP.indexOf('\n    }\n', APP.indexOf('func allowMCP(days: Int, members:')));
  assert.match(allowMCP, /guard let d = made\.first else \{\s*return Reply\(ok: false, text: SessionTrees\.notListed, sessions: nil\)/);
});

test('no sentence iOS says names the Runners heading as a place', () => {
  const said = APP.split('\n').filter((line) => RUNNERS_AS_A_PLACE.test(line)).map((line) => line.trim());
  assert.deepEqual(said, []);
});
