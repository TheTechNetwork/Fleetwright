// What both phones say, offer and sign for sessions that start sessions
// (protocol 26, docs/session-trees.md, ENGINES-BC 2.7 and 2.10).
//
//   node --test test/session-trees-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI, and each phone's own test (SessionTreesTests.swift, SessionTreesTest.kt)
// runs the words and the grant. What this holds:
//
//   1. THE SAME WORDS ON BOTH PHONES, every sentence a person reads about it,
//      and none of the two the signed engines made untrue.
//   2. THE SAME CHOICES, AND THE FLEET'S: a day or a week, 5, 20 or 50 a day,
//      three deep, start, peek and stop, from src/fleet/protocol/spawn.js. A
//      phone that offered 100 a day would sign a grant every machine refuses.
//   3. THE SAME SIGNED BYTES: the grant's `spawn` with the same keys on both
//      phones, signed into the delegation a machine checks, beside the start
//      that carries its tree.
//   4. THE SAME PLACES, AND A TOGGLE THAT DOES SOMETHING: Other sessions after
//      Permissions, the machine's setting after Engines, the Organization row
//      under Routing, "Started by" on a session's page, a session's grant
//      named before anything else under Delegations; and every sender of New
//      session's start forwards what the sheet asked, so the toggle can never
//      again be drawn and then dropped on the way to the fleet.
//
// An interpolation is read as `{}` whatever it names, so renaming a variable
// changes nothing here and changing a sentence does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import {
  SPAWN_DAYS_CHOICES,
  SPAWN_MAX_DEPTH,
  SPAWN_PER_DAY_CHOICES,
  SPAWN_PROTOCOL,
  SPAWN_VERBS,
  spawnShape,
} from '../src/fleet/protocol/spawn.js';

const IOS = iosSources();
const ANDROID = androidSources();
const IOS_DIR = 'apps/ios/Fleetwright/';
const ANDROID_DIR = 'apps/android/app/src/main/java/network/thetech/fleetwright/';
const ios = (/** @type {string} */ f) => readFileSync(IOS_DIR + f, 'utf8');
const android = (/** @type {string} */ f) => readFileSync(ANDROID_DIR + f, 'utf8');

/**
 * Every string literal in a source, with each interpolation (`\(…)` in Swift,
 * `${…}` and `$name` in Kotlin) read as `{}`.
 * @param {string} src
 */
function literals(src) {
  /** @type {Set<string>} */
  const out = new Set();
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '"' || src[i - 1] === '\\') continue;
    let text = '';
    let j = i + 1;
    while (j < src.length && src[j] !== '"' && src[j] !== '\n') {
      const open = src.startsWith('\\(', j) ? ['(', ')'] : src.startsWith('${', j) ? ['{', '}'] : null;
      if (open) {
        let depth = 1;
        j += 2;
        while (j < src.length && depth > 0) {
          if (src[j] === open[0]) depth += 1;
          else if (src[j] === open[1]) depth -= 1;
          else if (src[j] === '"') {
            // A string inside the interpolation: walked over whole.
            j += 1;
            while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
          }
          j += 1;
        }
        text += '{}';
        continue;
      }
      const bare = /^\$[A-Za-z_]\w*/.exec(src.slice(j, j + 64));
      if (bare) {
        text += '{}';
        j += bare[0].length;
        continue;
      }
      if (src[j] === '\\') {
        text += src[j + 1] ?? '';
        j += 2;
        continue;
      }
      text += src[j];
      j += 1;
    }
    out.add(text);
    i = j;
  }
  return out;
}

const SAID = /** @type {const} */ ([['iOS', literals(IOS)], ['Android', literals(ANDROID)]]);

