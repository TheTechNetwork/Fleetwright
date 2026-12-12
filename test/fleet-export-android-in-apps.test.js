// Export a copy of this fleet, on the Android phone: an admin takes the copy
// the coordinator answers at GET /api/tenant/export and keeps it off
// Cloudflare.
//
//   node --test test/fleet-export-android-in-apps.test.js
//
// The admin token is gone, so a signed-in admin's phone is the only way to
// that copy, and it has to be taken before the fleet is moved to being one
// tenant of several. A read of the Kotlin and the manifest, like every
// *-in-apps test: they compile only in CI. WHAT A REPLY COMES TO (a copy
// counted, a 403, a reply that is not a copy), the file's name and that it is
// written unchanged are run on real JSON by FleetExportTest.kt. What is pinned
// here is what no Kotlin unit test sees and a person or the wire does:
//
//   1. THE ROUTE, asked with the app's own credentialed request.
//   2. WHO IS OFFERED IT: an admin, not viewing as a member, not in the demo
//      (C-2); the coordinator refuses everybody else.
//   3. THE SHARED SENTENCES (test/helpers/fleet-export-words.js), so the two
//      phones say the same thing.
//   4. THE COPY IS WRITTEN ONLY WHEN THE REPLY IS ONE, and goes to the
//      system's share sheet through a FileProvider URI, which is how it
//      reaches Files or Drive.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { androidSources } from './helpers/android-sources.js';
import { FLEET_EXPORT_ROUTE, FLEET_EXPORT_TAKEN, FLEET_EXPORT_WORDS } from './helpers/fleet-export-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/android/app/src/main/${p}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const KT = 'java/network/thetech/fleetwright';
const EXPORT = bare(read(`${KT}/FleetExport.kt`));
const FLEET = bare(read(`${KT}/Fleet.kt`));
const YOU = bare(read(`${KT}/YouScreen.kt`));
const MANIFEST = read('AndroidManifest.xml');
const PATHS = read('res/xml/fleet_exports.xml');
const APP = bare(androidSources());

/**
 * Every `<tag …>` in `xml`, as a map of its attributes.
 *
 * THE ELEMENTS, NOT THE FILE WITH ITS COMMENTS STRIPPED. Stripping with
 * `.replace(/<!--[\s\S]*?-->/g, '')` is what CodeQL failed here as an
 * incomplete multi-character sanitization (one pass over `<!--<!---->` leaves a
 * `<!--`), and nothing here needs it: what is under test is a few attributes,
 * and reading them is exact. The shape test/firebase-optional.test.js
 * (keptResources) and test/sentry-scrub.test.js (androidMeta) already use.
 *
 * @param {string} xml @param {string} tag
 */
const elements = (xml, tag) =>
  [...xml.matchAll(new RegExp(`<${tag}\\s([^>]*?)/?>`, 'g'))].map(
    (m) => new Map([...m[1].matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]])),
  );

