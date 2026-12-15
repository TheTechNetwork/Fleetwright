// The listing, read from the document somebody actually wrote.
//
// WHAT THIS IS FOR. The copy for both stores has always lived in
// apps/store-listing.md — reviewed in pull requests, argued over, kept current
// — and was then retyped into two web consoles. The pipeline builds, signs,
// uploads, distributes to testers and submits for review with nobody touching
// anything, and stopped one step short of the words on the page.
//
// That last step is where a listing goes stale: nobody re-pastes a description
// they only changed slightly, so the repository and the store drift, and the
// repository is the one that looks authoritative.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { storeListing, checkWhatsNew, LISTING_PATH, CHANGELOG_PATH } from '../tools/store-listing.mjs';
import { sections } from '../src/core/changelog.js';

/** The sections every document now has to carry, for fixtures about other things. */
const TAIL = [
  '## App Store description (4000 char max)', '', '```', 'the iOS copy', '```', '',
  '## Keywords (100 char max)', '', '```', 'a,b', '```', '',
  '## Support URL', '', '```', 'https://example.test/support', '```', '',
  '## Privacy policy URL', '', '```', 'https://example.test/privacy', '```', '',
  '## Copyright', '', '```', '© 2026 Example', '```', '',
].join('\n');

/** Write a listing document and read it back. */
function parse(md) {
  const dir = mkdtempSync(path.join(tmpdir(), 'listing-'));
  const p = path.join(dir, 'store-listing.md');
  writeFileSync(p, md);
  try {
    return storeListing(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the real document parses, and is what ships', () => {
  // AGAINST THE ACTUAL FILE, not a fixture. A parser that only ever sees its
  // own examples is a parser that breaks the first time somebody edits the
  // document — which is a thing they are supposed to be able to do freely.
  const l = storeListing();
  assert.equal(l.name, 'Fleetwright');
  assert.ok(l.short.length > 20, 'the short description is empty or truncated');
  assert.ok(l.full.length > 500, 'the full description is empty or truncated');
  // And it is the copy from the document rather than something invented.
  const md = readFileSync(LISTING_PATH, 'utf8');
  assert.ok(md.includes(l.full.split('\n')[0]), 'the description did not come from the document');
});

test('the FIRST block wins, because the alternates are alternates', () => {
  // "Short description" carries a primary and two A/B candidates, with the
  // primary first and the others introduced as alternates. Taking the last
  // would publish a candidate; taking all of them would publish three
  // sentences glued together.
  const l = parse([
    '## App name (30 char max)', '', '```', 'Fleetwright', '```', '',
    '## Short description (80 char max)', '',
    '**Primary**', '', '```', 'the one that ships', '```', '',
    'Alternates:', '', '```', 'not this one', '```', '',
    '## Full description (4000 char max)', '', '```', 'body', '```', '',
  ].join('\n') + TAIL);
  assert.equal(l.short, 'the one that ships');
});

test('a missing block is refused, not filled from the section below', () => {
  // THE FAILURE MODE OF A LENIENT PARSER HERE IS A STORE PAGE WITH THE WRONG
  // TEXT ON IT. Reaching past a heading for the next block available would put
  // the full description in the app name field, silently, on a real listing.
  assert.throws(
    () => parse([
      '## App name (30 char max)', '', '```', 'Fleetwright', '```', '',
      '## Short description (80 char max)', '', 'somebody deleted the block', '',
      '## Full description (4000 char max)', '', '```', 'body', '```', '',
    ].join('\n')),
    /Short description/,
    'a missing block was filled from somewhere else',
  );
});

test('a heading that is not there names itself', () => {
  assert.throws(
    () => parse('## App name (30 char max)\n\n```\nFleetwright\n```\n'),
    /Short description/,
  );
});

test('the store limits are checked here, not discovered on upload', () => {
  // A field one character over is refused by the API with a message about the
  // attribute, on a release run, minutes after the build — and the release is
  // what stops. Failing on the copy is cheap; failing on the shipment is not.
  assert.throws(
    () => parse([
      '## App name (30 char max)', '', '```', 'x'.repeat(31), '```', '',
      '## Short description (80 char max)', '', '```', 'short', '```', '',
      '## Full description (4000 char max)', '', '```', 'body', '```', '',
    ].join('\n') + TAIL),
    /App name is 31 characters; the limit is 30/,
  );
});

test('the release applies the listing, and never dies for want of it', () => {
  // A listing that cannot be read is not a reason to drop a release: the copy
  // already on the store is what stays, and it says so.
  const src = readFileSync(new URL('../tools/appstore-release.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ storeListing \} from '\.\/store-listing\.mjs'/);
  assert.match(src, /attributes\.description = listing\.appStore/);
  // Short description is Play's field; promotional text is the App Store's
  // equivalent slot, and the only one editable without a new version.
  assert.match(src, /attributes\.promotionalText = listing\.short/);
  assert.match(src, /::warning::store listing not applied/);

  // ONE PATCH, because they are one object: two requests would leave a version
  // half-updated when the second failed.
  const block = src.slice(src.indexOf('const attributes = {}'), src.indexOf('// Submission, via'));
  assert.equal((block.match(/method: 'PATCH'/g) || []).length, 1, 'the listing is written in more than one request');
});

test('the fields App Store Connect wanted typed come from the document too', () => {
  // The first submission was refused for keywords, a support URL and a
  // copyright line, with the description already applied from this file.
  const l = storeListing();
  assert.ok(l.keywords.length > 0 && l.keywords.length <= 100);
  assert.doesNotMatch(l.keywords, /, /, 'Apple counts the space after a comma');
  assert.match(l.supportUrl, /^https:\/\/\S+$/);
  // The bare domain's, which the demo Worker answers (worker/deploy-hosts.sh),
  // and not one fleet's address: a fleet can move or be deleted.
  assert.match(l.privacyPolicyUrl, /^https:\/\/fltwrt\.com\/privacy$/);
  assert.match(l.copyright, /^© \d{4} /);

  const src = readFileSync(new URL('../tools/appstore-release.mjs', import.meta.url), 'utf8');
  assert.match(src, /attributes\.keywords = listing\.keywords/);
  assert.match(src, /attributes\.supportUrl = listing\.supportUrl/);
  assert.match(src, /copyright: listing\.copyright/);
  assert.match(src, /privacyPolicyUrl: listing\.privacyPolicyUrl/);
  // Written before the submission, which is where Apple checks them.
  assert.ok(src.indexOf('await writeVersionFacts(') < src.indexOf("'/v1/reviewSubmissionItems'"));
});

test('the document is where both stores read from, not one of them', () => {
  // It lived under apps/android/ while its own text tells you what to type into
  // App Store Connect. A single source filed under one of the two consumers is
  // a single source until somebody tidies up.
  assert.match(LISTING_PATH.pathname, /apps\/store-listing\.md$/);
  const md = readFileSync(LISTING_PATH, 'utf8');
  assert.match(md, /App Store Connect/, 'the shared document stopped covering the App Store');
  assert.match(md, /Play/, 'the shared document stopped covering Play');
});

test('the App Store gets its own description, with no other platform in it', () => {
  // App Review rejected 0.4.15 under guideline 2.3.10 for the Play copy, which
  // the App Store was being sent: "remove Android references". The real
  // document's App Store block is what ships, so it is the one checked.
  const l = storeListing();
  assert.notEqual(l.appStore, l.full, 'the App Store is being sent the Play description again');
  assert.doesNotMatch(l.appStore, /android|google|play store|\bapk\b/i);
  assert.match(l.appStore, /Sign in with Apple|sign in with Apple/, 'the App Store copy does not name the sign-in the iOS app offers');
  assert.match(l.appStore, /Look around the demo fleet/, 'the App Store copy lost the way in that needs no fleet');

  // And the parser refuses one that does, naming the word, so the next edit
  // that pastes Play's copy across fails here rather than in App Review.
  const withAndroid = [
    '## App name (30 char max)', '', '```', 'Fleetwright', '```', '',
    '## Short description (80 char max)', '', '```', 'short', '```', '',
    '## Full description (4000 char max)', '', '```', 'body', '```', '',
    '## App Store description (4000 char max)', '', '```', 'Requires Android 11 or later.', '```', '',
  ].join('\n') + TAIL.slice(TAIL.indexOf('## Keywords'));
  assert.throws(() => parse(withAndroid), /mentions "Android".*2\.3\.10/);
});

test("the App Store's What's New names no other platform, in this release or the next", () => {
  // The other text the App Store is sent, and the one nothing checked: the
  // first 4,000 characters of the top CHANGELOG section. AGAINST THE REAL
  // FILE, so a line naming Android near the top of a version, or of Next, fails
  // the pull request that writes it.
  const { release } = checkWhatsNew();
  assert.ok(release, 'CHANGELOG.md has no version section to send');
  // And what it checked is what the release sends: the script ios.yml runs.
  const sent = execFileSync(process.execPath, ['scripts/release-notes.mjs', '--max', '4000'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  });
  assert.equal(release.text, sent.trimEnd(), 'the guard read a different text from the one the App Store is sent');
});

test("What's New is refused when its first 4,000 characters name Android, and only then", () => {
  // Real sections, which do not change once released. 0.4.16 names Android
  // inside its first 4,000 characters; 0.4.17 does too, but only after them,
  // where the App Store never sees it.
  const real = sections(readFileSync(CHANGELOG_PATH, 'utf8'));
  const at = (/** @type {string} */ v) => {
    const s = real.find((x) => x.version === v);
    assert.ok(s, `CHANGELOG.md lost its ${v} section`);
    return s;
  };
  const log = (/** @type {string} */ next, /** @type {{ version: string, date: string, body: string }} */ s) =>
    `# Changelog\n\n## Next\n\n${next}\n\n## ${s.version} — ${s.date}\n\n${s.body}\n`;

  const v0417 = at('0.4.17');
  assert.match(v0417.body, /android/i, 'the fixture no longer names Android at all, so its pass proves nothing');
  assert.doesNotThrow(() => checkWhatsNew(log('Nothing yet.', v0417)));

  assert.throws(() => checkWhatsNew(log('Nothing yet.', at('0.4.16'))), /CHANGELOG\.md 0\.4\.16: .*mentions "Android".*2\.3\.10/);

  // Next becomes the next release's text, so a line there is refused now.
  assert.throws(
    () => checkWhatsNew(log('- **Sessions start faster on Android.**', v0417)),
    /CHANGELOG\.md Next: "Android" is in the first 4,000 characters/,
  );
});
