// Export a copy of this fleet, on the iPhone: an admin takes the copy the
// coordinator answers at GET /api/tenant/export and keeps it off Cloudflare.
//
//   node --test test/fleet-export-ios-in-apps.test.js
//
// The admin token is gone, so a signed-in admin's phone is the only way to
// that copy, and it has to be taken before the fleet is moved to being one
// tenant of several. A read of the Swift, like every *-in-apps test: it
// compiles only in CI. WHAT A REPLY COMES TO (a copy counted, a 403, a reply
// that is not a copy), the file's name and that it is written unchanged are
// run on real bytes by FleetExportTests.swift. What is pinned here is what
// no Swift test sees and a person or the wire does:
//
//   1. THE ROUTE, asked with the app's own credentialed request.
//   2. WHO IS OFFERED IT: an admin, not viewing as a member, not in the demo
//      (C-2); the coordinator refuses everybody else.
//   3. THE SHARED SENTENCES (test/helpers/fleet-export-words.js), so the two
//      phones say the same thing.
//   4. THE COPY IS WRITTEN ONLY WHEN THE REPLY IS ONE, and goes to the
//      system's share sheet, which is how it reaches Files or Drive.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';
import { FLEET_EXPORT_ROUTE, FLEET_EXPORT_TAKEN, FLEET_EXPORT_WORDS } from './helpers/fleet-export-words.js';

const read = (/** @type {string} */ f) => {
  const at = new URL(`../apps/ios/Fleetwright/${f}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/^\s*\/\/\/[^\n]*$/gm, '');
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const EXPORT = bare(read('FleetExport.swift'));
const FLEET = bare(read('Fleet.swift'));
const YOU = bare(read('YouView.swift'));
const APP = bare(iosSources());

/** The block `if <condition> {` opens in `src`, to its closing brace at the same indentation. @param {string} src @param {string} opener */
function block(src, opener) {
  const at = src.indexOf(opener);
  assert.ok(at >= 0, `${opener} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('iOS asks /api/tenant/export with its own credentialed request, and keeps the status beside the body', () => {
  // exchange is the path every signed-in request takes (the Bearer
  // credential, View as a member, a revoked credential signing out). A 403
  // must reach FleetExport as a status, not be lost in a thrown error.
  assert.match(FLEET, new RegExp(`func tenantExport\\(\\) async throws -> \\(data: Data, status: Int\\) \\{\\s*try await exchange\\("GET", "${esc(FLEET_EXPORT_ROUTE)}", body: nil\\)`));
  assert.equal(APP.split('.tenantExport()').length - 1, 1, 'one place asks for the copy');
});

test('iOS offers the export to an admin alone, beside People, and not in the demo', () => {
  const admin = block(YOU, 'if settings.showsAdmin && !inDemo {');
  assert.ok(admin.includes('NavigationLink("People")'), 'beside People, the other thing only an admin does here');
  assert.match(admin, /Button\(FleetExport\.button\) \{ Task \{ await takeCopy\(\) \} \}/);
  // Nowhere else: a member is never shown a control the coordinator refuses.
  assert.equal(APP.split('FleetExport.button').length - 1, 1, 'the button is drawn in one place');
  // showsAdmin is the real admin flag and not viewing as a member.
  assert.match(FLEET, /var showsAdmin: Bool \{ admin == true && !viewAsMember \}/);
  // Pressed once at a time.
  assert.match(admin, /\.disabled\(exportSaid == \.working\)/);
});

test('iOS says the same sentences as Android', () => {
  for (const [name, words] of Object.entries(FLEET_EXPORT_WORDS)) {
    assert.ok(EXPORT.includes(`static let ${name} = "${words}"`), `${name} is "${words}"`);
  }
  const [copied0, copied1] = FLEET_EXPORT_TAKEN.copied;
  const [skipped0, skipped1] = FLEET_EXPORT_TAKEN.skipped;
  assert.match(EXPORT, new RegExp(`"${esc(copied0)}\\\\\\(count\\(rows\\)\\)${esc(copied1)}"`));
  assert.match(EXPORT, new RegExp(`"\\\\\\(copied\\)${esc(skipped0)}\\\\\\(count\\(withheld\\)\\)${esc(skipped1)}"`));
  assert.match(EXPORT, new RegExp(`n == 1 \\? "${esc(FLEET_EXPORT_TAKEN.one)}" : "\\\\\\(n\\)${esc(FLEET_EXPORT_TAKEN.many)}"`));
  // Each state of the row is one of those, and the refusal and the failure
  // are said in words as well as in red (C-5, never colour alone).
  for (const said of ['FleetExport.about', 'FleetExport.working', 'FleetExport.notAdmin', 'FleetExport.notTaken']) {
    assert.ok(YOU.includes(`Text(${said})`), `the row says ${said}`);
  }
});

test('iOS writes the copy only when the reply is one, unchanged, and hands it to the share sheet', () => {
  // The body as it came, and only in the branch where it read as a copy: a
  // refusal or a proxy's page is never written (FleetExportTests.swift runs
  // which replies are copies).
  assert.match(YOU, /case let \.taken\([^)]*\):\s*let \w+ = try FleetExport\.write\(got\.data, named: FleetExport\.fileName\(/);
  assert.equal(APP.split('FleetExport.write(').length - 1, 1, 'one place writes a copy');
  // In one step, and nothing left behind when it fails.
  assert.match(EXPORT, /try body\.write\(to: url, options: \[\.atomic, \.completeFileProtection\]\)/);
  assert.match(EXPORT, /\} catch \{\s*discard\(\)\s*throw error\s*\}/);
  // The system's own sheet, and the file gone once it closes.
  assert.match(EXPORT, /UIActivityViewController\(activityItems: \[url\], applicationActivities: nil\)/);
  assert.match(YOU, /\.sheet\(item: \$exportFile, onDismiss: \{ FleetExport\.discard\(\) \}\) \{ file in\s*ShareFile\(url: file\.url\)/);
});
