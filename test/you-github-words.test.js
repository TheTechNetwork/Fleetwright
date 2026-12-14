// No sentence the coordinator, the Worker or the minter says sends a person
// under Runners, a heading neither phone has any more.
//
//   node --test test/you-github-words.test.js
//
// THE BUG THIS HOLDS. Both phones had a "Runners" heading where a person
// signed in to GitHub. It moved to You › GitHub, and the sentences that send a
// person there to list their phone's key did not: a phone's request refused
// for want of a signature said "Sign in to GitHub under Runners", and the
// vault's not_bound said "under Runners from this phone". What each now says
// is held where it is said (test/signed-carry.test.js, test/vault.test.js);
// this holds the place, which a sentence written next could get wrong again.
// Each phone's own test holds its Kotlin or Swift to the same
// (test/you-github-android-in-apps.test.js, test/you-github-ios-in-apps.test.js).
//
// A read of the source, because the sentences are many and spread across
// every refusal: what is checked is the text a person reads, with the
// comments taken out, so a note about what a sentence used to say passes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { RUNNERS_AS_A_PLACE, bare } from './helpers/key-listing-words.js';

/** Every .js file under `dir`, relative to the repository. @param {string} dir @returns {string[]} */
function files(dir) {
  const root = new URL(`../${dir}/`, import.meta.url);
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.js') && !f.includes('node_modules'))
    .map((f) => `${dir}/${f}`);
}

test('no sentence the coordinator, the Worker or the minter says names the Runners heading as a place', () => {
  const said = [...files('src'), ...files('worker/src')].flatMap((f) => {
    const text = bare(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
    return text.split('\n').filter((line) => RUNNERS_AS_A_PLACE.test(line)).map((line) => `${f}: ${line.trim()}`);
  });
  assert.deepEqual(said, []);
});
