// What both phones say, offer and sign for checkpoint commits (protocol 35,
// docs/checkpoints.md).
//
//   node --test test/checkpoint-in-apps.test.js
//
// A read of the sources and of the table the phones run, not a run of the
// phones: the Swift and the Kotlin compile only in CI, where each phone's own
// test (CheckpointTests.swift, CheckpointTest.kt) runs its rules against
// test/fixtures/parity/checkpoint-line.json. What this holds, and what would
// break it:
//
//   1. THE TABLE IS THE FLEET'S RULE. Every branch name in it is taken or
//      refused exactly as CHECKPOINT_BRANCH_RE takes or refuses it, so two
//      phones that pass the table agree with every machine. A phone that
//      took `refs/heads/x` would offer a start the fleet refuses.
//   2. THE SAME CHOICES, INSIDE THE FLEET'S LIMITS: 5, 15, 30 and 60
//      minutes, 15 first, from 35 on. A phone that offered 2 minutes would
//      sign a start every machine refuses.
//   3. THE SAME WORDS ON BOTH PHONES, every sentence a person reads.
//   4. WHAT IS SIGNED COVERS WHAT IS SENT. The grant a phone makes for a
//      start held for a new machine names every checkpoint parameter that
//      start will carry, with the interval as the word a phone holds it as,
//      and a machine takes that grant for the start with the number in it.
//      A phone whose list lacked one would have its start refused when the
//      machine joined, minutes after the person walked away.
//   5. A CONTROL THAT DOES SOMETHING (C-2), NEVER ON A GUESS (C-5): every
//      sender of New session's start forwards what the sheet asked; the
//      section sits after Other sessions; a missing `checkpointOk` is never
//      read as a failed push; and Start is held while checkpoints are on
//      with no branch to go to.
//
// An interpolation is read as `{}` whatever it names, so renaming a variable
// changes nothing here and changing a sentence does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import {
  CHECKPOINT_BRANCH_MAX,
  CHECKPOINT_BRANCH_RE,
  CHECKPOINT_HOST_WHY,
  CHECKPOINT_MINUTES,
  CHECKPOINT_PROTOCOL,
  checkpointProblem,
} from '../src/fleet/protocol/checkpoint.js';
import { delegationGap, intentSigningInput } from '../src/fleet/protocol/intent-signature.js';
import { HELD_START_KEYS } from '../src/fleet/coordinator/core.js';

const IOS = iosSources();
const ANDROID = androidSources();
const IOS_DIR = 'apps/ios/Fleetwright/';
const ANDROID_DIR = 'apps/android/app/src/main/java/network/thetech/fleetwright/';
const ios = (/** @type {string} */ f) => readFileSync(IOS_DIR + f, 'utf8');
const android = (/** @type {string} */ f) => readFileSync(ANDROID_DIR + f, 'utf8');
const TABLE = JSON.parse(readFileSync('test/fixtures/parity/checkpoint-line.json', 'utf8'));
const SIGNING = JSON.parse(readFileSync('test/fixtures/parity/intent-signing.json', 'utf8'));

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

const SAID = /** @type {const} */ ([['iOS', literals(ios('Checkpoints.swift'))], ['Android', literals(android('Checkpoints.kt'))]]);

test('every branch in the phones’ table is taken or refused as the fleet and every machine would', () => {
  assert.ok(TABLE.branches.length > 20, 'the table has too few branches to mean anything');
  const kinds = new Set();
  for (const { typed, problem } of TABLE.branches) {
    const branch = String(typed).trim();
    const taken = branch.length <= CHECKPOINT_BRANCH_MAX && CHECKPOINT_BRANCH_RE.test(branch);
    assert.equal(problem === null, taken, `“${typed}”: the table says ${problem ?? 'usable'}, and the fleet's rule says ${taken ? 'usable' : 'refused'}`);
    // And as a start's parameter: what a phone would send is what the fleet takes.
    if (branch) assert.equal(checkpointProblem({ checkpointBranch: branch }) === null, taken, `“${typed}” as a parameter`);
    // `name-one` is nothing typed, or one of the names never used.
    if (problem !== null) assert.equal(problem === 'name-one', branch === '' || /^(main|master|head|gh-pages)$/i.test(branch), `“${typed}” is ${problem}`);
    kinds.add(problem);
  }
  assert.deepEqual([...kinds].sort((a, b) => String(a).localeCompare(String(b))), ['name-one', 'not-a-name', null], 'the table does not hold all three answers');
});

