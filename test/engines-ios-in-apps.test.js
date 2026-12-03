// Round A of engines on the phones (docs/engines.md, protocol 25): the image
// decides which engines a machine runs, the machine narrows it, and a person
// with no member runs any engine on a sign-in or key of their own.
//
//   node --test test/engines-ios-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI, where MachineEnginesTests.swift and EngineSignInTests.swift run what
// this cannot. What this holds, on every pull request:
//
//   1. THE SAME WORDS ON BOTH PHONES. The machine page's Session image and
//      Engines section and New session's Engine row say the contract's
//      sentences, word for word. This is the one place the two phones are
//      held to each other for round A.
//   2. A CONTROL ONLY WHERE IT DOES SOMETHING (C-2): the image with engines,
//      the machine's own switch, the two images with engines, Start toward a
//      machine that would refuse the engine, and Sign in on a machine for a
//      person with no member.
//   3. NOTHING UNKNOWN SAID AS KNOWN (C-5): a machine that cannot tell which
//      engines it runs is Unknown on every row, never Claude Code alone.
//   4. WHAT IS SENT IS WHAT THE FLEET TAKES: `start.engines` in a member
//      list's own form and never beside `member`; `boxengines` with both
//      lists; an own sign-in with no `member`.
//
// ANDROID JOINS (1) WHEN IT HAS THESE WORDS. Its half is built in its own
// pull request, beside this one, and until its sources say "Browser and
// engines" its half is reported as skipped, with that reason, rather than
// failing every build in between. Once it says that, its half runs like iOS's: a word lost or
// changed on either phone fails here. Remove the gate when both are merged.
//
// Identifiers are matched as `\w+` wherever the rule does not depend on one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import { API_PROVIDERS, ENGINES_PARAM_RE, decodeEngines } from '../src/fleet/protocol/engines.js';

const IOS = iosSources();
const ANDROID = androidSources();

/** `assert.match`, saying which rule went and not the megabytes it went from. @param {string} src @param {RegExp} re @param {string} what */
const has = (src, re, what) => assert.ok(re.test(src), `${what}\n  looked for ${re}`);
/** A string as a regex that matches it and nothing else. @param {string} s */
const lit = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A sentence with its moving parts as `{}`, as a regex for one phone: Swift writes one `\(name)` or `\(call(name))`, Kotlin `$name` or `${call(name)}`. @param {string} template @param {'iOS'|'Android'} phone */
const sentence = (template, phone) =>
  new RegExp(`"${template.split('{}').map(lit).join(phone === 'iOS' ? '\\\\\\((?:[^()"]|\\([^()"]*\\))*\\)' : '\\$(?:\\{[^}"]*\\}|\\w+)')}"`);

/** What both phones say for round A, as whole string literals; `{}` is a moving part. */
const WORDS = [
  // The machine page's Session image, one segment each.
  'No browser', 'Browser', 'Engines', 'Browser and engines',
  // The Engines section: its heading is "Engines" above, and each row's state.
  'Runs here', 'Not in this image', 'Use the image with engines', 'Turned off on this machine', 'Needs sessions in a container', 'Unknown',
  // New session's Engine row, for a session of your own.
  'Engine', 'This machine has not said which engines it runs.', '{} does not run {}.',
  'Written github-copilot/<model>, OpenCode runs on your Copilot token. Written openrouter/<model> or vercel/<model>, it runs on your API key and is billed by the token.',
  'OpenCode needs a model.', 'A model’s name has no spaces, commas or equals signs.',
];

/** Whether Android has round A's words yet (see the header). */
const androidHasRoundA = ANDROID.includes('"Browser and engines"');

for (const [name, src, skip] of /** @type {const} */ ([['iOS', IOS, false], ['Android', ANDROID, !androidHasRoundA && 'Android’s half of round A is in its own pull request']])) {
  test(`${name}: the machine page and New session say round A’s words, word for word`, { skip }, () => {
    for (const words of WORDS) has(src, sentence(words, name), `${name} does not say: ${words}`);
    // The provider rows are named as the fleet names them.
    for (const provider of Object.values(API_PROVIDERS)) assert.ok(src.includes(`"${provider.says}"`), `${name} does not name ${provider.says}`);
  });
}

