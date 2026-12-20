// The session screen: the one state the product exists for, on a page.
//
// docs/plan.md Phase 2 asks for three things and this pins each: the state
// vocabulary owned in exactly one place, the pane read through `peek` and
// watched on a schedule that ENDS, and Remote Control front and centre
// whenever there is no published prompt. A grep, not a run; the Swift is
// compiled by CI's iOS job. Android joins with its own pull request.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';

const SCREEN = readFileSync(new URL('../apps/ios/Fleetwright/SessionView.swift', import.meta.url), 'utf8');

test('the state vocabulary is owned on the model, in one place', () => {
  const swift = iosSources();
  assert.match(swift, /var stateSentence: String \{/);
  // Every sentence is a fact the frame carries. "At its prompt" and not
  // "finished": a session between two steps looks exactly the same.
  for (const words of ['Waiting for you', 'At its prompt', 'Quiet for', 'Working', 'Ended', 'Stopped']) {
    assert.ok(swift.includes(`"${words}`), `the vocabulary lost: ${words}`);
  }
  assert.doesNotMatch(swift, /"Stuck"|"Broken"/, 'a word the frame does not support');
  // Nor "Finished": a crash and a success share the status "ended", so the
  // kinder word is a claim the frame does not support either.
  assert.doesNotMatch(swift, /return "Finished"/, 'an ended session is called finished again');
  // Defined once: the page reads it and does not re-derive it.
  assert.equal((swift.match(/var stateSentence: String/g) || []).length, 1);
  assert.match(SCREEN, /session\.stateSentence/);
});

test('the pane is read through peek, shown unwrapped, and watched on a schedule that ends', () => {
  assert.match(SCREEN, /fleet\.peek\(session\.name[,)]/);
  // Monospaced, sideways, never reflowed: a wrapped pane is a different picture.
  assert.match(SCREEN, /ScrollView\(\.horizontal[\s\S]{0,400}\.fleetType\(\.labelMono\)[\s\S]{0,200}fixedSize\(horizontal: true, vertical: false\)/);
  // Ten looks three seconds apart, nine ten seconds apart, and then a button.
  assert.match(SCREEN, /static let quickLooks = 10/);
  assert.match(SCREEN, /static let quickInterval: Duration = \.seconds\(3\)/);
  assert.match(SCREEN, /static let slowLooks = 9/);
  assert.match(SCREEN, /static let slowInterval: Duration = \.seconds\(10\)/);
  assert.match(SCREEN, /watchEnded = true/);
  assert.match(SCREEN, /Button\("Look again"\)/);
  // Leaving the page is enough to stop asking the host: `.task` cancels.
  assert.match(SCREEN, /\.task\(id: watchGeneration\)/);
  // A blank pane is said in words, in the same words Android's Peek uses.
  assert.match(SCREEN, /Nothing is on \\\(session\.label\)'s screen right now\./);
});

test('the page reads its screen first, and the reply is the last thing, at the bottom edge', () => {
  // The order in the source is the order a person sees: the sentence, the
  // screen, the page's own actions, and then the dock, where the question
  // and Remote Control are. The question used to come before the screen it
  // was asking about, so a person answered before they had read.
  const sentence = SCREEN.indexOf('session.stateSentence');
  const pane = SCREEN.indexOf('"On its screen"');
  const actions = SCREEN.indexOf('"Output"');
  const rc = SCREEN.indexOf('Continue in Remote Control');
  assert.ok(sentence > 0 && sentence < pane && pane < actions && actions < rc, 'the page is out of order');
  // No heading over the question or the actions: the page has one subject.
  assert.ok(!SCREEN.includes('"It is asking"') && !SCREEN.includes('"Actions"'), 'a heading the page dropped is back');
  // RC only when there is no prompt: the `else if` that reaches it is the
  // prompt branch's own.
  assert.match(SCREEN, /\} else if session\.isRunning, let url = session\.rcUrl/);
});

test('the row is the way in, and the page tells the list when it changed something', () => {
  const list = readFileSync(new URL('../apps/ios/Fleetwright/FleetView.swift', import.meta.url), 'utf8');
  // A row, and the title of a card that is asking, open the page by saying
  // which session; one destination pushes it and tells the list of a change.
  assert.match(list, /state: rowState\(session\), rest: rowRest\(session\),\s*action: \{ opened = session \}\)/);
  assert.match(list, /open: \{ opened = session \}/);
  assert.match(list, /\.navigationDestination\(item: \$opened\) \{ session in\s*SessionView\(fleet: fleet, initial: session, [^\n]*\n\s*onChange: \{ await refresh\(keepStatus: true\) \}\)/);
  // The page's own actions go through one place that reloads the session
  // and tells the list, so a Stop moves the sentence and the row alike.
  assert.match(SCREEN, /await reload\(\)\s*await onChange\(\)/);
});

test('a row in a list draws one chevron, on iOS', () => {
  // THE FIRST PICTURES OF THESE SCREENS ON A PHONE showed "› ›" on every
  // session. A List gives a NavigationLink in one of its rows a disclosure
  // chevron of its own, beside the one the row draws, and no test or build
  // can see that: only a device can. So the rule is held here: a row is a
  // button, and the session's page is pushed from the one destination.
  const rows = readFileSync(new URL('../apps/ios/Fleetwright/Rows.swift', import.meta.url), 'utf8')
    .replace(/\/\/[^\n]*/g, '');
  assert.ok(!rows.includes('NavigationLink'), 'a row wraps itself in a link again, and a List will add a second chevron');
  assert.equal((rows.match(/Image\(systemName: "chevron\.right"\)/g) ?? []).length, 1);
  const list = readFileSync(new URL('../apps/ios/Fleetwright/FleetView.swift', import.meta.url), 'utf8')
    .replace(/\/\/[^\n]*/g, '');
  assert.equal((list.match(/\bSessionView\(/g) ?? []).length, 1, 'a second way to push the session\u2019s page, which a List row would give its own chevron');
});

test('the dock\u2019s button reads as a button, in the same colours on both phones', () => {
  // The other thing the pictures showed: "Resume" in the body ink on a
  // surface 1.13:1 from the page, which read as a control switched off. The
  // dock's one action is the brand blue with white words, and the pair is
  // measured here so a change to either is a change to a number.
  const hex = (/** @type {string} */ src, /** @type {RegExp} */ re) => {
    const m = src.match(re);
    assert.ok(m, `not found: ${re}`);
    return [m[1], m[2]];
  };
  const lum = (/** @type {string} */ h) => {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (/** @type {string} */ a, /** @type {string} */ b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const swift = readFileSync(new URL('../apps/ios/Fleetwright/Design.swift', import.meta.url), 'utf8');
  const kotlin = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/Design.kt', import.meta.url), 'utf8');
  const pairs = {
    iOS: [hex(swift, /static let accentDeep = adaptive\(dark: 0x(\w{6}), light: 0x(\w{6})\)/), hex(swift, /static let onAccent = adaptive\(dark: 0x(\w{6}), light: 0x(\w{6})\)/)],
    Android: [hex(kotlin, /val accentDeep = Tone\(dark = 0xFF(\w{6}), light = 0xFF(\w{6})\)/), hex(kotlin, /val onAccent = Tone\(dark = 0xFF(\w{6}), light = 0xFF(\w{6})\)/)],
  };
  for (const [phone, [fill, words]] of Object.entries(pairs)) {
    for (const theme of [0, 1]) {
      const r = ratio(fill[theme], words[theme]);
      assert.ok(r >= 4.5, `${phone}: the dock button\u2019s words are ${r.toFixed(2)}:1 on its fill in ${theme ? 'light' : 'dark'}`);
    }
  }
  assert.deepEqual(pairs.iOS, pairs.Android, 'the two phones fill the dock\u2019s button differently');
  // And the button wears them, on each phone.
  // iOS: the page's one filled button (Page.swift, PrimaryButton), which
  // each of the dock's actions wears. There are three, and the dock draws
  // one of them at a time: Send, where a message can be sent to the session
  // (`send`, protocol 34); Remote Control, where it runs and one cannot; and
  // Resume, where it is stopped. Send is the dock's button in exactly the
  // sense this test is about, the thing a thumb is meant to find, so it is
  // held to the measured pair like the other two and not let past it.
  //
  // NAMED, AND COUNTED. Each of the three is found with the style on the
  // line after it, so one of them drawn some other way fails by name; and
  // the page has no fourth, so a new filled button cannot arrive unnoticed.
  const page = readFileSync(new URL('../apps/ios/Fleetwright/Page.swift', import.meta.url), 'utf8');
  assert.match(page, /\.foregroundStyle\(Design\.Palette\.onAccent\)[\s\S]{0,120}\.background\(Design\.Palette\.accentDeep,/);
  const DOCK_ACTIONS = {
    Send: /Button\(sending \? SendWords\.sending : SendWords\.send\) \{ send\(\) \}\n\s*\.buttonStyle\(\.fleetPrimary\)/,
    'Remote Control': /Link\("Continue in Remote Control", destination: link\)\n\s*\.buttonStyle\(\.fleetPrimary\)/,
    Resume: /Button\("Resume"\) \{[^\n]*\}\n\s*\.buttonStyle\(\.fleetPrimary\)/,
  };
  for (const [action, drawn] of Object.entries(DOCK_ACTIONS)) assert.match(SCREEN, drawn, `${action} is not the dock\u2019s filled button on iOS`);
  assert.equal((SCREEN.match(/\.buttonStyle\(\.fleetPrimary\)/g) ?? []).length, Object.keys(DOCK_ACTIONS).length, 'Send, Remote Control and Resume on iOS, and no fourth filled button');
  // ONE AT A TIME. The three are branches of the dock's one if and else: the
  // question first, with no filled button of its own; then the message
  // field, which holds Send; then Remote Control alone; then Resume.
  const dock = SCREEN.slice(SCREEN.indexOf('private var dockContent: some View'), SCREEN.indexOf('private var messageField: some View'));
  const order = ['if let prompt = session.prompt {', '} else if canSend {', '} else if session.isRunning, let url = session.rcUrl, let link = URL(string: url) {', '} else if session.isResumable {'].map((branch) => dock.indexOf(branch));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), 'the dock\u2019s branches are not one chain, in the order the page says');
  assert.doesNotMatch(dock.slice(order[0], order[1]), /fleetPrimary/, 'a filled button beside a question');
  assert.equal(dock.slice(order[1], order[2]).split('messageField').length - 1, 1, 'the message field, with Send in it, is the canSend branch');
  const sheet = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/SessionSheet.kt', import.meta.url), 'utf8');
  // Android: the page's one filled button (Screens.kt, PrimaryButton).
  const screens = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/Screens.kt', import.meta.url), 'utf8');
  assert.match(screens, /containerColor = Design\.Palette\.accentDeep\.now,\s*contentColor = Design\.Palette\.onAccent\.now,/);
  // The same three as on iOS, each by name, and no fourth: Send where a
  // message can be sent, Remote Control where one cannot, Resume when it is
  // stopped. Send is the dock's button here as it is there, and is held to
  // the measured pair the same way.
  const ANDROID_DOCK_ACTIONS = {
    Send: /PrimaryButton\(\s*if \(sending\) SendWords\.SENDING else SendWords\.SEND,/,
    'Remote Control': /PrimaryButton\("Continue in Remote Control"/,
    Resume: /PrimaryButton\("Resume"/,
  };
  for (const [action, drawn] of Object.entries(ANDROID_DOCK_ACTIONS)) assert.match(sheet, drawn, `${action} is not the dock\u2019s filled button on Android`);
  assert.equal((sheet.match(/\bPrimaryButton\(/g) ?? []).length, Object.keys(ANDROID_DOCK_ACTIONS).length, 'Send, Remote Control and Resume on Android, and no fourth filled button');
  // ONE AT A TIME, as on iOS: branches of the dock's one if and else, with
  // no filled button beside a question.
  const chain = ['if (prompt != null) {', '} else if (canSend) {', '} else if (session.isRunning && rcUrl != null) {', '} else if (session.resumable) {'].map((branch) => sheet.indexOf(branch, sheet.indexOf('if (hasDock) {')));
  assert.ok(chain.every((at, i) => at >= 0 && (i === 0 || at > chain[i - 1])), 'the dock\u2019s branches are not one chain on Android, in the order the page says');
  assert.doesNotMatch(sheet.slice(chain[0], chain[1]), /PrimaryButton\(/, 'a filled button beside a question on Android');
  for (const [i, action] of /** @type {const} */ ([[1, 'Send'], [2, 'Remote Control'], [3, 'Resume']])) {
    assert.match(sheet.slice(chain[i], chain[i + 1] ?? sheet.length), ANDROID_DOCK_ACTIONS[action], `${action} is not in its own branch of the dock on Android`);
  }
});

test('the new sentences carry no em dash', () => {
  // The count is pinned by test/antislop.test.js; new copy may not add one.
  for (const s of [
    'Continue in Remote Control',
    'Opens this session in Claude, where you can type to it.',
    'Not running.',
    'Reading the screen…',
    'Live',
    'Updated ',
  ]) {
    assert.ok(SCREEN.includes(s), `lost: ${s}`);
    assert.doesNotMatch(s, /—/);
  }
});

// A TAPPED NOTIFICATION OPENS THE SESSION IT WAS ABOUT, ON iOS: RUN, NOT READ.
// The test that stood here read FleetView.swift for the lines that did it,
// and they read the same on the day a tap from a cold launch landed on the
// list: the name was posted once, before the list existed to hear it. It is
// held now, and proven by drawing the app: TappedNotificationScreenTests
// (the tap first and the screens after, and the other order) and
// NotificationRouteTests, in apps/ios/FleetwrightTests, on the simulator.

// --- Android ------------------------------------------------------------------

import { androidSources } from './helpers/android-sources.js';

const SHEET = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/SessionSheet.kt', import.meta.url), 'utf8');

test('Android owns the same vocabulary on its model, in the same words', () => {
  const kotlin = androidSources();
  assert.match(kotlin, /val stateSentence: String get\(\) \{/);
  assert.equal((kotlin.match(/val stateSentence: String/g) || []).length, 1, 'defined once');
  const swift = iosSources();
  for (const words of ['Waiting for you', 'At its prompt · idle', 'At its prompt', 'Quiet for', 'Working', 'Ended', 'Stopped · can be resumed', 'Stopped']) {
    assert.ok(swift.includes(`"${words}`), `iOS lost: ${words}`);
    assert.ok(kotlin.includes(`"${words}`), `Android lost: ${words}`);
  }
  assert.match(SHEET, /session\.stateSentence/);
});

test('the sheet watches the pane on the same schedule, unwrapped, and stops', () => {
  assert.match(SHEET, /fleet\.peek\(session\.name[,)]/);
  assert.match(SHEET, /QUICK_LOOKS = 10/);
  assert.match(SHEET, /QUICK_INTERVAL_MS = 3_000L/);
  assert.match(SHEET, /SLOW_LOOKS = 9/);
  assert.match(SHEET, /SLOW_INTERVAL_MS = 10_000L/);
  assert.match(SHEET, /watchEnded = true/);
  assert.match(SHEET, /Text\("Look again"\)/);
  // softWrap = false is the whole of the never-reflow rule on Android.
  assert.match(SHEET, /fontFamily = FontFamily\.Monospace,\s*softWrap = false/);
  assert.match(SHEET, /horizontalScroll\(rememberScrollState\(\)\)/);
  // Dismissing cancels: the schedule is an effect keyed on the generation.
  assert.match(SHEET, /LaunchedEffect\(watchGeneration, session\.isRunning\)/);
});

test('both phones put the same things in the same order, and say the same sentences', () => {
  const sentence = SHEET.indexOf('session.stateSentence');
  const pane = SHEET.indexOf('"On its screen"');
  const actions = SHEET.indexOf('"Output"');
  const rc = SHEET.indexOf('Continue in Remote Control');
  assert.ok(sentence > 0 && sentence < pane && pane < actions && actions < rc, 'the page is out of order');
  assert.ok(!SHEET.includes('"It is asking"') && !SHEET.includes('"Actions"'), 'a heading the page dropped is back');
  for (const s of [
    'Continue in Remote Control',
    'Opens this session in Claude, where you can type to it.',
    'Not running.',
    'Reading the screen…',
    'Live',
    'Updated ',
    'Look again',
    "'s screen right now.",
  ]) {
    assert.ok(SCREEN.includes(s), `iOS lost: ${s}`);
    assert.ok(SHEET.includes(s), `Android lost: ${s}`);
  }
});

test('the card title is the way in on Android too, and the sheet tells the list', () => {
  const main = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/MainActivity.kt', import.meta.url), 'utf8');
  assert.match(main, /\.heightIn\(min = 48\.dp\)\s*\.clickable\(role = Role\.Button, onClick = onInspect\)/, 'a 48dp target, and a button to TalkBack');
  assert.match(main, /onInspect = \{ inspecting = session \}/);
  assert.match(main, /SessionSheet\([\s\S]{0,300}onChanged = \{ refresh\(keepStatus = true\) \}/);
  assert.match(SHEET, /reload\(\)\s*onChanged\(\)/);
});

test('a tapped notification opens the session it was about, on Android too', () => {
  const main = readFileSync(new URL('../apps/android/app/src/main/java/network/thetech/fleetwright/MainActivity.kt', import.meta.url), 'utf8');
  // Keyed on the list as well as the name, because refresh() is asynchronous
  // and the sheet opens from the fresh list; once per tap, so a later refresh
  // does not reopen a sheet somebody closed.
  assert.match(main, /LaunchedEffect\(notifiedSession, sessions\) \{\s*if \(notifiedSession != null && notifiedSession != openedFor\)/);
  assert.match(main, /sessions\.firstOrNull \{ it\.name == notifiedSession \}\?\.let \{\s*inspecting = it\s*openedFor = notifiedSession/);
});
