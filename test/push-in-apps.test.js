// What a person sees of a notification the Android app draws itself.
//
//   node --test test/push-in-apps.test.js
//
// A notification the tray draws is opened and routed by the system: FCM hands
// its `data` to the launcher intent and MainActivity reads it. Once the app
// draws one — every answerable one, and on a phone with a push key every
// sealed one (docs/push-encryption.md) — the tap carries only what
// Messaging.openIntent puts on it, and the words are only what the app wrote.
// The crypto and the category rule are tested where they run, in
// PushCryptoTest.kt and PushCryptoTests.swift; this is the part Kotlin unit
// tests cannot reach, because Intent is a stub there.
//
// And the line both phones show on You when they do not know they can open
// what is sealed to them, a sentence for each reason. When it is shown is
// PushKeyRule.Evidence, held to its cases in those same unit tests; the words
// are here, because both phones have to say the same sentences and only a
// read of both sources can see that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { envelopeFor } from '../src/fleet/push.js';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import { PUSH_WORDS } from './helpers/push-words.js';

const kotlin = (/** @type {string} */ f) =>
  readFileSync(new URL(`../apps/android/app/src/main/java/network/thetech/fleetwright/${f}`, import.meta.url), 'utf8');

test('a tap on a notification the app drew carries every extra MainActivity routes a tap on', () => {
  // The extras MainActivity reads by name: the wire keys a notification's
  // `data` arrives with (`event`, `name`, `hostId`, `kind`). A key read
  // through a constant (XoSetupNotice, PoolNotice) belongs to a notification
  // that builds its own intent, and is not this one's to carry.
  const routed = new Set(
    [...kotlin('MainActivity.kt').matchAll(/(?:getStringExtra|hasExtra)\("([^"]+)"\)/g)].map((m) => m[1]),
  );
  assert.ok(routed.has('event') && routed.has('name'), 'MainActivity no longer routes a session tap by name');

  const messaging = kotlin('Messaging.kt');
  const open = messaging.slice(messaging.indexOf('fun openIntent'), messaging.indexOf('fun answerIntent'));
  const carried = new Set([...open.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
  if (/\bOPEN_KEYS\b/.test(open)) {
    const list = messaging.match(/OPEN_KEYS = listOf\(([^)]*)\)/);
    assert.ok(list, 'openIntent names OPEN_KEYS and there is no list');
    for (const m of list[1].matchAll(/"([^"]+)"/g)) carried.add(m[1]);
  }
  const missing = [...routed].filter((key) => !carried.has(key));
  assert.deepEqual(missing, [], `a tap on a notification the app drew drops ${missing.join(', ')}, so it opens on whatever was last on screen`);
});

test('a seal the phone cannot open says the sentence the coordinator put on the alert', async () => {
  // iOS keeps no copy: the alert already says it, and a failed open leaves
  // it. Android draws the notification itself, so it has the words, and they
  // are the same words.
  const alert = await envelopeFor(
    { pushKey: 'BCGcSbxeM7YEm2bc-9t5Y_N--9Qv-U7FTgxUwCpvbMwYj1Jf0kDo-6zXgjYuSgpp4O1oUtj8rRGAHafuS4mdJtQ' },
    { title: 't', body: 'b' },
  );
  const reveal = kotlin('PushCrypto.kt');
  assert.equal(reveal.match(/FALLBACK_TITLE = "([^"]+)"/)?.[1], alert.title);
  assert.equal(reveal.match(/FALLBACK_BODY = "([^"]+)"/)?.[1], alert.body);
});

test('a phone that does not know it can open its notifications says why on You, in the same words on both', () => {
  // A key sent that the phone could not use, or a seal it could not open, was
  // silent everywhere: the coordinator seals to the key it was sent, delivery
  // succeeds, and every notification is the fallback sentence.
  //
  // A sentence for each kind of doubt, because only the key's has a cause
  // the phone knows and a remedy that works. A seal that did not open may be
  // an extension that ran out of time or a key since replaced, and a launch
  // does not clear it; telling the person to restart had them restart and
  // see the line stay.
  // The result, and for the key the one remedy the phone knows works; the
  // mechanism (which key, which seal) stays off the screen
  // (docs/reviews/copy-2026-11-06.md, 118).
  const key = 'Notifications may arrive without their text. Fleetwright tries again each time it starts.';
  const seal = 'The last notification arrived without its text.';
  const ios = iosSources();
  const android = androidSources();
  // Each sentence on each phone, and for the same kind: one swapped would
  // still pass a check that both phones say both.
  assert.ok(ios.includes(`case .key: return "${key}"`), 'iOS does not say the key sentence for a key doubt');
  assert.ok(ios.includes(`case .seal: return "${seal}"`), 'iOS does not say the seal sentence for a seal doubt');
  assert.ok(android.includes(`Doubt.KEY -> "${key}"`), 'Android does not say the key sentence for a key doubt');
  assert.ok(android.includes(`Doubt.SEAL -> "${seal}"`), 'Android does not say the seal sentence for a seal doubt');
  // Only while the phone is in doubt, and read from what it keeps.
  assert.match(ios, /if let pushDoubt \{\s*Text\(pushDoubtLine\(pushDoubt\)\)/);
  assert.match(ios, /static var doubt: PushKeyRule\.Doubt\? \{[\s\S]{0,80}?return evidence\?\.doubt\n/);
  assert.match(android, /visible = pushDoubt != null,/);
  assert.match(android, /pushDoubt = settings\.pushKeyEvidence\?\.doubt\b/);
});

test('a press iOS could not check as its fleet’s answers nothing, and says so', () => {
  // G15: iOS draws a push’s clear category before anything is opened, so a
  // forged push gets buttons. The press is where it is refused, and a press
  // that quietly did nothing would leave somebody believing they had
  // answered. Said in the words Android says it in, and only on a refusal.
  const ios = iosSources();
  assert.ok(
    ios.includes(`static let unverifiedWords = "${PUSH_WORDS.unverified}"`),
    'iOS does not say the sentence for a press it could not check',
  );
  assert.match(
    ios,
    /case let \.unverified\(name\):[\s\S]{0,600}?LocalNotice\.post\(title: "Fleetwright", body: NotificationAnswers\.unverifiedWords\)\s*opened\(\.session\(name\)\)/,
    'iOS refuses a press without saying so, or without opening the app to answer in',
  );
});

test('a press Android could not check answers nothing, says so in iOS’s words, and both buttons ask for an unlock', () => {
  // G15 on Android: answer buttons only on a notification that opened under
  // the phone's key, and the receiver refuses a press the sealed path did not
  // mark. The refusal is said, in the sentence iOS says, and the session opens.
  const android = androidSources();
  const said = android.match(/const val unverifiedWords =\s*"([^"]+)"/)?.[1];
  assert.equal(said, PUSH_WORDS.unverified, 'Android does not say the sentence for a press it could not check');
  assert.ok(iosSources().includes(`static let unverifiedWords = "${said}"`), 'the two phones say different sentences');
  assert.match(
    android,
    /is NotificationAnswers\.Decision\.Unverified -> \{[\s\S]{0,400}?LocalNotice\.post\(context, PushReveal\.FALLBACK_TITLE, NotificationAnswers\.unverifiedWords\)\s*open\(context, decision\.name\)/,
    'Android refuses a press without saying so, or without opening the app to answer in',
  );

  // AN UNLOCK FIRST, as iOS's `.authenticationRequired`: one of these lets a
  // tool run on somebody's machine, and a locked phone is in anybody's hand.
  // Every answer button is built by answerAction, and answerAction asks.
  const messaging = kotlin('Messaging.kt');
  const answers = [...messaging.matchAll(/\.addAction\(([^\n]*)\)\n/g)].map((m) => m[1]);
  assert.equal(answers.length, 2, 'the answerable notification no longer has exactly two buttons');
  for (const a of answers) assert.match(a, /^answerAction\(context, words\.[ab], NotificationAnswers\.slot[AB],/, `an answer button is built without answerAction: ${a}`);
  const builder = messaging.slice(messaging.indexOf('fun answerAction('), messaging.indexOf('fun answerIntent('));
  assert.match(builder, /NotificationCompat\.Action\.Builder\([\s\S]*?\)\s*\.setAuthenticationRequired\(true\)\s*\.build\(\)/, 'an answer button can be pressed on a locked phone');
});
