// Both phones end a person's own runner early, and say so in the same words.
//
//   node --test test/end-runner-in-apps.test.js
//
// A read of the sources, not a run, like runners-from-phone-in-apps.test.js:
// the Swift and the Kotlin compile only in CI. What a compile cannot check is
// that the two phones offer the control to the same people, ask the same
// question, call the same two ways in the same order, and never claim the
// machine has ended when GitHub was only asked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { REPO_RE } from '../src/fleet/protocol/intents.js';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const IOS_WORDS = read('apps/ios/Fleetwright/EndRunner.swift');
const ANDROID_WORDS = read('apps/android/app/src/main/java/network/thetech/fleetwright/EndRunner.kt');
const PHONES = /** @type {const} */ ([['iOS', iosSources()], ['Android', androidSources()]]);

/** Every string literal in a source, with Swift's \(x) and Kotlin's $x as one placeholder. */
function sentences(/** @type {string} */ src) {
  const out = new Set();
  for (const [, s] of src.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
    out.add(s.replace(/\\\((\w+)\)/g, '{}').replace(/\$\{?(\w+)\}?/g, '{}'));
  }
  return out;
}

test('the control and every sentence about it are the same on both phones', () => {
  // One app on two phones (docs/app-parity.md): a person who changes phones
  // reads the same question and the same answers.
  for (const words of [
    'End it now',
    'Ending…',
    'End {} now',
    'Ending {}',
    'End {} now?',
    'The machine is destroyed, every session on it ends, and anything on it you have not collected is lost.',
    'Asked GitHub to cancel this machine. It goes within about a minute, then leaves Machines.',
    "GitHub says this machine's run is no longer running. It leaves Machines once the fleet sees it go.",
    'Your fleet would not end this machine.',
    'Your fleet did not name a run on GitHub, so nothing was cancelled.',
  ]) {
    assert.ok(sentences(IOS_WORDS).has(words), `iOS lost: ${words}`);
    assert.ok(sentences(ANDROID_WORDS).has(words), `Android lost: ${words}`);
  }
});

test('the question names what is lost before anything is ended', () => {
  // A runner's disk goes with it: the confirmation's whole job is to say so,
  // and the button on the page only opens it.
  for (const [name, src] of [['iOS', IOS_WORDS], ['Android', ANDROID_WORDS]]) {
    for (const loss of ['destroyed', 'every session on it ends', 'is lost']) {
      assert.ok(src.includes(loss), `${name}'s question does not say ${loss}`);
    }
  }
  assert.match(IOS_WORDS, /confirmationDialog\([^)]*title\(hostId\)[\s\S]*?role: \.destructive\)\s*\{\s*Task \{ await end\(\) \}/,
    'iOS ends the runner without asking first');
  assert.match(ANDROID_WORDS, /AlertDialog\([\s\S]*?LOSS[\s\S]*?asking = false; end\(\)/,
    'Android ends the runner without asking first');
});

test('it is offered only on a runner of the person signed in, still enrolled', () => {
  // C-2: a permanent machine is removed, a hypervisor's machine ends from its
  // pool page, somebody else's runner is refused by the coordinator, and a
  // revoked one is already gone. None of them is offered this.
  for (const [name, src] of [['iOS', IOS_WORDS], ['Android', ANDROID_WORDS]]) {
    const rule = src.slice(src.search(/fun offered\(|func offered\(/));
    assert.ok(rule.length > 0, `${name} has no rule for when it is offered`);
    assert.match(rule.slice(0, 700), /"gha-"/, `${name} offers it on a machine that is not a runner`);
    assert.match(rule.slice(0, 700), /ephemeral/, `${name} offers it on a permanent machine`);
    assert.match(rule.slice(0, 700), /[Rr]evoked/, `${name} offers it on a revoked machine`);
    assert.match(rule.slice(0, 700), /owner[\s\S]*signedInAs/, `${name} offers it on somebody else's runner`);
  }
  // And the page asks that rule before drawing the control.
  assert.match(iosSources(), /if EndRunnerWords\.offered\([^)]*\) \{\s*EndRunnerControl\(/, 'iOS draws End it now without asking whose runner it is');
  assert.match(androidSources(), /if \(EndRunnerWords\.offered\([^)]*\)\) \{\s*EndRunnerControl\(/, 'Android draws End it now without asking whose runner it is');
});

test('both phones ask the fleet which run, then GitHub, then fall back to the fleet', () => {
  // The two ways a runner is STARTED, in the same order: this phone's own
  // GitHub sign-in first, and the fleet placing the verb on a box when there
  // is none here or the coordinator is too old for the route (404).
  for (const [name, src] of PHONES) {
    const body = src.slice(src.search(/fun endRunner\(|func endRunner\(/));
    assert.ok(body.length > 0, `${name} cannot end a runner`);
    const head = body.slice(0, 1200);
    const signedIn = head.indexOf('signedIn');
    const cancel = head.indexOf('"/api/runners/cancel"');
    const tooOld = head.indexOf('404');
    const fleet = head.indexOf('"endrunner"');
    assert.ok(signedIn >= 0 && cancel > signedIn, `${name} asks the coordinator without its own GitHub sign-in`);
    assert.ok(tooOld > cancel, `${name} does not fall through on a coordinator without the route`);
    assert.ok(fleet > tooOld, `${name} does not send endrunner through the fleet`);
    assert.match(head, /"runner"/, `${name} does not name the runner it ends`);
    assert.match(src, /actions\/runs\/[^"]*\/cancel"/, `${name} does not ask GitHub to cancel the run`);
  }
});

test('a coordinator answer is checked before it goes in a GitHub URL', () => {
  // The repository in the coordinator's own shape and the run as digits, so
  // an answer can only ever name a run to cancel, never a path.
  for (const [name, src] of [['iOS', IOS_WORDS], ['Android', ANDROID_WORDS]]) {
    assert.ok(src.replaceAll('\\\\', '\\').includes(REPO_RE.source.replaceAll('\\/', '/')), `${name} checks a repository by another rule than intents.js`);
    assert.ok(src.includes('^[0-9]{1,20}$'), `${name} does not check the run is digits`);
  }
});

test('a cancel GitHub took is said as asked, never as ended', () => {
  // C-5: 202 is GitHub agreeing to cancel; the machine leaves the fleet when
  // it has stopped, and the list drops it then. 409 is a run that is no
  // longer running, which is not a failure.
  for (const [name, src] of PHONES) {
    const cancel = src.slice(src.search(/fun cancelRunner\(|func cancelRunner\(/));
    const answers = cancel.slice(0, 2000);
    assert.match(answers, /202[\s\S]*?(ok: )?true, (text: )?EndRunnerWords\.(asked|ASKED)/, `${name} does not say asked on 202`);
    assert.match(answers, /409[\s\S]*?(ok: )?true, (text: )?EndRunnerWords\.(notRunning|NOT_RUNNING)/, `${name} calls an ended run a failure`);
  }
  for (const [name, src] of [['iOS', IOS_WORDS], ['Android', ANDROID_WORDS]]) {
    const asked = [...sentences(src)].find((s) => s.startsWith('Asked GitHub to cancel'));
    assert.ok(asked, `${name} has no sentence for a cancel GitHub took`);
    assert.doesNotMatch(asked, /\bended\b|\bstopped\b|\bgone\b/i, `${name} claims the runner ended: ${asked}`);
  }
});