test('the activity feed has a word for a session whose checkpoints stopped, on both phones', () => {
  // The fleet tells its person once and records it. Without a label the
  // feed's row shows the kind itself, `session.checkpoint-failed`, which is
  // the fallback for an event a phone has never met and not a title. Both
  // tables, because test/reasons-in-apps.test.js holds them equal.
  assert.match(ios('ReasonWords.swift'), /"session\.checkpoint-failed": "Checkpoints not pushed",/);
  assert.match(android('ReasonWords.kt'), /"session\.checkpoint-failed" to "Checkpoints not pushed",/);
});

test('both phones offer the same intervals, inside the fleet’s limits, from protocol 35', () => {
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
  const S = ios('Checkpoints.swift');
  const K = android('Checkpoints.kt');
  const choices = numbers(S, 'static let everyChoices');
  assert.deepEqual(numbers(K, 'val EVERY_CHOICES'), choices, 'the phones offer different intervals');
  assert.deepEqual(choices, [5, 15, 30, 60]);
  for (const n of choices) {
    assert.equal(checkpointProblem({ checkpointBranch: 'cloud-work', checkpointEvery: n }), null, `the fleet refuses ${n} minutes, which a phone offers`);
  }
  assert.equal(one(S, /static let everyDefault = (\d+)/, 'iOS has no first choice'), CHECKPOINT_MINUTES.default);
  assert.equal(one(K, /const val EVERY_DEFAULT = (\d+)/, 'Android has no first choice'), CHECKPOINT_MINUTES.default);
  assert.equal(one(S, /static let since = (\d+)/, 'iOS names no protocol'), CHECKPOINT_PROTOCOL);
  assert.equal(one(K, /const val SINCE = (\d+)/, 'Android names no protocol'), CHECKPOINT_PROTOCOL);
  assert.equal(one(S, /static let branchMax = (\d+)/, 'iOS has no longest branch'), CHECKPOINT_BRANCH_MAX);
  assert.equal(one(K, /const val BRANCH_MAX = (\d+)/, 'Android has no longest branch'), CHECKPOINT_BRANCH_MAX);
  // Each reason a machine may give for not pushing them has its sentence on both.
  for (const why of Object.keys(CHECKPOINT_HOST_WHY)) {
    assert.match(S, new RegExp(`case "${why}": return`), `iOS has no sentence for a machine that says ${why}`);
    assert.match(K, new RegExp(`"${why}" -> `), `Android has no sentence for a machine that says ${why}`);
  }
});

// Every sentence a person reads about checkpoints, `{}` where a phone puts a
// name or a number. The line on a session's page is in the table, which both
// phones run; these are the ones no table reaches.
const WORDS = [
  'Checkpoints',
  'Checkpoint',
  'Off',
  'Every hour',
  'Every {} minutes',
  'Branch',
  'cloud-work',
  'Commits what changed in the session’s checkout and pushes it to this branch on GitHub, and once more when the session is stopped. Never to main or the repository’s default branch. Files that look like credentials are left out.',
  'Name a branch of its own. Not main, master or gh-pages.',
  'That is not a branch name a checkpoint can use. Use letters, digits, dots, dashes, underscores and slashes, starting with a letter or digit.',
  'Allow a public repository',
  'A public repository is refused, and nothing is pushed to one.',
  'Anyone can read what is pushed to a public repository.',
  '{} has no git installed, so it cannot push checkpoints.',
  '{} is a Windows machine, which is given no repository tokens yet, so it cannot push checkpoints.',
  '{} cannot push checkpoints.',
  '{} is too old to push checkpoints. Update fleetwright on it.',
  '{} has not said whether it can push checkpoints.',
  'No machine this could land on can push checkpoints.',
  'A new Windows machine is given no repository tokens yet, so it cannot push checkpoints.',
  'Work since a session’s last checkpoint may be lost when this machine ends. Stop the session first to push one more.',
  // The parts of the line on a session's page.
  ' A public repository is allowed.',
  ' Last pushed {}.',
  'The machine did not say why.',
  'just now',
  '1 minute ago',
  '{} minutes ago',
  '1 hour ago',
  '{} hours ago',
  '{} days ago',
];

test('both phones say every sentence about checkpoints in the same words', () => {
  for (const words of WORDS) {
    for (const [name, said] of SAID) assert.ok(said.has(words), `${name} does not say "${words}"`);
  }
  // And the table's answers are sentences the words above make, so a table
  // nobody's phone could produce does not pass for parity.
  for (const c of TABLE.offers) {
    if (c.offer === 'drawn' || c.offer === 'nothing') continue;
    const shape = String(c.offer).replace(/^(deb132|win11|old-box|quiet)\b/, '{}');
    assert.ok(WORDS.includes(shape), `the table offers "${c.offer}", which is not one of the sentences`);
  }
});

