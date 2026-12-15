// The store listing, as data, from the document somebody actually wrote.
//
// WHY THIS EXISTS. The copy for both stores has always lived in
// apps/store-listing.md — reviewed in pull requests, argued over, kept current
// — and then somebody retyped it into two web consoles. The pipeline builds,
// signs, uploads, distributes to testers and submits for review without a human
// touching anything, and stops one step short of the words on the page.
//
// That last step is where a listing goes stale: nobody re-pastes a description
// they only changed slightly, so the repository and the store drift, and the
// repository is the one that looks authoritative.
//
// THE DOCUMENT STAYS THE SOURCE, rather than being replaced by a YAML file with
// the prose moved into it. It is written for a person deciding what the app
// should say, it carries the reasoning and the alternates, and a version of it
// that reads like configuration would stop being read. So this parses it, the
// same way scripts/release-notes.mjs parses CHANGELOG.md.
//
// IT REFUSES RATHER THAN GUESSES. A heading it cannot find, or one whose block
// is empty, is an error naming the heading — because the failure mode of a
// lenient parser here is a store page that publishes an empty description.

import { readFileSync } from 'node:fs';

import { sections, fit } from '../src/core/changelog.js';

/** Where the one document lives. Both stores read it; neither owns it. */
export const LISTING_PATH = new URL('../apps/store-listing.md', import.meta.url);

/** Where the App Store's "What's New" comes from, through scripts/release-notes.mjs. */
export const CHANGELOG_PATH = new URL('../CHANGELOG.md', import.meta.url);

/**
 * Words for another platform's store or its sign-in: what App Review named
 * under guideline 2.3.10 when it rejected 0.4.15 ("remove Android
 * references"). The iOS app has neither. One list for every text the App Store
 * is sent, so the description and the release notes cannot disagree about
 * what counts.
 */
const ELSEWHERE = /\b(android|google play|play store|apk)\b|sign in with google/i;

/**
 * The first words in `text` that name another platform, or null.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function otherPlatform(text) {
  const m = ELSEWHERE.exec(String(text || ''));
  return m ? m[0] : null;
}

/**
 * The first fenced block under a heading.
 *
 * FIRST, DELIBERATELY. "Short description" carries a primary and two
 * alternates, with the primary first and the alternates introduced as
 * alternates. Taking the last would publish an A/B candidate; taking all of
 * them would publish three sentences glued together.
 *
 * @param {string} md @param {RegExp} heading
 * @returns {string|null}
 */
function blockUnder(md, heading) {
  const lines = md.split('\n');
  const at = lines.findIndex((l) => l.startsWith('## ') && heading.test(l));
  if (at < 0) return null;
  for (let i = at + 1; i < lines.length; i++) {
    // The next heading ends the section — a missing block must not be filled
    // from the section below it.
    if (lines[i].startsWith('## ')) return null;
    if (lines[i].trimEnd() === '```') {
      const body = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trimEnd() === '```') return body.join('\n').trim() || null;
        body.push(lines[j]);
      }
      return null;
    }
  }
  return null;
}

/** @param {string} md @param {RegExp} heading @param {string} what */
function required(md, heading, what) {
  const got = blockUnder(md, heading);
  if (!got) {
    throw new Error(
      `apps/store-listing.md has no usable "${what}" — expected a fenced block under that heading.\n` +
        'The document is the source for both stores; a missing block is a store page with an empty field.',
    );
  }
  return got;
}

/**
 * What both stores need, read once.
 *
 * @param {string|URL} [path]
 */
