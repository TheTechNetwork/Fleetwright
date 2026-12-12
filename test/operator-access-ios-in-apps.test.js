// A fleet of its own, on the iPhone: operator access, what the operator did,
// the fleet's deletion and its GitHub organizations, under You.
//
//   node --test test/operator-access-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// Whether a grant's bytes are the ones the coordinator checks is run on real
// bytes by OperatorGrantTests.swift against
// test/fixtures/parity/operator-grant.json. What is pinned here is what no
// Swift test sees and a person or the wire does:
//
//   1. UNKNOWN IS NEVER OFF (C-5): every way operator access can fail to be
//      read is said as unknown, with Try again, and Off is drawn from the
//      coordinator's answer alone.
//   2. NO CONTROL FOR A MEMBER (C-2): every button that changes something is
//      an admin's, and a member sees the state.
//   3. THE GRANT: made for the fleet /api/me names and this admin, for one of
//      the three lengths the coordinator keeps, signed with this phone's key.
//   4. THE FLEET IN EVERY VAULT REQUEST, carried from D1: the minter refuses
//      a change to a fleet of its own's organization from a request that does
//      not say which fleet it was made for.
//   5. THE ROUTES and THE SHARED SENTENCES (test/helpers/operator-access-words.js).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';
import {
  DELETION_WORDS, GRANT_CHOICES, OPERATOR_DATES, OPERATOR_TEMPLATES, OPERATOR_WIRE, OPERATOR_WORDS, ORG_WORDS,
} from './helpers/operator-access-words.js';
import { GRANT_DURATIONS_MS } from '../src/fleet/protocol/operator-grant.js';

const read = (/** @type {string} */ f) => {
  const at = new URL(`../apps/ios/${f}`, import.meta.url);
  // A file this layer adds reads as empty where it is missing, so each test
  // below fails for what it holds rather than all of them for one file.
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/^\s*\/\/\/[^\n]*$/gm, '');
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A string as Swift writes it between quotes: its backslashes, then its quotes, escaped. */
const swiftLiteral = (/** @type {string} */ s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const OPS = bare(read('Fleetwright/OperatorAccess.swift'));
const FLEET = bare(read('Fleetwright/Fleet.swift'));
const VAULT = bare(read('Fleetwright/PhoneVault.swift'));
const YOU = bare(read('Fleetwright/YouView.swift'));
const TESTS = read('FleetwrightTests/OperatorGrantTests.swift');
const APP = bare(iosSources());

/** The text from `start` to `end` in `src`, both required. @param {string} src @param {string} start @param {string} end */
function between(src, start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `${start} is gone`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b >= 0, `${end} is gone`);
  return src.slice(a, b);
}

/** The body of `func <name>` in `src`, to the next declaration at its indentation. @param {string} src @param {string} name */
function fn(src, name) {
  const at = src.indexOf(`func ${name}(`);
  assert.ok(at >= 0, `func ${name} is gone`);
  const indent = /^ */.exec(src.slice(src.lastIndexOf('\n', at) + 1))?.[0] ?? '';
  const end = src.indexOf(`\n${indent}}`, at);
  return src.slice(at, end < 0 ? undefined : end);
}

const OPERATOR_ENUM = () => between(OPS, 'enum OperatorAccess {', 'enum FleetDeletion {');
const DELETION_ENUM = () => between(OPS, 'enum FleetDeletion {', 'enum GitHubOrgs {');
const ORG_ENUM = () => between(OPS, 'enum GitHubOrgs {', 'final class FleetOfItsOwn {');
const SECTIONS = () => between(OPS, 'final class FleetOfItsOwn {', 'struct OperatorGrantSheet');

