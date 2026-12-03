// What both phones say before the first time a person signs Codex or OpenCode
// in, or keeps an API key for one, on that phone (DECISIONS 7,
// docs/engines.md), and where each keeps the mark that it was said.
//
//   node --test test/engine-first-use-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI, and each phone's own test (EngineFirstUseTests.swift,
// EngineFirstUseTest.kt) runs the store. What this holds:
//
//   1. THE SAME WORDS ON BOTH PHONES. The title, every sentence for each of
//      the three audiences, and the two buttons. Each sentence was checked
//      against the fleet's docs when it was decided, so a phone that drifts
//      from it says something nobody checked.
//   2. THE MARK STAYS ON THE PHONE. "Once on each phone" is a promise to the
//      person, so iOS keeps it in the Keychain for this device only, and
//      Android in a file under noBackupFilesDir and not in the
//      SharedPreferences Android 12 may move to a new phone.
//
// An interpolation is read as `{}` whatever it names, so renaming a variable
// changes nothing here and changing a sentence does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';

const IOS = iosSources();
const ANDROID = androidSources();

/**
 * Every string literal in a source, with each interpolation (`\(…)` in Swift,
 * `${…}` in Kotlin, nested brackets and all) read as `{}`.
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
      const open = src.startsWith('\\(', j) ? ['(', ')', 2] : src.startsWith('${', j) ? ['{', '}', 2] : null;
      if (open) {
        let depth = 1;
        j += open[2];
        while (j < src.length && depth > 0) {
          if (src[j] === open[0]) depth += 1;
          else if (src[j] === open[1]) depth -= 1;
          j += 1;
        }
        text += '{}';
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

// The words as decided (DECISIONS, Round C), `{}` where the phone puts a name.
const WORDS = [
  // The title, with the engine's name.
  'Before you sign in {}',
  // Who it is used for: the person's own with no member, their own page
  // with a member of their own, and a member's.
  'It is used for sessions you start as yourself, and never for anybody else’s.',
  'It is used for sessions started as you, by you or by anyone this fleet lets start sessions as you, and never for anybody else’s.',
  'It is used for sessions started as {}, by anyone this fleet lets start sessions as {}, and never for anybody else’s.',
  // Where it is kept.
  'Signed in on a machine, it stays on that machine and is never put in a vault or sent through the fleet.',
  'Pasted, it is saved in your vault, and only machines approved for it are handed it.',
  'Pasted, it is saved in {}’s vault, and only machines approved for it are handed it.',
  // Who can read it.
  'Whoever has root on a machine that holds it can read it.',
  // What a machine that limits where sessions reach opens for it.
  'On a machine that limits where sessions reach, the hosts it needs are opened for your sessions there and nobody else’s.',
  'On a machine that limits where sessions reach, the hosts it needs are opened for sessions that run as you there and nobody else’s.',
  'On a machine that limits where sessions reach, the hosts it needs are opened for {}’s sessions there and nobody else’s.',
  // Codex, and a key.
  'Codex renews it where it runs, and a renewal ends every other copy.',
  'An API key is billed by its provider, and no budget in this fleet counts what it spends.',
  // How it is taken back, by how it was added.
  'Sign out removes it from that machine; signing out at the provider ends it everywhere.',
  'Forget takes it out of the vault, but a machine that has already used it keeps its copy until it is signed out there; signing out at the provider ends it everywhere.',
  'Forget takes it out of the vault, and machines drop their copy the next time they ask the vault; a session already running keeps it until it ends, and revoking the key at its provider ends it everywhere.',
  // The two buttons.
  'Continue',
  'Not now',
];

test('both phones say the same title, sentences and buttons before a first sign-in', () => {
  for (const words of WORDS) {
    for (const [name, said] of SAID) assert.ok(said.has(words), `${name} does not say: ${words}`);
  }
});

test('the controls a sentence names are the ones each phone shows', () => {
  // "Sign out" on a machine's sign-in and "Forget" on a kept item are what
  // the last sentence tells a person to press, so both phones must still
  // show exactly those words.
  for (const [name, said] of SAID) {
    assert.ok(said.has('Sign out'), `${name} has no Sign out for a machine’s sign-in`);
    assert.ok(said.has('Forget'), `${name} has no Forget for a kept item`);
  }
});

test('the mark that it was said stays on this phone', () => {
  // iOS: the Keychain, under its own service, this device only. Never
  // UserDefaults, which an iCloud restore carries to a new phone.
  const service = 'network.thetech.fleetwright.engine-first-use';
  const at = IOS.indexOf(`"${service}"`);
  assert.ok(at >= 0, 'iOS keeps no mark under the engine-first-use service');
  const ios = IOS.slice(at, IOS.indexOf('\n}\n', at));
  assert.match(ios, /kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly/, 'iOS keeps the mark where a backup or another phone can have it');
  assert.doesNotMatch(ios, /kSecAttrSynchronizable|UserDefaults/, 'iOS keeps the mark somewhere that leaves the phone');

  // Android: a file under noBackupFilesDir, every time the mark's folder is
  // named, and never SharedPreferences under that name.
  const named = ANDROID.split('"engine-first-use"').length - 1;
  assert.ok(named > 0, 'Android keeps no mark in an engine-first-use folder');
  assert.equal((ANDROID.match(/noBackupFilesDir,\s*"engine-first-use"/g) ?? []).length, named,
    'Android keeps the mark somewhere other than noBackupFilesDir');
  assert.doesNotMatch(ANDROID, /getSharedPreferences\(\s*"engine-first-use"/, 'Android keeps the mark in SharedPreferences, which a transfer to a new phone may carry');
});
