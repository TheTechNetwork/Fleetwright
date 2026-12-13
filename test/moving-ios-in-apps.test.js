// Moving, on the iPhone: the phone follows its fleet to an address of its
// own, and an admin sees what still uses the old one and moves its machines.
//
//   node --test test/moving-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// Whether a move verifies, and which changes to it do not, is run on real
// bytes by MoveVerifyTests.swift against test/fixtures/parity/relocate-move.json.
// What is pinned here is what no Swift test sees and a person or the wire does:
//
//   1. THE CHECKS GATE THE ADDRESS: the stored address is rewritten in one
//      place, after Moving.verified said yes, and a failed check is said
//      (C-5) rather than followed or kept quiet.
//   2. THE ROUTES: /api/me's `moved`, /api/moving and the `relocate` intent,
//      asked with the app's own credentialed requests.
//   3. WHO SEES WHAT: the section for an admin, not in the demo, and only once
//      the fleet says it moved; a Move button only where the coordinator says
//      the machine can take one (C-2).
//   4. THE SHARED SENTENCES (test/helpers/moving-words.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';
import { ADDRESS_PLACEHOLDER, MOVING_TEMPLATES, MOVING_WIRE, MOVING_WORDS, SPEAKS_UNKNOWN } from './helpers/moving-words.js';
import { MOVE_TO_RE } from '../src/fleet/protocol/relocate.js';