test('the grant a phone makes for a held start covers the start it becomes, checkpoint setting and all', () => {
  // Both phones make the grant over the fields the fleet keeps of a held start.
  const iKeys = [...String(/static let heldStartKeys = \[([^\]]*)\]/.exec(IOS)?.[1]).matchAll(/"(\w+)"/g)].map((m) => m[1]);
  const aKeys = [...String(/internal val HELD_START_KEYS = listOf\(([^)]*)\)/.exec(ANDROID)?.[1]).matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(iKeys, [...HELD_START_KEYS], 'iOS makes a held start’s grant over other fields than the fleet keeps');
  assert.deepEqual(aKeys, [...HELD_START_KEYS], 'Android makes a held start’s grant over other fields than the fleet keeps');
  assert.match(IOS, /let kept = start\.filter \{ Self\.heldStartKeys\.contains\(\$0\.key\) && !\$0\.value\.isEmpty \}/);
  assert.match(ANDROID, /val kept = HELD_START_KEYS\s*\.mapNotNull/);

  // The grant as a phone signs it, in the table both phones' signing tests
  // build byte for byte: the interval is the word "15".
  const held = SIGNING.delegations.find((/** @type {any} */ d) => d.grant.id === 'held-start-0c9d5b1e-ckpt')?.grant;
  assert.ok(held, 'the signing table has no grant for a held start with a checkpoint');
  assert.equal(held.match.checkpointEvery, '15');
  // The start the fleet makes of it carries the number 15, and a machine
  // takes the grant for it.
  const becomes = { actor: held.actor, verb: 'start', params: { task: 'Fix the login.', mode: 'safe', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: 'yes' } };
  assert.equal(delegationGap(held, becomes, 'gha-1', held.issuedAt + 1000), null);
  // And for no other setting: a different branch, an interval nobody
  // signed, or the switch turned on behind the person's back.
  for (const changed of [{ checkpointBranch: 'elsewhere' }, { checkpointEvery: 5 }, { checkpointPublic: 'no' }]) {
    assert.match(String(delegationGap(held, { ...becomes, params: { ...becomes.params, ...changed } }, 'gha-1', held.issuedAt + 1000)), /only with checkpoint\w+ as signed/);
  }
  // A grant made by a phone from before checkpoints names none of them, and
  // does not cover a start that carries one.
  const { checkpointBranch, checkpointEvery, checkpointPublic, ...older } = held.match;
  assert.ok(checkpointBranch && checkpointEvery && checkpointPublic);
  assert.equal(delegationGap({ ...held, match: older }, becomes, 'gha-1', held.issuedAt + 1000), 'it covers start only with the checkpoint setting as signed');

  // A start a phone signs for a machine carries the interval as a number,
  // in the table and in the bytes both phones build from it.
  const signed = SIGNING.cases.find((/** @type {any} */ c) => c.intent.params?.checkpointBranch);
  assert.ok(signed, 'the signing table has no start with a checkpoint');
  assert.equal(signed.intent.params.checkpointEvery, 15);
  assert.equal(intentSigningInput(signed.intent, signed.host), signed.input);
  assert.match(signed.input, /"checkpointEvery":15,/);
  assert.match(IOS, /static let numeric: Set<String> = \["checkpointEvery"\]/);
  assert.match(IOS, /intent\("start", params: params, host: host, numeric: Checkpoints\.numeric, spawn: spawn\)/);
  assert.match(ANDROID, /numeric = if \(checkpoint == null\) emptyMap\(\) else mapOf\(Checkpoints\.EVERY_PARAM to checkpoint\.every\),/);
  // On Android the number is not also sent as a word under the same name.
  assert.match(ANDROID, /if \(checkpoint != null\) putAll\(checkpoint\.params - Checkpoints\.EVERY_PARAM\)/);
});

