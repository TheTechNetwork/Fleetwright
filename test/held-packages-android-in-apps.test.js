// The packages apt keeps back, on the Android phone: said under the system
// updates, and upgraded only after the person has seen exactly what that does.
//
//   node --test test/held-packages-android-in-apps.test.js
//
// On rpi-7550 the page said one package could be upgraded and Apply system
// upgrade never installed it, because apt keeps back a package whose new
// version adds or removes others (C-5). The host now names them and the plan
// for upgrading them (`waiting.system.held`, `heldPlan`), and runs it only for
// the plan a person confirmed. A read of the Kotlin, like every *-in-apps
// test: it compiles only in CI. What the decoding and the words do with real
// JSON is run by HeldPackagesTest.kt; what is pinned here is what a person
// meets: the line, a button only where the action exists (C-2), the
// confirmation's lists and its red, and what the yes sends.

import test from 'node:test';
import assert from 'node:assert/strict';

import { androidSources } from './helpers/android-sources.js';

const APP = androidSources();
const PAGE = APP.slice(APP.indexOf('private fun MachinePage('), APP.indexOf('private fun AddMachineSheet('));

test('Android says what Apply system upgrade leaves, in the spec’s words, and nothing where the host could not tell', () => {
  assert.ok(APP.includes('"Held back: $names. Apply system upgrade leaves it, because upgrading it adds or removes other packages."'));
  assert.ok(APP.includes('"Held back: $names. Apply system upgrade leaves them, because upgrading them adds or removes other packages."'));
  // Null and empty both draw nothing: never a line saying none are held.
  assert.match(APP, /fun line\(held: List<Fleet\.HeldPackage>\?\): String\? \{\s*if \(held\.isNullOrEmpty\(\)\) return null/);
  // The button the line names is the one on this page.
  assert.match(PAGE, /QuietButton\("Apply system upgrade", enabled = !busy, onClick = \{ run \{ it\.upgrade\(hostId, apply = true\) \} \}\)/);
  // Under it, where somebody who may upgrade is looking.
  const apply = PAGE.indexOf('QuietButton("Apply system upgrade"');
  assert.ok(PAGE.indexOf('HeldWords.line(held)?.let { Hint(it) }') > apply, 'the held line sits under Apply system upgrade');
});

test('Android offers Upgrade held packages… only with a plan to confirm, on a machine that takes upgrades, for somebody who may', () => {
  assert.ok(APP.includes('const val BUTTON = "Upgrade held packages…"'));
  // Not on a machine that says system upgrades are not done from your fleet
  // there (a Mac, platform.systemUpgrades "unavailable"): the coordinator
  // refuses the upgrade unsent (test/mac-box-android-in-apps.test.js).
  assert.match(PAGE, /if \(plan != null && h\.grantUpgrades == true && !h\.systemUpgradesUnavailable && actsOnBox\) \{\s*QuietButton\(HeldWords\.BUTTON, enabled = !busy, onClick = \{\s*heldSaid = null\s*confirmingHeld = plan/);
  // A Check answers the line and the plan afresh, null included, so a host
  // that stopped being able to tell takes the button away.
  assert.match(PAGE, /r\.waiting\?\.let \{ w ->[\s\S]{0,200}?held = w\.held\s*heldPlan = w\.heldPlan/);
});

test('Android’s confirmation lists the plan under Upgrades, Installs and Removes, and Upgrade is red only when something goes', () => {
  for (const [name, words] of [['TITLE', 'Upgrade held packages?'], ['UPGRADES', 'Upgrades'], ['INSTALLS', 'Installs'], ['REMOVES', 'Removes'], ['CONFIRM', 'Upgrade'], ['CANCEL', 'Cancel']]) {
    assert.ok(APP.includes(`const val ${name} = "${words}"`), `${name} is "${words}"`);
  }
  const confirm = APP.slice(APP.indexOf('fun HeldConfirmPage('), APP.indexOf('private fun HeldStepText('));
  assert.match(confirm, /FullScreen\(title = HeldWords\.TITLE, onDismiss = onDismiss\)/);
  assert.match(confirm, /SectionHead\(HeldWords\.UPGRADES\)\s*plan\.upgrade\.forEach \{ HeldStepText\(HeldWords\.upgradeLine\(it\)\) \}/);
  assert.match(confirm, /SectionHead\(HeldWords\.INSTALLS\)\s*plan\.install\.forEach \{ HeldStepText\(it\.name\) \}/);
  assert.match(confirm, /SectionHead\(HeldWords\.REMOVES\)\s*plan\.remove\.forEach \{ HeldStepText\(it\.name\) \}/);
  assert.match(confirm, /QuietButton\(HeldWords\.CONFIRM, enabled = !busy, destructive = plan\.remove\.isNotEmpty\(\), onClick = onConfirm\)/);
  // Cancel sends nothing: it is the page's dismiss, and that only closes it.
  assert.match(confirm, /QuietButton\(HeldWords\.CANCEL, onClick = onDismiss\)/);
  assert.match(PAGE, /onDismiss = \{\s*confirmingHeld = null\s*heldSaid = null\s*\}/);
});

test('Android’s yes sends upgrade with held, the id of the plan shown, and a changed plan is asked about again', () => {
  // The wire: `held` beside `apply`, never instead of asking which.
  assert.match(APP, /suspend fun upgrade\(host: String, apply: Boolean = false, held: String\? = null\): Reply =\s*intent\(\s*"upgrade",\s*buildMap \{\s*if \(apply\) put\("apply", "yes"\)\s*if \(!held\.isNullOrBlank\(\)\) put\("held", held\)/);
  const send = PAGE.slice(PAGE.indexOf('fun upgradeHeld(plan: Fleet.HeldPlan)'), PAGE.indexOf('fun addLabel()'));
  assert.ok(send.includes('fleet.upgrade(hostId, held = plan.id)'), 'the confirmed plan’s id is what is sent');
  assert.match(PAGE, /onConfirm = \{ upgradeHeld\(plan\) \}/);
  // A refusal carrying a different plan keeps the confirmation open on that
  // plan, under the host's sentence; never a yes carried over to it.
  assert.match(send, /val now = if \(r\.ok\) null else \(r\.heldPlan \?: r\.waiting\?\.heldPlan\)\s*if \(now != null && now\.id != plan\.id\) \{\s*heldPlan = now\s*heldSaid = r\.text\.said\(\)\.ifEmpty \{ null \}\s*confirmingHeld = now/);
  assert.match(APP, /said\?\.let \{ Hint\(it, color = Design\.Palette\.attention\.now\) \}/);
  // The reply that carries it is read where the reply is.
  assert.ok(APP.includes('heldPlan = parseHeldPlan(json.optJSONObject("heldPlan")),'));
});
