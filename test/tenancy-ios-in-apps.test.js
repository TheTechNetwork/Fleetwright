// The iPhone in a coordinator that holds several fleets (CONTRACT-T §15.13,
// B10): it signs for the fleet it is in where the box can check that, and an
// admin sees and changes who may sign in and what the fleet is called.
//
//   node --test test/tenancy-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// What the signing bytes are, and the rule run on real values, are
// IntentSigningTests.swift's, against test/fixtures/parity/intent-signing-fleet.json.
// What is held here is what no Swift test can see:
//
//   1. THE NUMBERS ARE THE PROTOCOL'S. The first protocol that checks a
//      signature with the fleet, and what a fleet id is, are read from
//      src/fleet/protocol/intents.js, so the day 27 moves the phone is red
//      rather than signing bytes no box checks.
//   2. NOTHING THIS PHONE SIGNS GOES AROUND THE RULE. Every delegation it
//      makes, and the signature on an intent to a named box, is made with a
//      fleet chosen for the boxes it can reach; a call that made its own
//      would sign v1 forever, or v2 for a box that calls it forged.
//   3. WHAT IS SENT IS WHAT THE COORDINATOR READS: `fleet` beside `sig`,
//      only when the signature was made for one, and `fleet` in a grant.
//   4. THE SCREEN SAYS THE SHARED SENTENCES (test/helpers/fleet-settings-words.js)
//      and draws a change only where the fleet takes one (C-2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { FLEET_PROTOCOL, FLEET_ID_RE } from '../src/fleet/protocol/intents.js';
import { MAX_FLEET_NAME } from '../src/fleet/coordinator/fleet-settings.js';
import { FLEET_SETTINGS_ROUTES, FLEET_SETTINGS_WORDS } from './helpers/fleet-settings-words.js';
import { iosSources } from './helpers/ios-sources.js';

