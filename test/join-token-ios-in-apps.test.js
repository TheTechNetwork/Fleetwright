// Set up a machine later, as the iPhone draws it: a join token for one new
// machine (docs/auth-and-join.md, "Join tokens").
//
//   node --test test/join-token-ios-in-apps.test.js
//
// What a person sees: the section under Add a machine only where the fleet
// answers the list (C-2), the form whose button waits for a name the fleet
// will take, the warning above what to copy, Copy for the install command and
// for cloud-init, when it stops working, and the waiting ones with Cancel.
// The words are one list with Android's (test/helpers/join-token-words.js),
// which test/join-token-android-in-apps.test.js holds the other phone to.
//
// What the checks answer is JoinTokenTests.swift's, which runs them; this reads
// the words, where each is drawn, and the wire. A read of the Swift, like
// every *-in-apps test: it compiles only in CI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { JOIN_TOKEN_WORDS, JOIN_TOKEN_TEMPLATES, JOIN_TOKEN_HOURS, JOIN_TOKEN_WIRE, bare } from './helpers/join-token-words.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const TOKEN = bare(read('apps/ios/Fleetwright/JoinToken.swift'));
const VIEW = bare(read('apps/ios/Fleetwright/JoinTokenView.swift'));
const ADD = bare(read('apps/ios/Fleetwright/AddMachineView.swift'));
const CLIENT = bare(read('apps/ios/Fleetwright/Fleet.swift'));

/** A Swift string literal's body, as the source writes it. @param {string} s */
const swift = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