/** The block `if (<condition>) {` opens in `src`, to its closing brace at the same indentation. @param {string} src @param {string} opener */
function block(src, opener) {
  const at = src.indexOf(opener);
  assert.ok(at >= 0, `${opener} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('Android asks /api/tenant/export with its own credentialed request, and keeps the status beside the body', () => {
  // exchange is the path every signed-in request takes (the Bearer
  // credential, View as a member, a revoked credential signing out). A 403
  // must reach FleetExport as a status, not be lost in a thrown error.
  assert.match(FLEET, new RegExp(`suspend fun tenantExport\\(\\): Result<Pair<Int, String>> = withContext\\(Dispatchers\\.IO\\) \\{\\s*runCatching \\{ exchange\\("GET", "${esc(FLEET_EXPORT_ROUTE)}", null\\) \\}`));
  assert.equal(APP.split('.tenantExport()').length - 1, 1, 'one place asks for the copy');
});

test('Android offers the export to an admin alone, beside People, and not in the demo', () => {
  assert.match(YOU, /if \(admin == true && !viewAsMember && !inDemo\) OpenRow\("People"\) \{ open = "people" \}\s*if \(admin == true && !viewAsMember && !inDemo\) \{\s*QuietButton\(\s*FleetExport\.BUTTON,/);
  const admin = block(YOU, 'if (admin == true && !viewAsMember && !inDemo) {\n                QuietButton(');
  assert.match(admin, /enabled = exportSaid != FleetExport\.Said\.Working/, 'pressed once at a time');
  assert.match(admin, /scope\.launch \{ exportSaid = FleetExport\.take\(context, settings\) \}/);
  // Nowhere else: a member is never shown a control the coordinator refuses.
  assert.equal(APP.split('FleetExport.BUTTON,').length - 1, 1, 'the button is drawn in one place');
});

test('Android says the same sentences as iOS', () => {
  const NAMES = { button: 'BUTTON', about: 'ABOUT', working: 'WORKING', notAdmin: 'NOT_ADMIN', notTaken: 'NOT_TAKEN', notACopy: 'NOT_A_COPY' };
  for (const [name, words] of Object.entries(FLEET_EXPORT_WORDS)) {
    const constant = NAMES[/** @type {keyof typeof NAMES} */ (name)];
    assert.ok(constant, `${name} has a constant on Android`);
    assert.ok(EXPORT.includes(`const val ${constant} = "${words}"`), `${constant} is "${words}"`);
  }
  const [copied0, copied1] = FLEET_EXPORT_TAKEN.copied;
  const [skipped0, skipped1] = FLEET_EXPORT_TAKEN.skipped;
  assert.match(EXPORT, new RegExp(`"${esc(copied0)}\\$\\{count\\(rows\\)\\}${esc(copied1)}"`));
  assert.match(EXPORT, new RegExp(`"\\$copied${esc(skipped0)}\\$\\{count\\(withheld\\)\\}${esc(skipped1)}"`));
  assert.match(EXPORT, new RegExp(`if \\(n == 1\\) "${esc(FLEET_EXPORT_TAKEN.one)}" else "\\$n${esc(FLEET_EXPORT_TAKEN.many)}"`));
  // Each state of the row is one of those, and the refusal and the failure
  // are said in words as well as in red (C-5, never colour alone).
  for (const said of ['FleetExport.ABOUT', 'FleetExport.WORKING', 'FleetExport.NOT_ADMIN', 'FleetExport.NOT_TAKEN']) {
    assert.ok(YOU.includes(`Hint(${said}`), `the row says ${said}`);
  }
});

test('Android writes the copy only when the reply is one, unchanged, and hands it to the share sheet', () => {
  // The body as it came, and only in the branch where it read as a copy: a
  // refusal or a proxy's page is never written (FleetExportTest.kt runs which
  // replies are copies).
  assert.match(EXPORT, /is Outcome\.Taken -> \{\s*val file = withContext\(Dispatchers\.IO\) \{\s*runCatching \{ write\(context\.cacheDir, body, fileName\(/);
  assert.equal(EXPORT.split(' write(context.cacheDir').length - 1, 1, 'one place writes a copy');
  // Beside its name, renamed into place, and nothing left when that fails.
  assert.match(EXPORT, /partial\.writeText\(body, Charsets\.UTF_8\)/);
  assert.match(EXPORT, /\} catch \(e: Exception\) \{\s*folder\.deleteRecursively\(\)\s*throw e\s*\}/);
  // ACTION_SEND with a FileProvider URI the chosen app may read, in a chooser.
  assert.match(EXPORT, /FileProvider\.getUriForFile\(context, "\$\{context\.packageName\}\.exports", file\)/);
  assert.match(EXPORT, /Intent\(Intent\.ACTION_SEND\)\.apply \{[\s\S]*?putExtra\(Intent\.EXTRA_STREAM, uri\)[\s\S]*?addFlags\(Intent\.FLAG_GRANT_READ_URI_PERMISSION\)/);
  assert.match(EXPORT, /context\.startActivity\(Intent\.createChooser\(send, BUTTON\)\)/);
  // The provider that URI names, closed to everybody but a granted reader,
  // and reaching only the folder a copy is written in.
  const providers = elements(MANIFEST, 'provider').filter((p) => p.get('android:authorities') === '${applicationId}.exports');
  assert.equal(providers.length, 1, 'one provider serves the copy');
  assert.equal(providers[0].get('android:name'), 'androidx.core.content.FileProvider');
  assert.equal(providers[0].get('android:exported'), 'false');
  assert.equal(providers[0].get('android:grantUriPermissions'), 'true');
  const paths = elements(MANIFEST, 'meta-data').filter((m) => m.get('android:name') === 'android.support.FILE_PROVIDER_PATHS');
  assert.deepEqual(paths.map((m) => m.get('android:resource')), ['@xml/fleet_exports']);
  // One folder and no other kind of path: not files, not external storage,
  // not the root.
  const reachable = elements(PATHS, '(?:root|files|cache|external|external-files|external-cache|external-media)-path');
  assert.deepEqual(reachable.map((p) => Object.fromEntries(p)), [{ name: 'fleet-export', path: 'fleet-export/' }]);
  assert.ok(PATHS.includes('<cache-path name="fleet-export" path="fleet-export/" />'), 'the folder is in the cache');
  assert.match(EXPORT, /private const val FOLDER = "fleet-export"/);
});