// The words as decided (ENGINES-BC 2.7 and 2.10, and the coordinator's
// rulings after the B2 security review), `{}` where the phone puts a name.
const WORDS = [
  // U1-U4: New session's section, its toggle, and its two choices.
  'Other sessions',
  'Let it start sessions',
  'For', 'A day', 'A week',
  'At most', '{} a day',
  // U5, U5m: what it lets the session do, and as whom.
  'It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as you, on your sign-ins, until the grant runs out or you revoke it under You › Delegations.',
  'It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as {}, on {}’s sign-ins, until the grant runs out or you revoke it under You › Delegations.',
  // U6.
  'They bypass permission prompts, as this one does.',
  'They ask before acting, with permission prompts on.',
  // U7c (set and unset share the sentence; the unset words fill it) and U7b,
  // which replaced U7 and the first U7b once the grant signed the engines.
  'Sessions it starts run on what admins set for them now, and keep to it if that changes: {}.',
  'Claude Code with the model it picks',
  'On {}, only those its admins also allow.',
  // Cannot tell, in place of the toggle.
  'What sessions it starts would run on could not be read, so it cannot start sessions now.',
  // U8a-U8e. U9 says where a key is listed, which each phone's own test holds
  // to test/helpers/key-listing-words.js (test/you-github-*-in-apps.test.js).
  '{} runs sessions without a container, so they cannot start others.',
  '{} is too old for its sessions to start others. Update fleetwright on it.',
  '{} has not said whether its sessions can start others.',
  'Only a Claude Code session can start other sessions.',
  'No machine this could land on lets its sessions start others.',
  // U10, U11: a grant's row.
  'A session starting sessions',
  '{} a day, {} deep',
  '{} · {}',
  // U12.
  'Started by {} on {}.',
  // U13/M1, U14, U14b, U15 and its helper, U16, U17.
  'Sessions started by sessions',
  'Sessions started by sessions run on {}. A change applies to leave given after it.',
  'No admin has set this, so sessions started by sessions run on Claude Code with the model it picks.',
  'A machine’s admins may set their own on the machine’s page, and it wins on that machine.',
  'Engines, in order',
  'Written as a member’s engines are: claude-code, codex or opencode, each with its model after =, joined by commas.',
  'Save',
  'Use the default',
  'An admin sets this.',
  'Your fleet did not answer. It may need an update.',
  // M2-M5.
  'Sessions started by sessions that land on this machine run only on {}, as its admins set.',
  'Not set on this machine, so the fleet’s setting applies.',
  'This machine has not said what sessions started by sessions run on here.',
  'Use the fleet’s setting',
];

// What the contract said before the grant signed the engines, and is no
// longer true: an admin's later change does not reach a grant already signed,
// and a machine with its own setting runs only what both allow.
const RETIRED = [
  // And, ruled after the signed engines: the fleet's sentence now says when
  // a change applies, and a machine's that it narrows.
  'Sessions started by sessions run on {}.',
  'Sessions started by sessions that land on this machine run on {}, as its admins set.',
  'They run on {}, as an admin set.',
  'They run on Claude Code with the model it picks, until an admin sets otherwise.',
  'On {} they run on {}, as its admins set; on other machines, as the fleet sets.',
];

test('both phones say every sentence about sessions that start sessions in the same words', () => {
  for (const words of WORDS) {
    for (const [name, said] of SAID) assert.ok(said.has(words), `${name} does not say "${words}"`);
  }
  for (const words of RETIRED) {
    for (const [name, said] of SAID) assert.ok(!said.has(words), `${name} still says "${words}", which the signed engines made untrue`);
  }
});

test('both phones offer the fleet’s choices, and ask for the deepest tree it allows', () => {
  /** The numbers in the list after `marker`, Swift's `[…]` or Kotlin's `listOf(…)`. */
  const numbers = (/** @type {string} */ src, /** @type {string} */ marker) => {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, `${marker} is gone`);
    const m = /[[(]([\d,\s]*)[\])]/.exec(src.slice(at));
    return String(m?.[1]).split(',').map((n) => Number(n.trim()));
  };
  const one = (/** @type {string} */ src, /** @type {RegExp} */ re, /** @type {string} */ what) => {
    const m = re.exec(src);
    assert.ok(m, what);
    return Number(m[1]);
  };
  const S = ios('SessionTrees.swift');
  const K = android('SessionTrees.kt');
  assert.deepEqual(numbers(S, 'static let perDayChoices'), [...SPAWN_PER_DAY_CHOICES]);
  assert.deepEqual(numbers(K, 'val PER_DAY_CHOICES'), [...SPAWN_PER_DAY_CHOICES]);
  assert.deepEqual(numbers(S, 'static let daysChoices'), [...SPAWN_DAYS_CHOICES]);
  assert.deepEqual(numbers(K, 'val DAYS_CHOICES'), [...SPAWN_DAYS_CHOICES]);
  // A day, and 20, chosen first: the contract's defaults.
  assert.equal(one(S, /static let perDayDefault = (\d+)/, 'iOS has no default count'), 20);
  assert.equal(one(K, /const val PER_DAY_DEFAULT = (\d+)/, 'Android has no default count'), 20);
  assert.equal(one(S, /static let daysDefault = (\d+)/, 'iOS has no default length'), SPAWN_DAYS_CHOICES[0]);
  assert.equal(one(K, /const val DAYS_DEFAULT = (\d+)/, 'Android has no default length'), SPAWN_DAYS_CHOICES[0]);
  assert.equal(one(S, /static let maxDepth = (\d+)/, 'iOS asks for no depth'), SPAWN_MAX_DEPTH);
  assert.equal(one(K, /const val MAX_DEPTH = (\d+)/, 'Android asks for no depth'), SPAWN_MAX_DEPTH);
  assert.equal(one(S, /static let spawnProtocol = (\d+)/, 'iOS names no protocol'), SPAWN_PROTOCOL);
  assert.equal(one(K, /const val SPAWN_PROTOCOL = (\d+)/, 'Android names no protocol'), SPAWN_PROTOCOL);
  const verbs = (/** @type {string} */ src, /** @type {string} */ marker) =>
    [...String(/[[(]([^\])]*)[\])]/.exec(src.slice(src.indexOf(marker)))?.[1]).matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(verbs(S, 'static let verbs'), [...SPAWN_VERBS]);
  assert.deepEqual(verbs(K, 'val VERBS'), [...SPAWN_VERBS]);
});

