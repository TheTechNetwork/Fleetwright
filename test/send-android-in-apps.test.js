// A message for a running session, on Android (`send`, protocol 34).
//
//   node --test test/send-android-in-apps.test.js
//
// A read of the Kotlin, like every *-in-apps test. What is pinned is what a
// person or the wire sees, the same five things as on the iPhone
// (test/send-ios-in-apps.test.js): the words, from the list both phones are
// held to; the field drawn only where a message can be sent (C-2); nothing
// claimed that is not known (C-5); the request, never held for later; and an
// MCP client sending only under a grant of its own.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { MESSAGE_MAX } from '../src/core/text.js';
import { MCP_OWN_GRANT_VERBS } from '../src/fleet/protocol/intent-signature.js';
import { blockAfter, literals } from './helpers/lasting-words.js';
import { SEND_WORDS, SEND_REFUSALS, SEND_EVENTS } from './helpers/send-words.js';

const read = (/** @type {string} */ p) => {
  const at = new URL(`../apps/android/app/src/main/java/network/thetech/fleetwright/${p}`, import.meta.url);
  return existsSync(at) ? readFileSync(at, 'utf8') : '';
};
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '').replace(/\s\/\/[^\n"]*$/gm, '');

const WORDS = bare(read('SendWords.kt'));
const SHEET = bare(read('SessionSheet.kt'));
const FLEET = bare(read('Fleet.kt'));
const YOU = bare(read('YouScreen.kt'));
const OUTBOX = bare(read('Outbox.kt'));
const REASONS = bare(read('ReasonWords.kt'));

test('Android says what the iPhone says about sending a message, from one table', () => {
  const table = blockAfter(WORDS, 'object SendWords');
  assert.ok(table, 'SendWords is one table');
  assert.deepEqual([...new Set(literals(table))].sort(), [...SEND_WORDS].sort());
  // The bound is the protocol's, in bytes as the terminal receives them.
  assert.match(table, new RegExp(`const val MAX_BYTES = ${MESSAGE_MAX}\\b`));
  assert.match(table, /text\.toByteArray\(Charsets\.UTF_8\)\.size <= MAX_BYTES/);
  for (const code of SEND_REFUSALS) assert.match(REASONS, new RegExp(`"${code}" to "[^"]+",`), `no word for ${code}`);
  for (const kind of SEND_EVENTS) assert.match(REASONS, new RegExp(`"${kind.replace('.', '\\.')}" to "[^"]+",`), `no label for ${kind}`);
});

test('the message field is drawn only where a message can be sent, and never beside a question', () => {
  // The fleet's word, the session running, and nothing being asked.
  assert.match(SHEET, /val canSend = session\.isRunning && prompt == null && session\.maySend == true\n/);
  // In the dock: the question first, and the field only in its else.
  const ask = SHEET.indexOf('if (prompt != null) {');
  const field = SHEET.indexOf('} else if (canSend) {');
  const remote = SHEET.indexOf('} else if (session.isRunning && rcUrl != null) {');
  assert.ok(ask >= 0 && field > ask && remote > field, 'the ask card first, then the field, then Remote Control alone');
  assert.equal(SHEET.split('label = { Text(SendWords.FIELD) }').length - 1, 1, 'the field is drawn in one place');
  assert.match(SHEET, /val hasDock = prompt != null \|\| canSend \|\|/);
  // What the fleet did not say is not a yes: only a real `true` is read as one.
  assert.match(FLEET, /val maySend: Boolean\? = null,/);
  assert.match(FLEET, /maySend = o\.opt\("maySend"\) as\? Boolean,/);
  assert.doesNotMatch(SHEET, /maySend\s*(?:!= false|\?: true)/);
});

test('the field has a visible label, Send is the dock’s filled button, and each control is at least 48 dp', () => {
  const at = SHEET.indexOf('} else if (canSend) {');
  const field = SHEET.slice(at, SHEET.indexOf('} else if (session.isRunning && rcUrl != null) {', at));
  // Material's own label: seen above the words, and read by TalkBack.
  assert.match(field, /OutlinedTextField\([\s\S]*?label = \{ Text\(SendWords\.FIELD\) \},\s*placeholder = \{ Text\(SendWords\.PLACEHOLDER\) \},[\s\S]*?minLines = 1,\s*maxLines = 5,\s*colors = fleetFieldColors\(\),\s*modifier = Modifier\.fillMaxWidth\(\)\.heightIn\(min = 48\.dp\),/);
  assert.match(field, /PrimaryButton\(\s*if \(sending\) SendWords\.SENDING else SendWords\.SEND,\s*onClick = \{ send\(\) \},\s*enabled = !busy && SendWords\.sendable\(message\),\s*\)/);
  assert.equal(field.split('PrimaryButton(').length - 1, 1, 'one filled button');
  // The switch's row is the control: 48 dp, one target, read with its words.
  assert.match(field, /\.heightIn\(min = 48\.dp\)\s*\.toggleable\(value = interruptFirst, enabled = !busy, role = Role\.Switch, onValueChange = \{ interruptFirst = it \}\)/);
  assert.match(field, /Switch\(checked = interruptFirst, enabled = !busy, onCheckedChange = null\)/);
  // Colours and sizes are the design system's, never a literal.
  assert.doesNotMatch(field, /Color\(0x|\.sp\b|fontSize/);
});

test('an interrupt is offered only while it works and its machine says one would stop it, and sent only then', () => {
  assert.match(SHEET, /if \(isWorking && session\.interruptible == true\) \{\s*Row\(/);
  // Working is what the phone was told, and not known is not working: the
  // row's `atRest` reads a machine that said nothing as false.
  assert.match(SHEET, /val isWorking = session\.midTurn == true && !session\.isWaitingOnYou\n/);
  assert.match(FLEET, /midTurn = \(o\.opt\("atRest"\) as\? Boolean\)\?\.let \{ !it \},/);
  // A switch left on from a moment ago does not interrupt a session at rest.
  assert.match(SHEET, /val willInterrupt = interruptFirst && isWorking && session\.interruptible == true\n/);
  const send = blockAfter(SHEET, 'fun send()');
  assert.match(send, /val interrupt = willInterrupt/);
  assert.match(send, /fleet\.sendMessage\(session\.name, text, interrupt, session\.hostId\)/);
  assert.match(FLEET, /interruptible = o\.opt\("interruptible"\) as\? Boolean,/);
});

test('what became of a message is the machine’s sentence, a count nobody sent is no count, and the words leave the field only when taken', () => {
  const send = blockAfter(SHEET, 'fun send()');
  // The reply's own text; and with no answer from the fleet at all, that
  // nothing was sent and the words are still there.
  assert.match(send, /result = if \(reply\.ok \|\| reply\.code != null\) reply\.text\.said\(\) else "\$\{reply\.text\.said\(\)\} \$\{SendWords\.KEPT\}"\.trim\(\)/);
  assert.match(send, /if \(reply\.ok\) \{\s*message = ""\s*interruptFirst = false\s*\}/);
  assert.equal(send.split('message = ""').length - 1, 1);
  // How many wait: null and zero both draw nothing, and only a whole number is a count.
  assert.match(blockAfter(WORDS, 'fun waiting(count: Int?): String? = when'), /count == null \|\| count <= 0 -> null/);
  assert.match(SHEET, /SendWords\.waiting\(session\.queuedMessages\)\?\.let \{ add\(it\) \}/);
  assert.match(FLEET, /queuedMessages = \(o\.opt\("queuedMessages"\) as\? Int\)\?\.takeIf \{ it >= 0 \},/);
});

test('a message is sent as `send`, as written, to the session’s machine, and is never held to be sent later', () => {
  const at = FLEET.indexOf('suspend fun sendMessage(');
  const send = FLEET.slice(at, FLEET.indexOf('suspend fun answer(', at));
  assert.match(send, /intent\(\s*"send",\s*buildMap \{\s*put\("name", name\)\s*put\("text", text\)\s*if \(interrupt\) put\("interrupt", "yes"\)\s*\},\s*host = host,\s*\)/);
  // Nothing trims, joins or rewrites the words on the way.
  assert.doesNotMatch(send, /trim|replace|lines\(\)|joinToString/);
  // Not in the Outbox: a message an hour late is typed into other work, and
  // held, its words would sit in a file on the phone.
  const holdable = /val HOLDABLE = setOf\(([\s\S]*?)\)/.exec(OUTBOX)?.[1] ?? '';
  assert.ok(holdable.includes('"answer"'), 'the holdable list was not read');
  assert.doesNotMatch(holdable, /"send"/);
  // And the page keeps it nowhere but its own state.
  assert.match(SHEET, /var message by remember \{ mutableStateOf\(""\) \}/);
  assert.doesNotMatch(SHEET, /SharedPreferences|rememberSaveable|DataStore/);
});

test('an MCP client may send only under a grant of its own, signed only with its switch on', () => {
  const standing = /internal val MCP_DELEGATED_VERBS = listOf\(([\s\S]*?)\)/.exec(FLEET)?.[1] ?? '';
  assert.ok(standing.includes('"start"'), 'MCP_DELEGATED_VERBS was not read');
  assert.doesNotMatch(standing, /"send"/);
  assert.deepEqual(JSON.parse(`[${/internal val MCP_SEND_VERBS = listOf\(([^)]*)\)/.exec(FLEET)?.[1] ?? ''}]`), [...MCP_OWN_GRANT_VERBS]);
  const at = FLEET.indexOf('suspend fun allowMcp(days: Int, members: List<String> = emptyList(), send: Boolean = false)');
  assert.ok(at >= 0, 'allowMcp takes whether to sign the send grant, off unless said');
  const allow = FLEET.slice(at, FLEET.indexOf('data class Spawning', at));
  const first = allow.indexOf('delegation(MCP_DELEGATED_VERBS');
  const gate = allow.indexOf('if (!send || !allowed.ok) return@runCatching allowed');
  const second = allow.indexOf('delegation(MCP_SEND_VERBS');
  assert.ok(first >= 0 && gate > first && second > gate, 'the send grant is signed only past its own guard');
  // Off until turned on, each time the page opens, and passed as it stands.
  assert.match(YOU, /var sendToo by remember \{ mutableStateOf\(false\) \}/);
  assert.match(YOU, /\.heightIn\(min = 48\.dp\)\s*\.toggleable\(value = sendToo, enabled = !busy, role = Role\.Switch, onValueChange = \{ sendToo = it \}\)/);
  assert.match(YOU, /Text\(SendWords\.GRANT, [\s\S]*?Hint\(SendWords\.GRANT_HINT\)/);
  assert.match(YOU, /\.allowMcp\(days, chosen\.toList\(\), sendToo\)/);
  // Its row in the list says what it is.
  assert.match(YOU, /d\.verbs == MCP_SEND_VERBS -> SendWords\.GRANT_NAME/);
});