test('every sender of New session’s start forwards the checkpoint, to a machine there is and to one there is not yet', () => {
  // iOS: every start sent from a StartRequest passes it on.
  const iCalls = [...IOS.matchAll(/\.start\(\s*name: nil,[\s\S]*?\n\s*\)/g)].map((m) => m[0]).filter((c) => /request\.\w+/.test(c));
  assert.ok(iCalls.length >= 2, `iOS sends a StartRequest from ${iCalls.length} places; New session and a member's page both do`);
  for (const call of iCalls) assert.match(call, /checkpoint: request\.checkpoint,/, `iOS drops the checkpoint New session asked for: ${call.split('\n')[0]}`);
  // Android the same.
  const aCalls = [...ANDROID.matchAll(/fleet\.start\(\n[\s\S]*?\n\s*\)/g)].map((m) => m[0]).filter((c) => /request\.\w+/.test(c));
  assert.ok(aCalls.length >= 1, 'Android sends no StartRequest');
  for (const call of aCalls) assert.match(call, /checkpoint = request\.checkpoint,/, 'Android drops the checkpoint New session asked for');
  // And beside a new machine, held with the rest of its start.
  assert.match(ios('FleetView.swift'), /if let checkpoint = request\.checkpoint \{ start\.merge\(checkpoint\.params\) \{ _, new in new \} \}/);
  assert.match(android('MainActivity.kt'), /request\.checkpoint\?\.let \{ putAll\(it\.params\) \}/);
  // The sheet hands it up only while the section is drawn and on, with a
  // branch that can be used; and holds Start while it is on with none.
  assert.match(ios('StartSheet.swift'), /guard checkpointOffer == \.drawn, checkpointEvery > 0, Checkpoints\.branchProblem\(checkpointBranch\) == nil else \{ return nil \}/);
  assert.match(ios('StartSheet.swift'), /\.buttonStyle\(\.fleetPrimary\)[\s\S]{0,400}?\.disabled\(!checkpointStartable\)/);
  assert.match(android('StartSheet.kt'), /val checkpointOn = checkpointOffer == Checkpoints\.Offer\.Drawn && checkpointEvery > 0/);
  assert.match(android('StartSheet.kt'), /val startHeldBy = engineProblem \?: checkpointProblem\n/);
  assert.match(android('StartSheet.kt'), /enabled = settings\.configured && startHeldBy == null,/);
});

test('both phones put each part in the same place, and never read a missing answer as a failed push', () => {
  const after = (/** @type {string} */ src, /** @type {string} */ first, /** @type {string} */ then, /** @type {string} */ what) => {
    const a = src.indexOf(first);
    const b = src.indexOf(then, a);
    assert.ok(a >= 0 && b > a, what);
  };
  // Checkpoints, after Other sessions on New session.
  after(ios('StartSheet.swift'), '                SessionTreesStartSection(', '                CheckpointStartSection(', 'iOS puts Checkpoints elsewhere than after Other sessions');
  after(android('StartSheet.kt'), '        SessionTreesStartSection(', '        CheckpointStartSection(', 'Android puts Checkpoints elsewhere than after Other sessions');
  // Offered from what the fleet said it speaks, which a failed read leaves unknown.
  assert.match(ios('StartSheet.swift'), /fleetSpeaks = try\? await fleet\.speaks\(\)/);
  assert.match(android('StartSheet.kt'), /fleetSpeaks = Fleet\(settings\)\.speaks\(\)\.getOrNull\(\)/);
  // The line on a session's page, under the archive's, in the error colour
  // only for a try that failed, and in words either way.
  after(ios('SessionView.swift'), 'session.archiveLine', 'session.checkpointLine()', 'iOS draws no checkpoint line under the archive’s');
  assert.match(ios('SessionView.swift'), /session\.checkpointOk == false \? Design\.Palette\.bad : Design\.Palette\.inkDim/);
  after(android('SessionSheet.kt'), 'session.archiveLine', 'session.checkpointLine()', 'Android draws no checkpoint line under the archive’s');
  assert.match(android('SessionSheet.kt'), /session\.checkpointOk == false\) Design\.Palette\.bad\.now else Design\.Palette\.inkDim\.now/);
  // A machine or a session that did not say is null, never false (C-5).
  // Swift's optionals decode a missing key as nil; Kotlin's optBoolean
  // reads one as false, so each is asked for first.
  assert.match(ANDROID, /checkpointOk = if \(o\.has\("checkpointOk"\) && !o\.isNull\("checkpointOk"\)\) o\.optBoolean\("checkpointOk"\) else null,/);
  assert.match(ANDROID, /checkpoints = health\?\.takeIf \{ it\.has\("checkpoints"\) && !it\.isNull\("checkpoints"\) \}\?\.optBoolean\("checkpoints"\),/);
  assert.match(IOS, /var checkpointOk: Bool\? = nil/);
  assert.match(IOS, /var checkpoints: Bool\? = nil/);
  // Where a machine is ended, the sentence is added only when a session on
  // it pushes checkpoints.
  assert.match(ios('EndRunner.swift'), /Text\(checkpointing \? "\\\(EndRunnerWords\.loss\) \\\(Checkpoints\.endingLoses\)" : EndRunnerWords\.loss\)/);
  assert.match(android('EndRunner.kt'), /Text\(if \(checkpointing\) "\$\{EndRunnerWords\.LOSS\} \$\{CheckpointWords\.ENDING_LOSES\}" else EndRunnerWords\.LOSS\)/);
});