test('iOS says operator access is unknown whenever it could not read it, and Off only from the answer', () => {
  const load = fn(OPS, 'loadAccess');
  // Anything but a 200 the phone could read is unknown, a 404 included: an
  // older coordinator's "no such route" is not an answer about this fleet.
  assert.doesNotMatch(load, /404/);
  assert.match(load, /guard got\.status == 200, let reply = try\? JSONDecoder\(\)\.decode\(Fleet\.OperatorAccessReply\.self, from: got\.data\), reply\.ok == true else \{\s*access = nil\s*accessFailed = OperatorAccess\.answered\(got\.status\)/);
  assert.match(load, /\} catch \{\s*access = nil\s*accessFailed = error\.localizedDescription/);
  // Off is drawn in one place, inside the answer that said on: false.
  assert.equal(APP.split('Text(OperatorAccess.off)').length - 1, 1, 'Off is said in one place');
  const section = between(OPS, 'private var operatorSection', 'private var auditSection');
  assert.match(section, /if let a = model\.access, a\.applies == true \{[\s\S]*if a\.on == true \{[\s\S]*\} else \{\s*Text\(OperatorAccess\.off\)/);
  assert.match(section, /\} else if let accessFailed = model\.accessFailed \{\s*Section \{\s*unknownLine\(OperatorAccess\.unknown, why: accessFailed\)\s*Button\(OperatorAccess\.tryAgain\)/);
  // The same for what the operator did, and for the other two sections.
  assert.match(SECTIONS(), /unknownLine\(OperatorAccess\.auditUnknown, why: auditFailed\)/);
  assert.match(SECTIONS(), /unknownLine\(FleetDeletion\.unknown, why: deletionFailed\)/);
  assert.match(SECTIONS(), /unknownLine\(GitHubOrgs\.unknown, why: orgsFailed\)/);
  assert.match(fn(OPS, 'loadAudit'), /audit = nil\s*auditFailed = OperatorAccess\.answered\(got\.status\)/);
});

test('iOS gives a member the state and nothing to press', () => {
  const sections = SECTIONS();
  assert.match(sections, /private var admin: Bool \{ settings\.showsAdmin \}/);
  // Every control that changes something, behind `admin`.
  assert.match(sections, /if admin \{\s*Button\(OperatorAccess\.turnOff, role: \.destructive\)/);
  assert.match(sections, /if admin \{\s*Button\(OperatorAccess\.turnOn\) \{ granting = true \}/);
  assert.match(sections, /if admin \{\s*Button\(FleetDeletion\.cancel\)/);
  assert.match(sections, /\} else if admin \{\s*Section \{\s*if let asked = d\.requested/);
  assert.match(sections, /if admin && model\.access\?\.applies == true \{ auditSection \}/);
  assert.match(sections, /if admin \{ orgsSection \}/);
  // Each drawn once, so none is reachable some other way.
  for (const control of ['OperatorAccess.turnOff', 'OperatorAccess.turnOn)', 'FleetDeletion.cancel', 'FleetDeletion.confirm', 'FleetDeletion.ask,', 'FleetDeletion.withdraw', 'GitHubOrgs.add)']) {
    assert.equal(APP.split(`Button(${control}`).length - 1, 1, `${control} is one button`);
  }
  // Confirm is offered to an admin who has not confirmed; cancel to any admin.
  assert.match(sections, /if !confirmed\.contains\(me\) \{\s*Button\(FleetDeletion\.confirm, role: \.destructive\)/);
  // Drawn under You, signed in and not in the demo.
  assert.match(YOU, /if signedIn && !inDemo \{\s*FleetOfItsOwnSections\(settings: settings, model: fleetOfItsOwn\)/);
  // ASKED BY YOU, NOT BY THE SECTIONS: they draw nothing until something
  // applies, and a modifier on nothing never runs, so they could not ask.
  assert.match(YOU, /\.task\(id: "[^"]*"\) \{ await fleetOfItsOwn\.load\(settings\) \}/);
  assert.doesNotMatch(SECTIONS(), /\.task\(/);
  assert.equal(APP.split('FleetOfItsOwnSections(settings:').length - 1, 1, 'drawn in one place');
});

test('iOS signs the grant for its own fleet and admin, for a length the coordinator keeps, with this phone\'s key', () => {
  const turnOn = fn(OPS, 'turnOn');
  // The fleet /api/me names, or no grant at all.
  assert.match(turnOn, /guard let id = await fleet\.fleetId\(\) else \{\s*failed = OperatorAccess\.noFleetId\s*return\s*\}/);
  assert.match(turnOn, /OperatorAccess\.grant\(fleet: id, level: level, ms: ms, by: settings\.signedInAs, now: Date\(\), nonce: OperatorAccess\.nonce\(\)\)/);
  // Nothing is sent that is not signed.
  assert.match(turnOn, /guard let key = try\? DeviceKey\.load\(\), let signed = try\? OperatorAccess\.signed\(grant, with: key\) else \{\s*failed = OperatorAccess\.notSigned/);
  assert.ok(turnOn.indexOf('OperatorAccess.signed(') < turnOn.indexOf('fleet.grantOperator(signed)'), 'signed before it is sent');
  // The bytes, and the fields, are operator-grant.js's.
  assert.match(OPS, new RegExp(`IntentSigning\\.signingInput\\("${esc(OPERATOR_WIRE.context)}", grant\\)`));
  assert.match(OPS, /\["v": 1, "fleet": fleet, "level": level, "from": from, "until": from \+ ms,\s*"by": by\.trimmingCharacters\(in: \.whitespacesAndNewlines\)\.lowercased\(\), "nonce": nonce\]/);
  assert.match(OPS, /return \["grant": grant, "sig": sig, "kid": key\.kid, "key": key\.jwk\]/);
  // The three lengths, each with its word, and nothing else.
  const lengths = [...OPS.matchAll(/Length\(name: (\w+), ms: ([\d_]+)\)/g)].map((m) => [m[1], Number(m[2].replace(/_/g, ''))]);
  assert.deepEqual(lengths, GRANT_CHOICES.map(([name, ms]) => [name, ms]));
  assert.deepEqual(lengths.map(([, ms]) => ms), [...GRANT_DURATIONS_MS]);
  // Look until an admin picks more, an hour until they pick longer.
  assert.match(between(OPS, 'struct OperatorGrantSheet', 'private func choice'), /@State private var level = "look"\s*@State private var ms = 3_600_000/);
  // Run against the shared vectors.
  assert.ok(TESTS.includes(`forResource: "${OPERATOR_WIRE.fixture}"`), 'OperatorGrantTests reads the fixture');
  assert.match(TESTS, /XOSetupKey\.holds\(OperatorAccess\.grantInput\(grant\), sig: signature, hostKey: device\)/);
});

test('iOS names its fleet inside every vault request it seals', () => {
  // One place builds a vault request, and it names the fleet /api/me named.
  assert.equal(APP.split('aad: Seal.vaultRequestAAD').length - 1, 1, 'one vault request builder');
  const ask = fn(VAULT, 'ask');
  assert.match(ask, /payload\.removeValue\(forKey: "fleet"\)\s*if let id = await fleet\.fleetId\(\) \{ payload\["fleet"\] = id \}/);
  assert.ok(ask.indexOf('payload["fleet"] = id') < ask.indexOf('Seal.seal(to: pin'), 'named before it is sealed');
  // Asked of /api/me when not said in the last ten minutes, and nothing named when it fails.
  const id = fn(FLEET, 'fleetId');
  assert.match(id, /if !SigningFleet\.knowsFleet\(at: here\) \{\s*do \{ _ = try await me\(\) \} catch \{/);
  assert.match(id, /return SigningFleet\.fleet\(at: here\)/);
});

test('iOS asks the coordinator\'s routes for operator access, deletion and organizations', () => {
  const route = (/** @type {string} */ method, /** @type {string} */ path) =>
    assert.match(FLEET, new RegExp(`try await exchange\\("${method}", "${esc(path)}`), `${method} ${path}`);
  route('GET', OPERATOR_WIRE.access);
  route('POST', OPERATOR_WIRE.access);
  route('DELETE', OPERATOR_WIRE.access);
  route('GET', `${OPERATOR_WIRE.audit}?limit=50`);
  route('GET', OPERATOR_WIRE.deletion);
  route('POST', OPERATOR_WIRE.deletion);
  route('DELETE', OPERATOR_WIRE.deletion);
  route('POST', OPERATOR_WIRE.deleteRequest);
  route('DELETE', OPERATOR_WIRE.deleteRequest);
  route('GET', OPERATOR_WIRE.orgs);
  route('POST', OPERATOR_WIRE.orgs);
  route('DELETE', `${OPERATOR_WIRE.orgs}/`);
  // An organization is added with a GitHub sign-in made for that add: its
  // code, verifier and redirect go to the coordinator, nothing kept here.
  assert.match(FLEET, /body: \["org": org, "code": code, "verifier": verifier, "redirectUri": redirectUri\]/);
  const add = fn(between(OPS, 'struct AddGitHubOrgSheet', '\n}\n'), 'add');
  assert.match(add, /let back = try await DeviceSignIn\.run\(/);
  assert.match(add, /fleet\.addGitHubOrg\(name, code: back\.code, verifier: back\.verifier, redirectUri: back\.redirectUri\)/);
  assert.doesNotMatch(add, /githubSignIn|PhoneGitHub/);
  // The audit row's wire name.
  assert.match(FLEET, /case by = "operator"/);
});

test('iOS says the same sentences as Android', () => {
  /** @param {string} src @param {Record<string, string>} words */
  const holds = (src, words) => {
    for (const [name, text] of Object.entries(words)) {
      assert.ok(src.includes(`static let ${name} = ${swiftLiteral(text)}`), `${name} is "${text}"`);
    }
  };
  holds(OPERATOR_ENUM(), OPERATOR_WORDS);
  holds(DELETION_ENUM(), DELETION_WORDS);
  holds(ORG_ENUM(), ORG_WORDS);
  /** @param {string[]} pieces @param {string[]} values */
  const template = (pieces, values) => pieces.map((p, i) => esc(p) + (i < values.length ? values[i] : '')).join('');
  const v = (/** @type {string} */ name) => `\\\\\\(${name}\\)`;
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.on, [v('level'), v('until'), v('by')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.auditRow, [v('time'), v('who'), v('route'), v('result')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.answered, [v('status')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.scheduled, [v('day')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.confirmedBy, [v('who')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.asked, [v('by')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.addedBy, [v('by'), v('day')])}"`));
  assert.match(OPS, new RegExp(`"${template(OPERATOR_TEMPLATES.removeAsk, [v('org')])}"`));
  // Times written the way Android writes them: a grant's end in the phone's
  // own zone, the deletion day in UTC as the daily push has it.
  assert.ok(fn(OPS, 'until').includes(`f.dateFormat = "${OPERATOR_DATES.until}"`));
  assert.doesNotMatch(fn(OPS, 'until'), /timeZone/);
  const day = fn(DELETION_ENUM(), 'day');
  assert.ok(day.includes(`f.dateFormat = "${OPERATOR_DATES.day}"`));
  assert.match(day, /f\.timeZone = TimeZone\(identifier: "UTC"\)/);
  // What Ask says before it is sent, and the footnote under the state.
  assert.match(SECTIONS(), /\.confirmationDialog\(FleetDeletion\.askTitle, isPresented: \$askingDelete, titleVisibility: \.visible\)[\s\S]*?Text\(FleetDeletion\.askBody\)/);
  assert.match(SECTIONS(), /footer: \{\s*Text\(OperatorAccess\.footnote\)/);
});

test('iOS moves each change of state, and its row buttons are a thumb\'s size', () => {
  const sections = SECTIONS();
  assert.ok(sections.split('.animation(Design.Motion.change, value:').length - 1 >= 3, 'each section moves when its state changes');
  assert.match(sections, /Button\(GitHubOrgs\.remove, role: \.destructive\) \{ removing = org\.org \}\s*\.buttonStyle\(\.fleetQuiet\)\s*\.frame\(minHeight: 44\)/);
  assert.match(between(OPS, 'private func choice', 'private func turnOn'), /\.frame\(minHeight: 44\)/);
});
