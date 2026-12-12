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
//      not say which fleet it was made for. And an organization's proof is
//      sealed to the minter, naming the fleet, never sent in the clear.
//   5. THE ROUTES and THE SHARED SENTENCES (test/helpers/operator-access-words.js).
//
// How the Swift decides is held by OperatorGrantTests (`read(status:data:)`,
// the audit line): this file pins what the code is for, not how it is
// written (.claude/skills/test-audit).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';
import {
  DELETION_WORDS, GRANT_CHOICES, OPERATOR_DATES, OPERATOR_TEMPLATES, OPERATOR_WIRE, OPERATOR_WORDS, ORG_WORDS,
} from './helpers/operator-access-words.js';
import { GRANT_DURATIONS_MS } from '../src/fleet/protocol/operator-grant.js';
import { ORG_PROOF_AAD } from '../src/fleet/seal.js';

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
const SCHEDULED = () => between(OPS, 'struct ScheduledDeletionSection', 'struct FleetOfItsOwnSections');
const SEAL = bare(read('Fleetwright/Seal.swift'));

test('iOS says operator access is unknown whenever it could not read it, and Off only from the answer', () => {
  // Off is drawn in one place, from an answer that said it; every section
  // has its unknown line with Try again.
  assert.equal(APP.split('Text(OperatorAccess.off)').length - 1, 1, 'Off is said in one place');
  for (const [sentence, why] of [['OperatorAccess.unknown', 'accessFailed'], ['OperatorAccess.auditUnknown', 'auditFailed'], ['FleetDeletion.unknown', 'deletionFailed'], ['GitHubOrgs.unknown', 'orgsFailed']]) {
    assert.ok(SECTIONS().includes(`unknownLine(${sentence}, why: ${why})`), sentence);
  }
  // What decides is pure and tested in Swift, as Android's is in Kotlin.
  assert.match(OPS, /static func read\(status: Int, data: Data\) -> Read/);
  assert.match(TESTS, /OperatorAccess\.read\(status:/);
  // THE ONE 404 THAT IS AN ANSWER: a coordinator whose /api/me names no
  // fleet has no operator, and the section is not drawn (review item 3).
  assert.ok(fn(OPS, 'loadAccess').includes('saysNoFleet()'), 'a 404 is asked about before it is called unknown');
  // A grant that ends while the screen is open is asked about again.
  assert.ok(SECTIONS().includes('watchExpiry('), 'an end that passes is not left saying on');
});

test('iOS gives a member the state and nothing to press', () => {
  const sections = between(OPS, 'struct FleetOfItsOwnSections', 'struct OperatorGrantSheet');
  // Every control that changes something sits under `if admin`.
  for (const control of ['OperatorAccess.turnOff', 'OperatorAccess.turnOn', 'FleetDeletion.ask', 'FleetDeletion.withdraw', 'GitHubOrgs.add', 'GitHubOrgs.remove']) {
    const at = sections.indexOf(`Button(${control}`);
    assert.ok(at >= 0, `${control} is gone`);
    assert.ok(sections.lastIndexOf('admin', at) > sections.lastIndexOf('var body', at), `${control} is drawn for whoever looks`);
  }
  const scheduled = SCHEDULED();
  for (const control of ['FleetDeletion.cancel', 'FleetDeletion.agree']) {
    const at = scheduled.indexOf(`Button(${control}`);
    assert.ok(at >= 0 && scheduled.lastIndexOf('if admin', at) >= 0, `${control} is an admin's`);
  }
  for (const control of ['OperatorAccess.turnOff', 'FleetDeletion.agree', 'FleetDeletion.withdraw', 'GitHubOrgs.add']) {
    assert.equal(APP.split(`Button(${control}`).length - 1, 1, `${control} is one button`);
  }
});

test('iOS puts a scheduled deletion first under You, says what goes, and asks before a cancel', () => {
  // First in You's Form, for whoever is signed in outside the demo.
  const form = YOU.slice(YOU.indexOf('Form {'));
  assert.ok(form.indexOf('ScheduledDeletionSection(') >= 0 && form.indexOf('ScheduledDeletionSection(') < form.indexOf('firstRun'), 'a scheduled deletion is not first');
  assert.equal(APP.split('ScheduledDeletionSection(settings:').length - 1, 1);
  assert.equal(APP.split('FleetOfItsOwnSections(settings:').length - 1, 1);
  const scheduled = SCHEDULED();
  assert.ok(scheduled.includes('FleetDeletion.whatGoes'), 'what goes is not said');
  assert.ok(scheduled.includes('OperatorAccess.moment(deleting.purgeAt)'), 'the day is not in this phone\'s time');
  // Cancel asks first, naming what follows; Agree is not drawn as destructive.
  assert.match(scheduled, /confirmationDialog\(FleetDeletion\.cancelTitle[\s\S]*FleetDeletion\.keepScheduled[\s\S]*Text\(FleetDeletion\.cancelBody\)/);
  assert.doesNotMatch(scheduled, /Button\(FleetDeletion\.agree, role: \.destructive/);
  // The model is You's, asked once, so a section that draws nothing still asks.
  assert.match(YOU, /\.task\(id: "[^"]*"\) \{ await fleetOfItsOwn\.load\(settings\) \}/);
});

test('iOS signs the grant for its own fleet and admin, for a length the coordinator keeps, with this phone\'s key', () => {
  const sheet = between(OPS, 'struct OperatorGrantSheet', 'struct AddGitHubOrgSheet');
  const turnOn = fn(sheet, 'turnOn');
  assert.ok(turnOn.includes('fleet.fleetId()') && turnOn.includes('OperatorAccess.noFleetId'), 'a grant for no fleet is made');
  assert.ok(turnOn.indexOf('OperatorAccess.signed(') >= 0 && turnOn.indexOf('OperatorAccess.signed(') < turnOn.indexOf('fleet.grantOperator('), 'signed before it is sent');
  assert.ok(turnOn.includes('OperatorAccess.notSigned'));
  assert.match(OPS, new RegExp(`IntentSigning\\.signingInput\\("${esc(OPERATOR_WIRE.context)}", grant\\)`));
  // The lengths offered are the coordinator's, with their names.
  const lengths = [...OPS.matchAll(/Length\(name: (\w+), ms: ([\d_]+)\)/g)].map((m) => [m[1], Number(m[2].replace(/_/g, ''))]);
  assert.deepEqual(lengths, GRANT_CHOICES.map(([name, ms]) => [name, ms]));
  assert.deepEqual(lengths.map(([, ms]) => ms), [...GRANT_DURATIONS_MS]);
  // Before Turn on, the sheet says when it would end, and Turn on is the primary button.
  assert.ok(sheet.includes('OperatorAccess.grantEnds('), 'the end is not previewed');
  assert.match(sheet, /Button\(OperatorAccess\.turnOnButton\)[\s\S]{0,80}\.buttonStyle\(\.fleetPrimary\)/);
  assert.ok(TESTS.includes(`forResource: "${OPERATOR_WIRE.fixture}"`), 'OperatorGrantTests reads the fixture');
});

test('iOS names its fleet inside every vault request it seals, and seals an organization\'s proof to the minter', () => {
  const ask = between(VAULT, 'func ask(', '\n    }\n');
  assert.equal(APP.split('aad: Seal.vaultRequestAAD').length - 1, 1, 'one vault request builder');
  assert.ok(ask.indexOf('payload["fleet"] = id') >= 0 && ask.indexOf('payload["fleet"] = id') < ask.indexOf('Seal.seal(to: pin'), 'named before it is sealed');
  // THE PROOF: sealed to the minter under its own name, with this fleet's
  // id inside, and the code never in the clear.
  assert.ok(SEAL.includes(`static let orgProofAAD = ${swiftLiteral(ORG_PROOF_AAD)}`), 'the proof\'s name is not the minter\'s');
  const add = fn(between(OPS, 'struct AddGitHubOrgSheet', '\n}\n'), 'add');
  assert.ok(add.includes('DeviceSignIn.run('));
  assert.ok(add.includes('aad: Seal.orgProofAAD'), 'the proof is not sealed');
  assert.match(add, /"fleet": fleetId/);
  assert.ok(add.indexOf('fleet.fleetId()') < add.indexOf('DeviceSignIn.run('), 'GitHub is asked before the fleet is known');
  assert.match(FLEET, /func addGitHubOrg\(sealed: \[String: String\]\)/);
  assert.doesNotMatch(FLEET, /"verifier": verifier, "redirectUri"/, 'a verifier goes to the coordinator in the clear');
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
  // Older rows, page by page, after the oldest shown.
  assert.ok(FLEET.includes('&before='), 'older rows are never asked for');
  assert.ok(SECTIONS().includes('OperatorAccess.auditMore'), 'more rows are cut off quietly');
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
  /** @param {string[]} pieces */
  const template = (pieces) => pieces.map((p) => esc(p)).join('\\\\\\([^)]*\\)');
  for (const [name, pieces] of Object.entries(OPERATOR_TEMPLATES)) {
    assert.match(OPS, new RegExp(`"${template(pieces)}"`), name);
  }
  // Times in this phone's own zone, written as Android writes them.
  for (const [name, format] of Object.entries(OPERATOR_DATES)) {
    const body = fn(OPS, name);
    assert.ok(body.includes(`f.dateFormat = "${format}"`), name);
    assert.doesNotMatch(body, /timeZone/, `${name} names a zone`);
  }
  assert.match(SECTIONS(), /\.confirmationDialog\(FleetDeletion\.askTitle, isPresented: \$askingDelete, titleVisibility: \.visible\)[\s\S]*?Text\(FleetDeletion\.askBody\)/);
  assert.match(SECTIONS(), /footer: \{\s*Text\(OperatorAccess\.footnote\)/);
});

test('iOS moves each change of state, and its row buttons are a thumb\'s size', () => {
  const sections = SECTIONS();
  assert.ok(sections.split('.animation(Design.Motion.change, value:').length - 1 >= 4, 'each section moves when its state changes');
  assert.ok(SCHEDULED().includes('.animation(Design.Motion.change, value: d)'), 'a scheduled deletion jumps');
  assert.match(sections, /Button\(GitHubOrgs\.remove, role: \.destructive\) \{ removing = org\.org \}\s*\.buttonStyle\(\.fleetQuiet\)\s*\.frame\(minHeight: 44\)/);
  assert.match(between(OPS, 'private func choice', 'private func turnOn'), /\.frame\(minHeight: 44\)/);
});