export function storeListing(path = LISTING_PATH) {
  const md = readFileSync(path, 'utf8');
  const name = required(md, /App name/i, 'App name');
  const short = required(md, /Short description/i, 'Short description');
  const full = required(md, /Full description/i, 'Full description');
  // THE APP STORE'S OWN DESCRIPTION. It used to be sent Play's, and App Review
  // rejected 0.4.15 under guideline 2.3.10 for it: "remove Android
  // references". Play's copy is about an APK, a Google sign-in and Android 11;
  // none of that describes the iOS app.
  const appStore = required(md, /^## App Store description/i, 'App Store description');
  // Refused here, not on review a week later. Words for another platform's
  // store or its sign-in are what 2.3.10 named; the iOS app has neither.
  const elsewhere = otherPlatform(appStore);
  if (elsewhere) {
    throw new Error(
      `the App Store description mentions "${elsewhere}" — App Review rejects that under guideline 2.3.10.\n` +
        'It is the iOS app on that page; Play has a description of its own.',
    );
  }
  // THE FIELDS APP STORE CONNECT STILL WANTED TYPED after the description
  // arrived: the first submission was refused for every one of them, with the
  // answers in nobody's head. Required, like the rest — an empty keyword
  // field is a store page nobody finds.
  const keywords = required(md, /^## Keywords/i, 'Keywords');
  const supportUrl = required(md, /^## Support URL/i, 'Support URL');
  const privacyPolicyUrl = required(md, /^## Privacy policy URL/i, 'Privacy policy URL');
  const copyright = required(md, /^## Copyright/i, 'Copyright');

  // THE LIMITS ARE APPLE'S AND GOOGLE'S, checked here rather than discovered on
  // upload. A field one character over is refused by the API with a message
  // about the attribute, on a release run, minutes after the build.
  const tooLong = [
    ['App name', name, 30],
    ['Short description', short, 80],
    ['Full description', full, 4000],
    ['App Store description', appStore, 4000],
    ['Keywords', keywords, 100],
  ].filter(([, v, max]) => String(v).length > Number(max));
  if (tooLong.length) {
    throw new Error(
      tooLong.map(([k, v, max]) => `${k} is ${String(v).length} characters; the limit is ${max}`).join('\n'),
    );
  }

  for (const [k, v] of [['Support URL', supportUrl], ['Privacy policy URL', privacyPolicyUrl]]) {
    if (!/^https:\/\/\S+$/.test(v)) throw new Error(`${k} is not one https URL: ${JSON.stringify(v)}`);
  }

  return { name, short, full, appStore, keywords, supportUrl, privacyPolicyUrl, copyright };
}

/** Apple's limit for whatsNew, and what .github/workflows/ios.yml asks scripts/release-notes.mjs for. */
const WHATS_NEW_MAX = 4000;

/**
 * THE OTHER TEXT THE APP STORE IS SENT. The description above is checked;
 * "What's New in This Version" was not. It is the first 4,000 characters of
 * the top section of CHANGELOG.md, cut by `fit` exactly as
 * `node scripts/release-notes.mjs --max 4000` cuts it for ios.yml and
 * tools/appstore-release.mjs, and App Review reads it as metadata under the
 * same guideline. The changelog is written for both phones, so a line about
 * the Android app is a normal thing to write, and nothing stopped one from
 * reaching the App Store.
 *
 * TWO SECTIONS. The top version is what a release sends now. `## Next` is
 * what the next one will send, so it is checked too, in the same window, so
 * the line is refused in the pull request that writes it and not in the one
 * that cuts the release. The window there is approximate: a cut adds a lead
 * paragraph above the lines and may reorder them, which is why the version
 * section is checked again once it has a number.
 *
 * Below the window is fine. Only the first 4,000 characters reach the App
 * Store, and the whole section still reaches the GitHub release.
 *
 * @param {string} [changelog] the text of CHANGELOG.md
 * @returns {{ release: { version: string, text: string } | null, next: string | null }} what was checked
 */
export function checkWhatsNew(changelog = readFileSync(CHANGELOG_PATH, 'utf8')) {
  const top = sections(changelog)[0] || null;
  const release = top && { version: top.version, text: fit(top.body, WHATS_NEW_MAX) };
  const nextBody = nextSection(changelog);
  const next = nextBody === null ? null : fit(nextBody, WHATS_NEW_MAX);

  const problems = [];
  const inRelease = release ? otherPlatform(release.text) : null;
  if (release && inRelease) {
    problems.push(
      `CHANGELOG.md ${release.version}: the App Store's "What's New" mentions "${inRelease}", and App Review rejects that under guideline 2.3.10.`,
    );
  }
  const inNext = next && otherPlatform(next);
  if (inNext) {
    problems.push(
      `CHANGELOG.md Next: "${inNext}" is in the first 4,000 characters, which become the App Store's "What's New" when this section is cut. App Review rejects that under guideline 2.3.10.`,
    );
  }
  if (problems.length) {
    throw new Error(
      problems.join('\n') +
        '\nThe App Store is sent the first 4,000 characters of the section as written, on the iOS app\'s page. ' +
        'Say it without naming the other platform, or move the line further down the section: the GitHub release still carries all of it.',
    );
  }
  return { release, next };
}

/**
 * The body of `## Next`, or null when there is none. Its own reader because
 * the shared parser in src/core/changelog.js reads version headings only, and
 * a host must never take "Next" for a release.
 *
 * @param {string} md
 */
function nextSection(md) {
  const lines = String(md || '').split('\n');
  const at = lines.findIndex((l) => /^##\s+Next\s*$/i.test(l.trim()));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && l.startsWith('## '));
  return lines.slice(at + 1, end < 0 ? lines.length : end).join('\n').trim();
}