test('iOS says every sentence of the list, word for word', () => {
  for (const [name, words] of Object.entries(JOIN_TOKEN_WORDS)) {
    if (['hour', 'day', 'week'].includes(name)) continue;
    assert.ok(TOKEN.includes(`static let ${name} = "${swift(words)}"`), `${name}: "${words}" is not JoinToken.Words.${name}`);
  }
  // The lives, in the words and the hours the coordinator takes.
  const lives = [...TOKEN.matchAll(/Life\(hours: (\d+), words: "([^"]+)"\)/g)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(lives, [[JOIN_TOKEN_HOURS[0], JOIN_TOKEN_WORDS.hour], [JOIN_TOKEN_HOURS[1], JOIN_TOKEN_WORDS.day], [JOIN_TOKEN_HOURS[2], JOIN_TOKEN_WORDS.week]]);
  assert.match(TOKEN, /static let defaultHours = 24\b/);
  // The sentences with a value in them, piece by piece around it.
  assert.ok(TOKEN.includes(`"${swift(JOIN_TOKEN_TEMPLATES.warning[0])}\\(name)${swift(JOIN_TOKEN_TEMPLATES.warning[1])}\\(until)${swift(JOIN_TOKEN_TEMPLATES.warning[2])}"`), 'the warning is not the list’s');
  assert.ok(TOKEN.includes(`"${JOIN_TOKEN_TEMPLATES.until[0]}\\(when)"`));
  assert.ok(TOKEN.includes(`"${JOIN_TOKEN_TEMPLATES.noInstall[0]}\\(token)"`));
  // The coordinator's patterns, character for character.
  assert.ok(TOKEN.includes(`static let tokenPattern = "${swift(JOIN_TOKEN_WIRE.pattern)}"`));
  assert.ok(TOKEN.includes(`static let namePattern = "${swift(JOIN_TOKEN_WIRE.namePattern)}"`));
});

test('Add a machine offers it only where the fleet answers the list, beside the pin, with the waiting ones and Cancel', () => {
  // C-2: nil is "not offered", and the section is drawn only from a list.
  assert.match(ADD, /if let waiting = waitingJoins \{\s*Section \{\s*NavigationLink\(JoinToken\.Words\.open\) \{ JoinTokenView\(settings: settings\) \}/);
  assert.match(CLIENT, /func joinTokens\(\) async throws -> \[WaitingJoin\]\? \{\s*let \(data, status\) = try await exchange\("GET", "\/api\/join-tokens", body: nil\)\s*guard status == 200 else \{ return nil \}/);
  assert.ok(ADD.indexOf('SectionHead("A machine you have")') < ADD.indexOf('SectionHead(JoinToken.Words.section)'), 'not beside the pin');
  assert.ok(ADD.indexOf('SectionHead(JoinToken.Words.section)') < ADD.indexOf('SectionHead("A machine for a while")'));
  // The empty list says so; a waiting one names its machine and its end, and can be cancelled.
  assert.match(ADD, /if waiting\.isEmpty \{\s*Text\(JoinToken\.Words\.noneWaiting\)/);
  assert.match(ADD, /Text\(join\.hostId\)/);
  assert.match(ADD, /Text\(JoinToken\.Words\.until\(Date\(timeIntervalSince1970: join\.expiresAt \/ 1000\)/);
  assert.match(ADD, /Button\(JoinToken\.Words\.cancel, role: \.destructive\) \{ Task \{ await cancelJoin\(join\.id\) \} \}\s*\.buttonStyle\(\.fleetQuiet\)/);
  assert.match(CLIENT, /exchange\("DELETE", "\/api\/join-tokens\/\\\(id\)", body: nil\)/);
  // Listed again on coming back, so a token just made is there.
  assert.match(ADD, /\.onAppear \{ Task \{ await loadJoins\(\) \} \}/);
});

test('the form asks for the name, the life and the account, and offers the button only for what the fleet will take', () => {
  assert.match(VIEW, /TextField\(JoinToken\.Words\.nameLabel, text: \$name, prompt: Text\(JoinToken\.Words\.namePrompt\)\)/);
  assert.match(VIEW, /Picker\(JoinToken\.Words\.lifeLabel, selection: \$hours\) \{\s*ForEach\(JoinToken\.lives\)/);
  // Each field's name is drawn above it, as the pin's account field is.
  for (const label of ['nameLabel', 'lifeLabel', 'accountLabel']) {
    assert.match(VIEW, new RegExp(`Text\\(JoinToken\\.Words\\.${label}\\)\\s*\\.fleetType\\(\\.label\\)\\s*\\.foregroundStyle\\(Design\\.Palette\\.ink\\)\\s*\\.accessibilityHidden\\(true\\)`), label);
  }
  // 44pt for the segmented life (docs/design-system.md, tap targets).
  assert.match(VIEW, /\.pickerStyle\(\.segmented\)\s*\.frame\(minHeight: 44\)/);
  assert.match(VIEW, /TextField\(JoinToken\.Words\.accountLabel, text: \$runAs, prompt: Text\(JoinToken\.Words\.accountPrompt\)\)/);
  assert.match(VIEW, /if let wrong = RunAs\.problem\(runAs\)/, 'the account is not checked as the pin’s is');
  assert.match(VIEW, /Button\(JoinToken\.Words\.make\) \{ Task \{ await make\(\) \} \}\s*\.buttonStyle\(\.fleetPrimary\)\s*\.disabled\(making \|\| !JoinToken\.canMake\(name: name, runAs: runAs\)\)/);
  // What it sends: the name, the hours, and an account only when there is one.
  const fn = /func makeJoinToken\([\s\S]*?\n {4}\}/.exec(CLIENT);
  assert.ok(fn, 'makeJoinToken is gone');
  assert.match(fn[0], /\["hostId": JoinToken\.trimmed\(hostId\), "hours": hours\]/);
  assert.match(fn[0], /if !account\.isEmpty \{ body\["runAs"\] = account \}/);
  assert.match(fn[0], /post\("\/api\/join-tokens", body: body\)/);
});

test('the result leads with the warning, then the command and cloud-init with Copy, and shows nothing it cannot vouch for', () => {
  const result = VIEW.slice(VIEW.indexOf('if let made {'));
  const warning = result.indexOf('JoinToken.Words.warning(name: made.hostId, until: until(made.expiresAt))');
  assert.ok(warning > 0, 'the warning is not drawn');
  assert.ok(warning < result.indexOf('JoinToken.Words.copyInstall'), 'the warning is not above what to copy');
  assert.match(result, /copyable\(label: JoinToken\.Words\.installLabel, text: install, copy: JoinToken\.Words\.copyInstall\)/);
  assert.match(result, /copyable\(label: JoinToken\.Words\.cloudLabel, text: cloud, copy: JoinToken\.Words\.copyCloud\)/);
  assert.match(result, /copyable\(label: nil, text: JoinToken\.Words\.noInstall\(made\.token\), copy: JoinToken\.Words\.copyToken, copying: made\.token\)/);
  assert.match(result, /Text\(JoinToken\.Words\.shownOnce\)/);
  assert.match(VIEW, /UIPasteboard\.general\.string = copying \?\? text/);
  // C-5: a command is shown only once it is checked, and none for an account the reply dropped.
  const fn = /func makeJoinToken\([\s\S]*?\n {4}\}/.exec(CLIENT)?.[0] ?? '';
  assert.match(fn, /let install = dropped \? nil : JoinToken\.checkedInstall\(reply\.install, token: token\)/);
  assert.match(fn, /cloudInit: install == nil \? nil : JoinToken\.cloudInit\(reply: reply\.cloudInit, install: install, token: token\)/);
});