const read = (/** @type {string} */ f) => {
  const at = new URL(`../apps/ios/${f}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/^\s*\/\/\/[^\n]*$/gm, '');
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MOVING = bare(read('Fleetwright/Moving.swift'));
const FLEET = bare(read('Fleetwright/Fleet.swift'));
const YOU = bare(read('Fleetwright/YouView.swift'));
const ROOT = bare(read('Fleetwright/FleetView.swift'));
const SCENE = bare(read('Fleetwright/FleetwrightApp.swift'));
const TESTS = read('FleetwrightTests/MoveVerifyTests.swift');
const APP = bare(iosSources());

/** The body of `func <name>` in `src`, to the next declaration at its indentation. @param {string} src @param {string} name */
function fn(src, name) {
  const at = src.indexOf(`func ${name}(`);
  assert.ok(at >= 0, `func ${name} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('iOS rewrites the fleet address in one place, after every check held, and says when one did not', () => {
  const follow = fn(MOVING, 'follow');
  // The one write, and it comes after verified said where.
  assert.equal(APP.split('settings.coordinatorURL = moved').length - 1, 1, 'one place follows a move');
  const checked = follow.indexOf('let moved = verified(');
  assert.ok(checked >= 0 && checked < follow.indexOf('settings.coordinatorURL = moved'), 'the address changes only after the checks');
  // A failed check keeps the address and is said, never silent.
  assert.match(follow, /else \{\s*settings\.moveDoubt = true\s*return\s*\}/);
  assert.match(YOU, /if settings\.moveDoubt \{\s*Text\(Moving\.cannotTell\)/);
  // ONE AT A TIME, and a run that finds the address changed under it (the
  // other run already moved it, or a sign-out) says nothing about it: a
  // doubt right after a move that worked would be a claim it cannot back.
  assert.match(MOVING, /@MainActor private static var following = false/);
  assert.match(follow, /guard !following, settings\.configured/);
  assert.match(follow, /following = true\s*defer \{ following = false \}/);
  const changed = follow.indexOf('guard settings.coordinatorURL == here else { return }');
  assert.ok(changed >= 0 && changed < checked, 'a run that finds the address changed sets no doubt');
  // And the fleet the phone signs for goes with it, with one notice.
  assert.match(follow, /SigningFleet\.carry\(from: here, to: moved\)/);
  assert.match(follow, /LocalNotice\.post\(title: noticeTitle, body: noticeBody\(host\), id: "fleet-moved-\\\(host\)"\)/);
  // Asked once a credential is there, from the app's root, never in the demo.
  assert.match(ROOT, /\.task\(id: settings\.credential\) \{ await Moving\.follow\(settings: settings\) \}/);
  // And each time the app comes back to the front, as Android does on resume.
  assert.match(SCENE, /\.onChange\(of: scenePhase\) \{ _, phase in\s*guard phase == \.active, settings\.configured else \{ return \}[\s\S]*?await Moving\.follow\(settings: settings\)/);
  assert.match(follow, /guard !following, settings\.configured, !Demo\.isActive\(settings\.coordinatorURL\) else \{ return \}/);
});

test('iOS checks the move the way a box does: one label under fltwrt.com, its own fleet and address, the window, one minter key, and the signature', () => {
  const verified = fn(MOVING, 'verified');
  // The same pattern relocate.js holds a move's `to` to.
  const swift = /static let toPattern = "([^"]+)"/.exec(MOVING)?.[1];
  assert.equal(swift?.replace(/\\\\/g, '\\'), MOVE_TO_RE.source.replace(/\\\//g, '/'));
  assert.match(verified, /to\.range\(of: toPattern, options: \.regularExpression\) != nil/);
  assert.match(verified, /fleet == fleetId/);
  assert.match(verified, /tidy\(from\) == tidy\(storedURL\)/);
  assert.match(verified, /nowMs >= notBefore, nowMs <= notAfter/);
  // No key of its own pinned, so the key the old address serves must be the
  // one the new address serves, and the signature holds under that.
  assert.match(verified, /keyHere\.x == keyThere\.x, keyHere\.y == keyThere\.y/);
  assert.match(verified, new RegExp(`XOSetupKey\\.holds\\(IntentSigning\\.signingInput\\("${esc(MOVING_WIRE.context)}", payload\\), sig: signature, hostKey: keyThere\\)`));
  assert.match(MOVING, new RegExp(`origin \\+ "${esc(MOVING_WIRE.minterKeyPath)}"`));
  // Run against the shared vectors.
  assert.ok(TESTS.includes(`forResource: "${MOVING_WIRE.fixture}"`), 'MoveVerifyTests reads the fixture');
});

test('iOS asks /api/me, /api/moving and relocate with its own credentialed requests', () => {
  const offer = fn(FLEET, 'movedOffer');
  assert.match(offer, new RegExp(`try await get\\("${esc(MOVING_WIRE.me)}"\\)`));
  assert.match(offer, new RegExp(`object\\["${esc(MOVING_WIRE.movedField)}"\\]`));
  assert.match(FLEET, new RegExp(`func moving\\(\\) async throws -> \\(data: Data, status: Int\\) \\{\\s*try await exchange\\("GET", "${esc(MOVING_WIRE.route)}", body: nil\\)`));
  assert.match(FLEET, new RegExp(`func relocate\\(host: String\\) async throws -> Reply \\{\\s*try await intent\\("${esc(MOVING_WIRE.verb)}", host: host\\)`));
  // The wire's name for a machine's protocol.
  assert.match(FLEET, /case protocolVersion = "protocol"/);
});

test('iOS shows the fleet address to an admin alone, once the fleet moved, and Move only where a machine can take it', () => {
  assert.match(YOU, /if signedIn && settings\.showsAdmin && !inDemo \{\s*if let movingReply \{\s*FleetAddressSection\(/);
  assert.equal(APP.split('FleetAddressSection(settings:').length - 1, 1, 'drawn in one place');
  const load = fn(YOU, 'loadMoving');
  assert.match(load, /guard settings\.configured, settings\.showsAdmin, !inDemo else/);
  // A coordinator from before the route and a member draw nothing; a fleet
  // that has not moved draws nothing; anything else is a failure said as one.
  assert.match(load, /got\.status == 404 \|\| got\.status == 403/);
  assert.match(load, /movingReply = reply\.moved == true \? reply : nil/);
  assert.match(load, /movingFailed = Moving\.answered\(got\.status\)/);
  // The button exists where the coordinator said the move does (C-2), and
  // the phone holds no protocol number of its own to second-guess it.
  assert.match(MOVING, /if h\.canMove == true \{\s*Button\(Moving\.moveButton\)/);
  assert.equal(APP.split('Moving.moveButton').length - 1, 1, 'one Move button');
  assert.doesNotMatch(MOVING, />= ?2[0-9]\b/);
  // An older machine gets its line, copyable.
  assert.match(MOVING, /if let edit = h\.handEdit \{\s*Text\(Moving\.speaks\(h\.protocolVersion\)\)/);
  assert.match(MOVING, /UIPasteboard\.general\.string = edit/);
  // A target a thumb can hit.
  assert.equal(MOVING.split('.frame(minHeight: 44)').length - 1, 2, 'Move and Copy are 44pt tall');
});

test('iOS says the same sentences as Android', () => {
  for (const [name, words] of Object.entries(MOVING_WORDS)) {
    assert.ok(MOVING.includes(`static let ${name} = "${words}"`), `${name} is "${words}"`);
  }
  /** @param {string[]} pieces @param {string[]} values */
  const template = (pieces, values) => pieces.map((p, i) => esc(p) + (i < values.length ? values[i] : '')).join('');
  const v = (/** @type {string} */ name) => `\\\\\\(${name}\\)`;
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.noticeBody, [v('host')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.here, [v('to'), v('from'), v('until')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.lastUsed, [v('relative')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.speaks, [v('version')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.answered, [v('status')])}"`));
  assert.match(MOVING, new RegExp(`"${template(MOVING_TEMPLATES.copyFor, [v('host')])}"`));
  assert.ok(MOVING.includes(`return "${SPEAKS_UNKNOWN}"`));
  // The date in the sentence is written the way Android writes it.
  assert.match(MOVING, /f\.dateFormat = "d MMMM yyyy"/);
  assert.match(MOVING, /f\.timeZone = TimeZone\(identifier: "UTC"\)/);
});

test('iOS suggests a fleet address of its own when a person first types one', () => {
  assert.ok(YOU.includes(`TextField("${ADDRESS_PLACEHOLDER}"`));
});
