// The Gradle wrapper's checksum, kept current in two halves: Renovate's
// gradle-wrapper manager moves distributionUrl, and
// scripts/pin-gradle-wrapper.mjs writes distributionSha256Sum from Gradle's
// own .sha256, because the hosted Renovate does not (the script's header says
// why). #2087 is the case: 9.9.4's address, 9.9.3's checksum, and an Android
// build the wrapper stopped at "Verification of Gradle distribution failed!".
//
//   node --test test/pin-gradle-wrapper.test.js
//
// Gradle's server is not asked here. `fetch` is replaced for the length of
// each test by one that answers as services.gradle.org does, or fails as it
// can; what is under test is what the script does with the answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { readWrapper, pinGradleWrapper } from '../scripts/pin-gradle-wrapper.mjs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const PROPERTIES = 'apps/android/gradle/wrapper/gradle-wrapper.properties';

// #2087's pair, as Gradle publishes them (gradle-9.9.x-bin.zip.sha256).
const SUM_993 = '4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b';
const SUM_994 = 'b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b';
const URL_994 = 'https://services.gradle.org/distributions/gradle-9.9.4-bin.zip';

/** The properties as the wrapper task writes them, with this checksum and address. */
const properties = (/** @type {string} */ sum, /** @type {string} */ url = URL_994) => [
  'distributionBase=GRADLE_USER_HOME',
  'distributionPath=wrapper/dists',
  `distributionSha256Sum=${sum}`,
  `distributionUrl=${url.replace(':', '\\:')}`,
  'networkTimeout=10000',
  'validateDistributionUrl=true',
  'zipStoreBase=GRADLE_USER_HOME',
  'zipStorePath=wrapper/dists',
  '',
].join('\n');

/**
 * Runs `fn` with `fetch` answering by `answer`, and gives back what was asked.
 *
 * @param {(url: string) => Promise<Response>} answer @param {() => Promise<void>} fn
 */
async function withFetch(answer, fn) {
  /** @type {string[]} */
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {typeof fetch} */ (async (/** @type {any} */ url) => { asked.push(String(url)); return answer(String(url)); });
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

const gradleSays = (/** @type {string} */ body) => async () => new Response(body, { status: 200 });

test('the pin workflow runs the script on Renovate’s branch and commits the file it writes', () => {
  const workflow = read('.github/workflows/renovate-pin.yml');
  assert.match(workflow, /for script in [^\n]*\bpin-gradle-wrapper\b/, 'the pin workflow does not run the script');
  assert.match(workflow, /git add -A [^\n]*\bapps\/android\/gradle\/wrapper\/gradle-wrapper\.properties\b/, 'the pin workflow does not commit what the script wrote');
  // And the file it reads is one the script takes: the wrapper task writing
  // the address another way would leave every Gradle update unpinned.
  assert.match(readWrapper(read(PROPERTIES)).url, /^https:\/\/services\.gradle\.org\/distributions\/gradle-[\d.]+-bin\.zip$/);
  const config = JSON.parse(read('renovate.json'));
  const rule = config.packageRules.find((/** @type {any} */ r) => r.matchManagers?.includes('gradle-wrapper') && r.prBodyNotes);
  assert.match(rule?.prBodyNotes.join('\n') ?? '', /node scripts\/pin-gradle-wrapper\.mjs/, 'a Gradle pull request does not say what pins its checksum');
});

test('a stale checksum is replaced with Gradle’s, and nothing else in the file moves', async () => {
  const stale = properties(SUM_993);
  /** @type {any} */
  let pinned;
  const asked = await withFetch(gradleSays(`${SUM_994}\n`), async () => { pinned = await pinGradleWrapper(stale); });
  assert.deepEqual(asked, [`${URL_994}.sha256`], 'the checksum was asked of another address than the distribution’s');
  assert.equal(pinned.changed, true);
  assert.equal(pinned.source, properties(SUM_994), 'more or less than the checksum line was written');
});

test('a checksum that already agrees is left alone, byte for byte', async () => {
  const current = properties(SUM_994);
  /** @type {any} */
  let pinned;
  await withFetch(gradleSays(SUM_994), async () => { pinned = await pinGradleWrapper(current); });
  assert.equal(pinned.changed, false);
  assert.equal(pinned.source, current);
});

test('a distribution that is not Gradle’s is refused before anything is fetched', async () => {
  for (const url of [
    'http://services.gradle.org/distributions/gradle-9.9.4-bin.zip',
    'https://example.com/distributions/gradle-9.9.4-bin.zip',
    'https://services.gradle.org.example.com/distributions/gradle-9.9.4-bin.zip',
    'https://services.gradle.org@example.com/distributions/gradle-9.9.4-bin.zip',
    'https://services.gradle.org/somewhere/gradle-9.9.4-bin.zip',
    'https://services.gradle.org/distributions/../gradle-9.9.4-bin.zip',
    'https://services.gradle.org/distributions/gradle-9.9.4-bin.zip?x=1',
    'https://services.gradle.org/distributions/gradle-9.9.4-bin.tar.gz',
  ]) {
    const asked = await withFetch(gradleSays(SUM_994), async () => {
      await assert.rejects(pinGradleWrapper(properties(SUM_993, url)), /is not a Gradle distribution/, url);
    });
    assert.deepEqual(asked, [], `${url} was fetched before it was refused`);
  }
});

test('a .sha256 that cannot be had fails with its address, and gives nothing to write', async () => {
  for (const [what, answer] of /** @type {[string, (url: string) => Promise<Response>][]} */ ([
    ['the network', async () => { throw new TypeError('fetch failed'); }],
    ['a 404', async () => new Response('Not Found', { status: 404 })],
    ['a page that is not a checksum', gradleSays('<html>maintenance</html>')],
    ['an empty answer', gradleSays('')],
  ])) {
    await withFetch(answer, async () => {
      await assert.rejects(pinGradleWrapper(properties(SUM_993)), (/** @type {Error} */ e) => e.message.startsWith(`${URL_994}.sha256 `), what);
    });
  }
});