test('both phones sign the same spawn object into the grant, beside a start that carries its tree', () => {
  // THE KEYS OF `spawn`, as the grant signs them: the ones in the shared
  // fixture's grant for a session's sessions, which spawnShape takes whole
  // (it refuses a spawn with a key more or less). Canonical JSON sorts them,
  // so the same set is the same bytes on both phones, and the phones'
  // intent-signing tests build that fixture's bytes.
  const fixture = JSON.parse(readFileSync('test/fixtures/parity/intent-signing.json', 'utf8'));
  const signed = fixture.delegations.find((/** @type {any} */ d) => d.grant.spawn)?.grant.spawn;
  assert.ok(signed && spawnShape(signed), 'the fixture has no grant for a session’s sessions that the fleet takes');
  const KEYS = Object.keys(signed).sort();
  const iSpawn = /var spawn: \[String: Any\] \{\s*\[([^\]]*)\]/.exec(ios('SessionTrees.swift'));
  const aSpawn = /val spawn: Map<String, Any> get\(\) = mapOf\(([^\n]*)\)\n/.exec(android('SessionTrees.kt'));
  assert.ok(iSpawn && aSpawn, 'a phone builds no spawn object');
  assert.deepEqual([...iSpawn[1].matchAll(/"(\w+)":/g)].map((m) => m[1]).sort(), KEYS, 'iOS signs other keys in spawn');
  assert.deepEqual([...aSpawn[1].matchAll(/"(\w+)" to/g)].map((m) => m[1]).sort(), KEYS, 'Android signs other keys in spawn');
  // The depth asked for is the deepest the fleet allows, on both.
  assert.match(iSpawn[1], /"depth": SessionTrees\.maxDepth/);
  assert.match(aSpawn[1], /"depth" to MAX_DEPTH/);

  // The grant: the tree's verbs, any machine, no parameter signed, the
  // member it runs as or none, and `spawn`, signed with the rest.
  assert.match(ios('DeviceSigning.swift'), /delegation\(verbs: SessionTrees\.verbs, hosts: \["\*"\], match: \[:\], lifetime: ask\.lifetime,\s*members: ask\.members, spawn: ask\.spawn\)/);
  assert.match(android('DeviceSigning.kt'), /delegation\(SessionTrees\.VERBS, listOf\("\*"\), emptyMap\(\), ask\.lifetimeMs, ask\.members, ask\.spawn\)/);
  assert.match(ios('DeviceSigning.swift'), /if let spawn \{ grant\["spawn"\] = spawn \}\s*return grant/, 'iOS leaves spawn out of what it signs');
  assert.match(android('DeviceSigning.kt'), /return if \(spawn == null\) fields else fields \+ \("spawn" to spawn\)/, 'Android leaves spawn out of what it signs');

  // The start carries the tree, and the grant goes beside it whether the
  // phone signed the start for a machine or the fleet places it.
  assert.match(IOS, /if let spawn \{ params\["tree"\] = spawn\.tree \}/);
  assert.match(ANDROID, /if \(spawn != null\) put\("tree", spawn\.tree\)/);
  assert.match(IOS, /return try await intent\("start", params: params, host: host, numeric: Checkpoints\.numeric, spawn: spawn\)/);
  assert.match(ANDROID, /host = host,\s*spawn = spawn,\s*\)/);
  assert.match(IOS, /if let spawnGrant \{ body\["delegation"\] = \[spawnGrant\] \}/);
  assert.match(IOS, /if let spawnGrant \{ delegations\.append\(spawnGrant\) \}/);
  assert.match(ANDROID, /if \(spawnGrant != null\) body\.put\("delegation", JSONArray\(\)\.put\(spawnGrant\)\)/);
  assert.match(ANDROID, /if \(spawnGrant != null\) delegations\.put\(spawnGrant\)/);
  // And a start whose grant this phone cannot sign is not sent with a tree.
  assert.match(IOS, /guard spawnGrant != nil else \{ return Reply\(ok: false, text: SessionTrees\.notListed/);
  assert.match(ANDROID, /\?: return@withContext Reply\(false, SessionTreesWords\.NOT_LISTED/);
  // Nor held for a replay that would drop the grant and keep the tree.
  assert.match(IOS, /extra\.isEmpty,\s*spawnGrant == nil,/);
  assert.match(ANDROID, /isDeliveryFailure\(e\) && spawnGrant == null\)/);
});

test('every sender of New session’s start forwards what the sheet asked, so the toggle is never a dead control', () => {
  // iOS: every start sent from a StartRequest passes its spawn on.
  const iCalls = [...IOS.matchAll(/\.start\(\s*name: nil,[\s\S]*?\n\s*\)/g)].map((m) => m[0]).filter((c) => /request\.\w+/.test(c));
  assert.ok(iCalls.length >= 2, `iOS sends a StartRequest from ${iCalls.length} places; New session and a member's page both do`);
  for (const call of iCalls) assert.match(call, /spawn: request\.spawn,/, `iOS drops what New session asked: ${call.split('\n')[0]}`);
  assert.match(ios('FleetView.swift'), /spawn: request\.spawn,/, 'the Sessions tab does not forward it');
  assert.match(ios('OrgView.swift'), /spawn: request\.spawn,/, 'a member’s page does not forward it');
  // Android: every start sent from a StartRequest the same.
  const aCalls = [...ANDROID.matchAll(/fleet\.start\(\n[\s\S]*?\n\s*\)/g)].map((m) => m[0]).filter((c) => /request\.\w+/.test(c));
  assert.ok(aCalls.length >= 1, 'Android sends no StartRequest');
  for (const call of aCalls) assert.match(call, /spawn = request\.spawn,/, 'Android drops what New session asked');
  // And the sheet hands it up only while it is offered and on.
  assert.match(ios('StartSheet.swift'), /spawn: spawnOn && signs && spawnOffer == \.drawn && platform == nil/);
  assert.match(android('StartSheet.kt'), /spawn = spawning\?\.takeIf \{ spawnOn && signs && spawnOffer == SessionTrees\.Offer\.Drawn && platform\.isEmpty\(\) \}/);
});

test('both phones put each part in the same place', () => {
  const after = (/** @type {string} */ src, /** @type {string} */ first, /** @type {string} */ then, /** @type {string} */ what) => {
    const a = src.indexOf(first);
    const b = src.indexOf(then, a);
    assert.ok(a >= 0 && b > a, what);
  };
  // Other sessions, after Permissions on New session.
  after(ios('StartSheet.swift'), 'SectionHead("Permissions")', 'SessionTreesStartSection(', 'iOS puts Other sessions elsewhere than after Permissions');
  after(android('StartSheet.kt'), 'SectionHead("Permissions")', 'SessionTreesStartSection(', 'Android puts Other sessions elsewhere than after Permissions');
  // The machine's own setting, after its Engines section, only where its
  // sessions may start others (C-2).
  after(ios('HostView.swift'), 'enginesSection\n', 'sessionTreesSection\n', 'iOS puts the machine’s setting elsewhere than after Engines');
  assert.match(ios('HostView.swift'), /if let health, health\.startsSessions == true \{\s*SessionTreesMachineSection\(/);
  after(android('MachinesScreen.kt'), 'MachineEngines(', 'SessionTreesMachineSection(', 'Android puts the machine’s setting elsewhere than after Engines');
  assert.match(android('MachinesScreen.kt'), /if \(h\.startsSessions == true\) \{\s*SessionTreesMachineSection\(/);
  // The fleet's setting, a row under Routing, drawn only for a fleet that answers it.
  after(ios('OrgView.swift'), 'NavigationLink("Routing")', 'NavigationLink(SessionTrees.title)', 'iOS puts the Organization row elsewhere than under Routing');
  assert.match(ios('OrgView.swift'), /if spawningAnswered \{\s*NavigationLink\(SessionTrees\.title\)/);
  after(android('OrgScreen.kt'), 'OpenRow("Routing")', 'OpenRow(SessionTreesWords.TITLE)', 'Android puts the Organization row elsewhere than under Routing');
  assert.match(android('OrgScreen.kt'), /if \(spawningAnswered\) \{\s*RowHairline\(\)\s*OpenRow\(SessionTreesWords\.TITLE\)/);
  // "Started by" on a session's page.
  assert.match(ios('SessionView.swift'), /SessionTrees\.startedBy\(session\.treeParent\)/);
  assert.match(android('SessionSheet.kt'), /SessionTreesWords\.startedBy\(session\.treeParent\)/);
  // A session's grant named first under Delegations: it covers three verbs
  // and would otherwise read as "Sent in your name".
  assert.match(ios('DelegationsView.swift'), /static func what\(_ d: Fleet\.Delegation\) -> String \{\s*if d\.spawn != nil \{ return SessionTrees\.delegationName \}/);
  assert.match(android('YouScreen.kt'), /internal fun describeDelegation\(d: Fleet\.Delegation\): String = when \{\s*d\.spawn != null -> SessionTreesWords\.DELEGATION_NAME/);
});
