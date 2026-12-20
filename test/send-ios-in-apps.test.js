// A message for a running session, on the iPhone (`send`, protocol 34).
//
//   node --test test/send-ios-in-apps.test.js
//
// A read of the Swift, like every *-in-apps test: it compiles only in CI.
// What is pinned is what a person or the wire sees:
//
//   1. THE WORDS, held to test/helpers/send-words.js, which Android's test
//      holds that phone to as well.
//   2. THE FIELD IS DRAWN ONLY WHERE A MESSAGE CAN BE SENT (C-2): the fleet
//      said this person may, the session runs, and it is not asking
//      something. The interrupt switch only while it works and its machine
//      says an interrupt would stop it.
//   3. NOTHING IS CLAIMED THAT IS NOT KNOWN (C-5): what became of a message
//      is the machine's sentence; a count nobody sent is no count; the
//      message leaves the field only when the fleet took it.
//   4. THE REQUEST: `send`, the words as written, to the session's machine,
//      and never held to be sent later.
//   5. AN MCP CLIENT SENDS ONLY UNDER A GRANT OF ITS OWN, signed only with
//      its switch on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { MESSAGE_MAX } from '../src/core/text.js';
import { MCP_OWN_GRANT_VERBS } from '../src/fleet/protocol/intent-signature.js';
import { blockAfter, literals } from './helpers/lasting-words.js';
import { SEND_WORDS, SEND_REFUSALS, SEND_EVENTS } from './helpers/send-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/ios/Fleetwright/${p}`, import.meta.url);
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/\s\/\/[^\n"]*$/gm, '');

const WORDS = bare(read('SendWords.swift'));
const PAGE = bare(read('SessionView.swift'));
const FLEET = bare(read('Fleet.swift'));
const DELEGATIONS = bare(read('DelegationsView.swift'));
const OUTBOX = bare(read('Outbox.swift'));
const REASONS = bare(read('ReasonWords.swift'));

test('the iPhone says what Android says about sending a message, from one table', () => {
  const table = blockAfter(WORDS, 'enum SendWords');
  assert.ok(table, 'SendWords is one table');
  assert.deepEqual([...new Set(literals(table))].sort(), [...SEND_WORDS].sort());
  // The bound is the protocol's, in bytes as the terminal receives them.
  assert.match(table, new RegExp(`static let maxBytes = ${MESSAGE_MAX}\\b`));
  assert.match(table, /text\.utf8\.count <= maxBytes/);
  // Every code a send can be refused with has a row word, and each of the
  // three things that happen to a message has a label on the Activity screen.
  for (const code of SEND_REFUSALS) assert.match(REASONS, new RegExp(`"${code}": "[^"]+",`), `no word for ${code}`);
  for (const kind of SEND_EVENTS) assert.match(REASONS, new RegExp(`"${kind.replace('.', '\\.')}": "[^"]+",`), `no label for ${kind}`);
});

test('the message field is drawn only where a message can be sent, and never beside a question', () => {
  // The fleet's word, the session running, and nothing being asked.
  assert.match(blockAfter(PAGE, 'private var canSend: Bool'), /^\s*session\.isRunning && session\.prompt == nil && session\.maySend == true\s*$/);
  // In the dock: the question first, and the field only in its else.
  const dock = blockAfter(PAGE, 'private var dockContent: some View');
  const ask = dock.indexOf('if let prompt = session.prompt');
  const field = dock.indexOf('} else if canSend {');
  assert.ok(ask >= 0 && field > ask, 'the ask card first, the field in its else');
  assert.equal(dock.split('messageField').length - 1, 1, 'the field is drawn in one place');
  assert.match(blockAfter(PAGE, 'private var hasDock: Bool'), /if canSend \{ return true \}/);
  // What the fleet did not say is not a yes: the model's default is nil.
  assert.match(FLEET, /var maySend: Bool\? = nil/);
  assert.doesNotMatch(PAGE, /maySend\s*(?:!= false|\?\? true)/);
});

test('the field has a visible label, Send is the dock’s filled button, and each control is at least 44 points', () => {
  const field = blockAfter(PAGE, 'private var messageField: some View');
  assert.match(field, /smallHead\(SendWords\.field\)/, 'a label a person can see, not only a placeholder');
  assert.match(field, /TextField\(SendWords\.placeholder, text: \$message, axis: \.vertical\)\s*\.lineLimit\(1\.\.\.5\)/);
  assert.match(field, /\.frame\(minHeight: 44\)[\s\S]*?\.accessibilityLabel\(SendWords\.field\)/);
  assert.match(field, /Button\(sending \? SendWords\.sending : SendWords\.send\) \{ send\(\) \}\s*\.buttonStyle\(\.fleetPrimary\)\s*\.disabled\(busy \|\| !SendWords\.sendable\(message\)\)/);
  assert.equal(field.split('.fleetPrimary').length - 1, 1, 'one filled button');
  assert.match(field, /Toggle\(SendWords\.interrupt, isOn: \$interruptFirst\)[\s\S]*?\.frame\(minHeight: 44\)/);
  // Colours and sizes are the design system's, never a literal.
  assert.doesNotMatch(field, /Color\(|\.font\(|#[0-9a-fA-F]{6}/);
});

test('an interrupt is offered only while it works and its machine says one would stop it, and sent only then', () => {
  const field = blockAfter(PAGE, 'private var messageField: some View');
  assert.match(field, /if isWorking, session\.interruptible == true \{\s*Toggle\(SendWords\.interrupt/);
  // Working is what the phone was told, and not known is not working.
  assert.match(blockAfter(PAGE, 'private var isWorking: Bool'), /^\s*session\.atRest == false && !session\.isWaitingOnYou\s*$/);
  // A switch left on from a moment ago does not interrupt a session at rest.
  assert.match(blockAfter(PAGE, 'private var willInterrupt: Bool'), /^\s*interruptFirst && isWorking && session\.interruptible == true\s*$/);
  const send = blockAfter(PAGE, 'private func send()');
  assert.match(send, /let interrupt = willInterrupt/);
  assert.match(send, /fleet\.sendMessage\(session\.name, text: text, interrupt: interrupt, host: session\.hostId\)/);
  assert.match(FLEET, /var interruptible: Bool\? = nil/);
});

test('what became of a message is the machine’s sentence, a count nobody sent is no count, and the words leave the field only when taken', () => {
  const send = blockAfter(PAGE, 'private func send()');
  // The reply's own text is what is shown.
  assert.match(send, /result = \(reply\.text \?\? ""\)\.trimmingCharacters\(in: \.whitespacesAndNewlines\)/);
  // Cleared in the one branch where the fleet took it.
  const taken = send.indexOf('accepted += 1');
  const cleared = send.indexOf('message = ""');
  const failed = send.indexOf('} catch {');
  assert.ok(taken >= 0 && cleared > taken && cleared < failed, 'the field is cleared only after a send the fleet took');
  assert.equal(send.split('message = ""').length - 1, 1);
  assert.match(send.slice(failed), /result = "\\\(error\.localizedDescription\) \\\(SendWords\.kept\)"/);
  // How many wait: nil and zero both draw nothing.
  assert.match(blockAfter(WORDS, 'static func waiting(_ count: Int?) -> String?'), /guard let count, count > 0 else \{ return nil \}/);
  assert.match(blockAfter(PAGE, 'private var sendLines: [String]'), /if let waiting = SendWords\.waiting\(session\.queuedMessages\) \{ lines\.append\(waiting\) \}/);
  assert.match(FLEET, /var queuedMessages: Int\? = nil/);
});

test('a message is sent as `send`, as written, to the session’s machine, and is never held to be sent later', () => {
  const send = blockAfter(FLEET, 'func sendMessage(');
  assert.match(send, /var params = \["name": name, "text": text\]/);
  assert.match(send, /if interrupt \{ params\["interrupt"\] = "yes" \}/);
  assert.match(send, /return try await intent\("send", params: params, host: host\)/);
  // Nothing trims, joins or rewrites the words on the way.
  assert.doesNotMatch(send, /trimming|replacing|components|joined/);
  // Not in the Outbox: a message an hour late is typed into other work, and
  // held, its words would sit in a file on the phone.
  const holdable = /static let holdable: Set<String> = \[([\s\S]*?)\]/.exec(OUTBOX)?.[1] ?? '';
  assert.ok(holdable.includes('"answer"'), 'the holdable list was not read');
  assert.doesNotMatch(holdable, /"send"/);
  // And the page keeps it nowhere but its own state.
  assert.doesNotMatch(PAGE, /UserDefaults[^\n]*message|AppStorage\([^\n]*message|SceneStorage/);
});

test('an MCP client may send only under a grant of its own, signed only with its switch on', () => {
  // The standing grant does not name it, and the other names nothing else.
  const standing = /static let mcpVerbs = \[([\s\S]*?)\]/.exec(FLEET)?.[1] ?? '';
  assert.ok(standing.includes('"start"'), 'mcpVerbs was not read');
  assert.doesNotMatch(standing, /"send"/);
  assert.deepEqual(JSON.parse(`[${/static let mcpSendVerbs = \[([^\]]*)\]/.exec(FLEET)?.[1] ?? ''}]`), [...MCP_OWN_GRANT_VERBS]);
  const allow = blockAfter(FLEET, 'func allowMCP(days: Int, members: [String] = [], send: Bool = false)');
  const first = allow.indexOf('verbs: Self.mcpVerbs');
  const gate = allow.indexOf('guard send, allowed.ok == true else { return allowed }');
  const second = allow.indexOf('verbs: Self.mcpSendVerbs');
  assert.ok(first >= 0 && gate > first && second > gate, 'the send grant is signed only past its own guard');
  // Off until turned on, each time the page opens, and passed as it stands.
  assert.match(DELEGATIONS, /@State private var sendToo = false/);
  assert.match(DELEGATIONS, /Toggle\(SendWords\.grant, isOn: \$sendToo\)\s*\.disabled\(busy\)\s*\.frame\(minHeight: 44\)/);
  assert.match(DELEGATIONS, /\.allowMCP\(days: days, members: Array\(chosen\), send: sendToo\)/);
  assert.doesNotMatch(DELEGATIONS, /AppStorage|UserDefaults/);
  // Its row in the list says what it is.
  assert.match(DELEGATIONS, /if d\.verbs == Fleet\.mcpSendVerbs \{ return SendWords\.grantName \}/);
});