const read = (/** @type {string} */ f) => {
  const at = new URL(`../apps/ios/Fleetwright/${f}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '');

const SIGNING = bare(read('DeviceSigning.swift'));
const FLEET = bare(read('Fleet.swift'));
const SCREEN = bare(read('FleetSettings.swift'));
const PEOPLE = bare(read('People.swift'));

/** The body of `name` in `src`: from its declaration to the next one at its indentation. @param {string} src @param {string} decl */
function body(src, decl) {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `${decl} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

test('iOS takes 27 and the shape of a fleet id from the protocol, not from memory', () => {
  assert.match(SIGNING, new RegExp(`static let firstProtocol = ${FLEET_PROTOCOL}\\b`), `FLEET_PROTOCOL is ${FLEET_PROTOCOL}`);
  // FLEET_ID_RE is twenty of [a-z0-9]; the Swift says the same in code points.
  assert.equal(FLEET_ID_RE.source, '^[a-z0-9]{20}$', 'the protocol changed what a fleet id is; change isFleetId with it');
  const isId = body(SIGNING, 'static func isFleetId(');
  assert.match(isId, /unicodeScalars\.count == 20/);
  assert.match(isId, /\$0\.value >= 97 && \$0\.value <= 122\) \|\| \(\$0\.value >= 48 && \$0\.value <= 57\)/);
});

test('iOS reads the fleet from /api/me on its own, and keeps none from a reply without one', () => {
  const me = body(FLEET, 'func me() async throws');
  assert.match(me, /get\("\/api\/me"\)/);
  // Decoded beside the admin answer and never in its way: a malformed
  // `fleet` is no fleet, not a failed read of who is an admin.
  assert.match(me, /SigningFleet\.heard\(fleet: \(try\? JSONDecoder\(\)\.decode\(FleetReply\.self, from: data\)\)\?\.fleet\?\.id, at: settings\.coordinatorURL\)/);
  assert.ok(me.indexOf('SigningFleet.heard(') < me.indexOf('guard let admin'), 'the fleet is only kept when the reply also says who is an admin');
  // What each box speaks, from the list every screen already reads.
  assert.match(body(FLEET, 'func fleetHosts() async throws'), /SigningFleet\.heard\(boxes: Dictionary\(hosts\.map \{ \(\$0\.hostId, \$0\.health\?\.`protocol`\) \}/);
  // A read that failed is kept as no fleet, so a tap is not a request each time.
  assert.match(body(FLEET, 'func signingFleet(for boxes: [String]) async -> String?'),
    /do \{ _ = try await me\(\) \} catch \{\s*if !SigningFleet\.knowsFleet\(at: here\) \{ SigningFleet\.heard\(fleet: nil, at: here\) \}/);
});

test('iOS signs v2 only with an id and only where every box it can reach is at 27 or above', () => {
  const choose = body(SIGNING, 'static func choose(fleet: String?, boxes: [Int?]) -> String?');
  assert.match(choose, /guard isFleetId\(fleet\), !boxes\.isEmpty,\s*boxes\.allSatisfy\(\{ \(\$0 \?\? 0\) >= firstProtocol \}\) else \{ return nil \}/);
  // `*` reaches every box the fleet listed; a name, that box.
  const speaks = body(SIGNING, 'static func speaks(_ hosts: [String], at coordinator: String) -> [Int?]');
  assert.match(speaks, /if hosts\.contains\("\*"\) \{ return Array\(boxes\.values\) \}/);
  assert.match(speaks, /return hosts\.map \{ boxes\[\$0\] \?\? nil \}/);
  assert.match(body(FLEET, 'func signingFleet(for boxes: [String]) async -> String?'),
    /return SigningFleet\.choose\(fleet: fleet, boxes: SigningFleet\.speaks\(boxes, at: here\)\)/);
});

test('every grant and every signature iOS makes goes through that choice', () => {
  const app = bare(iosSources());
  // A DeviceSigning made with no fleet signs v1 forever. One that only says
  // whether this phone signs (`signs`) signs nothing.
  for (const m of app.matchAll(/DeviceSigning\(settings: settings\)(\.\w+)?/g)) {
    assert.equal(m[1], '.signs', `a DeviceSigning made without a chosen fleet: ${m[0]}`);
  }
  const made = [...app.matchAll(/DeviceSigning\(settings: settings, fleet: (.+?)\)(?:\.|\s*$)/gm)].map((m) => m[1]);
  assert.ok(made.length >= 6, `only ${made.length} places sign with a chosen fleet`);
  for (const f of made) assert.match(f, /^(?:await signingFleet\(for: \["\*"\]\)|signedFor|fleet)$/, `signed with a fleet nobody chose: ${f}`);
  // An intent to a named box is signed for that box alone, and a sign-in
  // finished for one box for that box.
  const intent = body(FLEET, 'private func intent(');
  assert.match(intent, /var signedFor: String\?\s*if !IntentSigning\.unsignedVerbs\.contains\(verb\) \{ signedFor = await signingFleet\(for: \[host\]\) \}\s*let signing = DeviceSigning\(settings: settings, fleet: signedFor\)/);
  assert.match(body(FLEET, 'func finishSignIn('), /let signedFor = await signingFleet\(for: hosts\)/);
  // And a signature is made with the fleet the DeviceSigning carries, never a second one.
  assert.match(body(SIGNING, 'func signature(verb: String'), /fleet: SigningFleet\.isFleetId\(fleet\) \? fleet : nil\)/);
});

test('iOS sends `fleet` beside `sig` only for a signature made for one, and in the grant it signs', () => {
  const intent = body(FLEET, 'private func intent(');
  assert.match(intent, /if let signed \{\s*body\["sig"\] = signed\.sig\s*body\["kid"\] = signed\.kid\s*body\["issuedAt"\] = signed\.issuedAt\s*if let signedFor \{ body\["fleet"\] = signedFor \}\s*\}/);
  // The bytes: v2 is the v1 object plus `fleet`, left out when there is none.
  assert.match(SIGNING, /if let fleet, !fleet\.isEmpty \{ payload\["fleet"\] = fleet \}\s*return signingInput\("intent", payload\)/);
  const delegation = body(SIGNING, 'func delegation(verbs: [String], hosts: [String]');
  // Into the grant before its members, and so before it is signed and sent:
  // the bytes signed are the grant sent (test/delegations-apps.test.js holds
  // the members' half of that).
  assert.match(delegation, /if let fleet, SigningFleet\.isFleetId\(fleet\) \{ grant\["fleet"\] = fleet \}\s*let named = Array\(Set\(members\)\)\.sorted\(\)\s*if !named\.isEmpty \{ grant\["members"\] = named \}\s*guard let sig = try\? key\.sign\(IntentSigning\.delegationInput\(grant\)\)/,
    'the fleet is in the grant before it is signed, so the bytes signed are the grant sent');
});

test('People says the shared sentences about who may sign in and the fleet’s name', () => {
  for (const [key, words] of Object.entries(FLEET_SETTINGS_WORDS)) {
    // A long sentence is written in two literals joined with `+`.
    const joined = SCREEN.replace(/"\s*\+\s*"/g, '');
    assert.ok(joined.includes(`"${words}"`), `iOS does not say FleetSettingsWords.${key}: ${JSON.stringify(words)}`);
  }
  // The sections are People's, under the invitations.
  assert.match(PEOPLE, /FleetSettingsSections\(settings: settings, shown: \$fleetSettings, failed: fleetSettingsFailed\)/);
  assert.match(PEOPLE, /Text\(fleetSettings != nil \? FleetSettingsWords\.invitedNone/);
  // The longest name the screen offers to save is the fleet's own limit.
  assert.match(SCREEN, new RegExp(`static let nameMax = ${MAX_FLEET_NAME}\\b`));
});

test('iOS offers a change to the list or the name only where the fleet keeps its own', () => {
  // `changeable` is `from == "fleet"`, and nothing else.
  assert.match(FLEET, /var changeable: Bool \{ from == "fleet" \}/);
  const allowSection = SCREEN.slice(SCREEN.indexOf('let allow = shown.allow ?? []'), SCREEN.indexOf('SectionHead(FleetSettingsWords.allowHead)'));
  assert.match(allowSection, /if shown\.changeable \{\s*Button\(FleetSettingsWords\.remove, role: \.destructive\)/);
  assert.match(allowSection, /if shown\.changeable \{\s*TextField\(FleetSettingsWords\.entryPlaceholder[\s\S]*?Button\(FleetSettingsWords\.add\)/);
  const nameSection = SCREEN.slice(SCREEN.indexOf('SectionHead(FleetSettingsWords.allowHead)'), SCREEN.indexOf('SectionHead(FleetSettingsWords.nameHead)'));
  assert.match(nameSection, /if shown\.changeable \{\s*TextField\(FleetSettingsWords\.nameHead[\s\S]*?Button\(FleetSettingsWords\.saveName\)/);
  // Nowhere else is a change sent from.
  assert.equal([...SCREEN.matchAll(/setSignInAllow\(|setFleetName\(/g)].length, 2);
  // Could not load is said as that; an older coordinator draws nothing.
  assert.match(SCREEN, /\} else if let failed \{\s*Section \{\s*Text\(FleetSettingsWords\.couldNotLoad\)/);
  assert.match(body(FLEET, 'func fleetSettings() async throws'), /if status == 404 \{ return nil \}/);
});

test('iOS reads and changes the settings at the routes the fleet serves', () => {
  const [read, allow, name] = FLEET_SETTINGS_ROUTES;
  assert.match(FLEET, new RegExp(`exchange\\("GET", "${read}", body: nil\\)`));
  assert.match(FLEET, new RegExp(`send\\("PUT", "${allow}", body: \\["allow": allow\\]\\)`));
  assert.match(FLEET, new RegExp(`send\\("PUT", "${name}", body: \\["name": name\\]\\)`));
});
