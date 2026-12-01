// WHAT THE PROXMOX VE PAGE KEEPS FOR THE NEXT RUN, on Android: the options,
// with what a cluster's page asks for laid over them rather than in their
// place, and the node's address. Asked for: "the proxmox page doesn't store
// its settings everytime I rerun I need to reconfigure things". The Kotlin
// compiles only in CI, so it is read here as text, like the other
// *-in-apps tests. docs/proxmox.md, "From the phone".
//
//   node --test test/pve-remembered-android-in-apps.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const A = 'apps/android/app/src/main/java/network/thetech/fleetwright';
const SHEET = read(`${A}/ProxmoxSheet.kt`);
const MACHINES = read(`${A}/MachinesScreen.kt`);

test('Android: a cluster’s page lays what it asks for over the remembered options, not in their place', () => {
  // Every button there (the firewall, its own machine, the edge router, and
  // either made again) opened the page with options that replaced the
  // remembered ones, and the run and the next save used them: storage,
  // bridge, labs, systems, channel, lifetime, groups and grants all reset.
  assert.doesNotMatch(SHEET, /mutableStateOf\(startOptions \?: ProxmoxOptions\.load/);
  assert.match(SHEET, /val remembered = ProxmoxOptions\.load\(known\.getString\("options", null\)\)\s*mutableStateOf\(startOptions\?\.over\(remembered\) \?: remembered\)/);
  // What is laid starts from the remembered options, and changes only the
  // firewall when asked on and the machine or router a button asked for.
  const over = /fun over\(remembered: ProxmoxOptions\): ProxmoxOptions \{([\s\S]*?)\n {4}\}/.exec(SHEET)?.[1] ?? '';
  assert.match(over, /var o = remembered/);
  assert.match(over, /if \(firewall\) o = o\.copy\(firewall = true\)/);
  assert.match(over, /holderAgain\?\.let \{ again -> o = o\.copy\(holder = holder, holderAgain = again\.takeIf \{ it \}\) \}/);
  assert.match(over, /edgeAgain\?\.let \{ again ->\s*o = o\.copy\(edge = edge, edgeAgain = again\.takeIf \{ it \}\)\s*if \(again\) o = o\.copy\(edgeBlock = edgeBlock, edgePair = edgePair\)/);
  // Made again, the router is made as it is: its blocking and pair come from
  // the start whole, false included, never from what was remembered.
  assert.doesNotMatch(over, /edgeBlock = edgeBlock \|\||edgePair = edgePair \|\||if \(edgeBlock\)|if \(edgePair\)/);
  assert.doesNotMatch(over, /storage|bridge|labs|systems|channel|expireDays|groups|machine/, 'only what a button asks for is laid');
  // Making its own machine or the edge router says so beside the plain
  // Boolean whose default could not be told from not asked.
  assert.match(MACHINES, /proxmoxOwn == "make" -> ProxmoxOptions\(holder = true, holderAgain = false\)/);
  assert.match(MACHINES, /proxmoxEdge == "make" -> ProxmoxOptions\(edge = true, edgeAgain = false\)/);
  // Made again is for this run alone, as before.
  const saved = /fun saved\(\)[\s\S]*?toString\(\)/.exec(SHEET)?.[0] ?? '';
  assert.ok(saved && !/holderAgain|edgeAgain/.test(saved), 'a run made again is not kept for the next');
});

test('Android: the node’s address is remembered beside the options, and one passed in wins', () => {
  // Read when the page opens, unless a cluster's page or Add a hypervisor
  // passed one; written when the field changes to something not blank.
  assert.match(SHEET, /var node by rememberSaveable \{ mutableStateOf\(startNode\.ifBlank \{ known\.getString\("node", null\) \?: "" \}\) \}/);
  assert.match(SHEET, /if \(it\.isNotBlank\(\)\) known\.edit\(\)\.putString\("node", it\.trim\(\)\)\.apply\(\)/);
  // The password never is.
  assert.doesNotMatch(SHEET, /putString\("password"|putString\("[^"]*", password/);
});