test('iOS: each Session image segment sends the variant it names, and the two with engines go only to a machine that speaks 25 (C-2)', () => {
  for (const [variant, says] of [['minimal', 'No browser'], ['browser', 'Browser'], ['engines', 'Engines'], ['browser-engines', 'Browser and engines']]) {
    has(IOS, new RegExp(`\\w+\\(variant: "${variant}", says: "${says}"\\)`), `iOS calls ${variant} something else, or sends another variant for “${says}”`);
  }
  // Four on 25, the first two on an older machine, which refuses the others.
  has(IOS, /\w+\?\.reportsEngineSettings == true \? (\w+) : Array\(\1\.prefix\(2\)\)/, 'iOS offers the images with engines to a machine too old to take them');
  has(IOS, /var reportsEngineSettings: Bool \{ \(`protocol` \?\? 0\) >= \w+ \}/, 'iOS does not read whether a machine speaks 25 from the protocol it reports');
  has(IOS, /let enginesProtocol = 25\n/, 'iOS waits for another protocol than 25 for engines of your own');
  // The picker is drawn from that list, and an image that is none of the
  // four is said, not rounded to one of them.
  has(IOS, /Picker\("Image", selection: Binding\([\s\S]{0,200}?\)\) \{\s*ForEach\(\w+\(health\)\) \{ (\w+) in\s*Text\(\1\.says\)\.tag\(\1\.variant\)/, 'iOS draws the image picker from another list');
  has(IOS, /if now\.pinned == true \|\| \w+\(now\.variant\) == nil \{/, 'iOS rounds a custom image to one of the four');
});

test('iOS: Use the image with engines is offered once, only to somebody who may act, on a machine whose image can be switched (C-2)', () => {
  // The machine page's own rule for the picker, and an image without engines.
  has(IOS, /guard mayActOnBox, health\?\.sandboxUnavailable != true, let now = sandbox, now\.pinned != true else \{ return nil \}\s*return \w+\(now\.variant\)/, 'iOS offers the image with engines where the picker is not');
  has(IOS, /case "minimal": return "engines"\s*case "browser": return "browser-engines"\s*default: return nil/, 'iOS switches to an image with engines that drops what the machine has, or from one it cannot');
  // Drawn once, under the first row it would fix, as on Android.
  has(IOS, /let (\w+) = rows\.first\(where: \\\.offersImage\)\?\.id\s*ForEach\(rows\) \{ row in[\s\S]{0,300}?if row\.id == \1, let (\w+) = enginesImage \{\s*Button\(\w+\.useImage\) \{ useImage\(\2\) \}/, 'iOS draws Use the image with engines where no row needs it, or more than once');
  has(IOS, /row\.says = \w+\.notInImage\s*row\.offersImage = imageSwitch/, 'iOS ties the image with engines to another state than Not in this image');
});

test('iOS: the machine’s own switch is drawn for whoever may act, in a published image, and sends both lists (C-2)', () => {
  has(IOS, /let switches = mayAct && image != nil\n/, 'iOS draws a switch for somebody who may not act, or on a custom image where it does nothing');
  has(IOS, /if let on = row\.switchedOn \{\s*Toggle\(/, 'iOS draws a switch on a row that has none');
  has(IOS, /intent\("boxengines", params: \["engines": \w+\.joined\(separator: ","\), "providers": \w+\.joined\(separator: ","\)\],\s*host: host\)/, 'iOS sends the machine’s own setting without both lists, or to no machine');
  // The answer lands on the page that asked.
  has(IOS, /if reply\.enginesOff != nil \|\| reply\.apiProvidersOff != nil \{\s*health = health\?\.\w+\(enginesOff: reply\.enginesOff, apiProvidersOff: reply\.apiProvidersOff\)/, 'iOS leaves the switch where it was until the next health');
});

test('iOS: a machine that cannot tell which engines it runs is Unknown on every row, and its summary does not call it Claude Code (C-5)', () => {
  has(IOS, /guard let runs = health\.engines else \{\s*return engineIds\.map \{[^\n]*says: \w+\.unknown\) \}\s*\+ apiProviders\.map \{[^\n]*says: \w+\.unknown\) \}/, 'iOS says something other than Unknown for a machine that cannot tell');
  // The "Runs:" line reads no report as Claude Code alone, which is right for
  // a machine older than 25 and wrong for one that sent null.
  has(IOS, /if health\?\.reportsEngineSettings != true \{\s*if let runs = machineRunsLine\(health\) \{/, 'iOS says “Runs: Claude Code” for a machine that speaks 25');
  has(IOS, /var ownEngines: \[String\]\? \{ reportsEngineSettings \? engines : nil \}/, 'iOS reads an older machine’s engines as ones it starts a session of your own on');
  has(IOS, /var enginesImage: \[String\]\? = nil\n[\s\S]{0,400}?var enginesOff: \[String\]\? = nil\n\s*var apiProvidersOff: \[String\]\? = nil\n/, 'iOS does not read what a machine’s image has and what it turned off');
});

test('iOS: New session signs your own engine into the start, never beside a member, and offers no Start toward a machine that would refuse it', () => {
  // The form a member's list travels in, which the fleet decodes.
  has(IOS, /if engine == engineDefault \{ return nil \}\s*let (\w+) = [^\n]*\n\s*return \1\.isEmpty \? engine : "\\\(engine\)=\\\(\1\)"/, 'iOS sends your own engine in another form');
  // Not sent as it stands: OpenCode with no model, or a model that would read
  // as a second engine or as nothing.
  has(IOS, /if engine == "opencode", (\w+)\.isEmpty \{ return "OpenCode needs a model\." \}\s*if \1\.contains\(where: \{ \$0 == "," \|\| \$0 == "=" \|\| \$0\.isWhitespace \}\) \{ return \w+ \}/, 'iOS sends OpenCode with no model, or a model the fleet would read as something else');
  for (const line of ['codex', 'codex=model-a', 'opencode=openrouter/model-a']) {
    assert.ok(ENGINES_PARAM_RE.test(line) && decodeEngines(line).ok, `the fleet does not take ${line}`);
  }
  // Signed as a parameter, and only when no member is.
  has(IOS, /if let member, !member\.isEmpty \{ params\["member"\] = member \}\n(?:\s*\/\/[^\n]*\n)*\s*else if let engines, !engines\.isEmpty \{ params\["engines"\] = engines \}/, 'iOS can send engines beside a member');
  has(IOS, /engines: asksEngine \? \w+\.line\(engine: \w+, model: \w+\) : nil\n/, 'iOS sends engines from a row it did not ask');
  has(IOS, /chosenMember\.isEmpty && chosenPlatform == nil && !offeredHosts\.isEmpty/, 'iOS asks a member’s session, or a new machine’s, which engine');
  has(IOS, /engines: request\.engines,\s*member: request\.member\n/, 'iOS drops your engine between the sheet and the start');
  // Start: not drawn toward a machine that does not run it, not pressable
  // for one that cannot be sent as it stands.
  has(IOS, /if !asksEngine \|\| ownOffer\.notRun == nil \{\s*Button \{ start\(\) \}[^\n]*\n\s*\.buttonStyle\(\.fleetPrimary\)\s*\.disabled\(!settings\.configured \|\| !ownStartable\)/, 'iOS offers Start toward a machine that would refuse the engine');
  has(IOS, /private var ownStartable: Bool \{ !asksEngine \|\| ownProblem == nil \}/, 'iOS offers Start for an engine it cannot send');
  // Offered where a machine said it runs it for a session of your own: one
  // below 25 runs none but Claude Code for one, and one that has not said
  // is offered Claude Code alone (C-5).
  has(IOS, /engine == engineDefault \|\| \(host\.health\?\.ownEngines \?\? \[\]\)\.contains\(engine\)/, 'iOS offers your own engine on a machine below 25');
  has(IOS, /if unsaid \{ return Offer\(unsaid: true\) \}\s*let (\w+) = engineIds\.filter \{ id in hosts\.contains \{ said\(\$0\) != nil && runs\(\$0, id\) \} \}/, 'iOS offers an engine no machine here runs, or one where none has said');
  has(IOS, /if let machine, !runs\(machine, out\.sent\) \{\s*out\.notRun = notRun\(machine\.hostId, engineName\(out\.sent\)\)/, 'iOS does not say which machine does not run the engine picked');
});

test('iOS: a person with no member is offered every engine’s row and signs in as themselves, with no member, on a machine that speaks 25 (C-2)', () => {
  has(IOS, /guard let engines else \{ return engineVaultItems \}/, 'iOS offers a person with no member fewer than every engine’s row');
  has(IOS, /var noMember: Bool \{ member == nil && contents\?\.custody != nil && contents\?\.custody\?\.member == nil \}/, 'iOS reads a vault that has not said as one with no member');
  has(IOS, /var signsInAs: String\? \{ member\?\.id \?\? contents\?\.custody\?\.member \?\? \(noMember \? "" : nil\) \}/, 'iOS gives a person with no member nobody to sign in as');
  has(IOS, /if member\.isEmpty \{\s*return try await intent\("enginesignin", params: \["engine": engine, "action": action, "reply": reply\],\s*host: host, idempotencyKey: id\)/, 'iOS names a member in your own sign-in');
  has(IOS, /static let protocolForYourself = enginesProtocol\n/, 'iOS offers your own sign-in to a machine older than 25');
  has(IOS, /let needed = yourOwn \? protocolForYourself : protocolNeeded/, 'iOS holds your own sign-in to the protocol a member’s needs');
  has(IOS, /member: memberName, yourOwn: member\.isEmpty\)/, 'iOS does not tell where it is offered that the sign-in is your own');
});
