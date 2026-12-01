// A PROXMOX VE CLUSTER'S OWN MACHINE, as both phones make it: the setup run
// from the phone writes the same pin file and starts the script with the same
// flags a machine of the fleet does (src/fleet/host/pve-setup.js), the
// options carry the same keys, and the cluster's page says the same words.
// The Swift and Kotlin compile only in CI, so what they send is held to the
// JavaScript here, as text. docs/proxmox.md, "A machine of its own".
//
//   node --test test/pve-holder-in-apps.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as pveSetup from '../src/fleet/host/pve-setup.js';
import { PVESETUP_STEPS } from '../src/fleet/protocol/intents.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const A = 'apps/android/app/src/main/java/network/thetech/fleetwright';
const IOS_SSH = read('apps/ios/Fleetwright/ProxmoxSSH.swift');
const ANDROID_SSH = read(`${A}/ProxmoxSsh.kt`);
const IOS_ADD = read('apps/ios/Fleetwright/AddProxmoxView.swift');
const ANDROID_SHEET = read(`${A}/ProxmoxSheet.kt`);
const IOS_THROUGH = read('apps/ios/Fleetwright/ProxmoxThroughMachine.swift');
const ANDROID_THROUGH = read(`${A}/ProxmoxThrough.kt`);
const IOS_PAGE = read('apps/ios/Fleetwright/HypervisorsView.swift');
const ANDROID_PAGE = read(`${A}/HypervisorsScreen.kt`);
const IOS_MANAGE_VIEW = read('apps/ios/Fleetwright/ManageView.swift');
const ANDROID_POOL_PAGE = read(`${A}/PoolPage.kt`);

test('both phones look, ask the node its address, and write the pin file with the box’s commands', () => {
  const swift = (/** @type {string} */ name) => new RegExp(`static let ${name} = "((?:[^"\\\\]|\\\\.)*)"`).exec(IOS_SSH)?.[1].replace(/\\"/g, '"');
  const kotlin = (/** @type {string} */ name) => new RegExp(`const val ${name} = "((?:[^"\\\\]|\\\\.)*)"`).exec(ANDROID_SSH)?.[1].replace(/\\\$/g, '$').replace(/\\"/g, '"');
  assert.equal(swift('holderJoinFile'), pveSetup.HOLDER_JOIN_FILE);
  assert.equal(kotlin('HOLDER_JOIN_FILE'), pveSetup.HOLDER_JOIN_FILE);
  assert.equal(swift('holderFind'), pveSetup.HOLDER_FIND);
  assert.equal(kotlin('HOLDER_FIND'), pveSetup.HOLDER_FIND);
  assert.equal(swift('addressFind'), pveSetup.ADDRESS_FIND);
  assert.equal(kotlin('ADDRESS_FIND'), pveSetup.ADDRESS_FIND);
  // The flags only with the file, and made again only then, as the box.
  assert.ok(IOS_SSH.includes('let holder = holderJoin ? " " + holderJoinFlag + " " + holderJoinFile + (options.holderAgain == true ? " " + holderAgainFlag : "") : ""'));
  assert.ok(ANDROID_SSH.includes('val holder = if (holderJoin) " " + HOLDER_JOIN_FLAG + " " + HOLDER_JOIN_FILE + (if (options.holderAgain == true) " " + HOLDER_AGAIN_FLAG else "") else ""'));
  for (const [s, k] of [['holderJoinFlag', 'HOLDER_JOIN_FLAG'], ['holderAgainFlag', 'HOLDER_AGAIN_FLAG']]) {
    assert.equal(swift(s), kotlin(k));
  }
  assert.equal(swift('holderJoinFlag'), '--holder-join');
  assert.equal(swift('holderAgainFlag'), '--holder-again');
  assert.ok(pveSetup.startCommand('https://f.example', null, { holder: true, holderAgain: true }, true).includes(` --holder-join ${pveSetup.HOLDER_JOIN_FILE} --holder-again --line-file `));
  // The file: the JSON in base64 through the same shell words.
  assert.ok(IOS_SSH.includes('"umask 077; printf %s \\(data.base64EncodedString()) | base64 -d >\\(holderJoinFile)"'));
  assert.ok(ANDROID_SSH.includes('"umask 077; printf %s ${Base64.getEncoder().encodeToString(join.toString().toByteArray())} | base64 -d >$HOLDER_JOIN_FILE"'));
  assert.match(pveSetup.holderJoinCommand({ hostId: 'holder-0a0b0c', pin: '482913', address: '10.0.0.5:8006' }), /^umask 077; printf %s \S+ \| base64 -d >\/root\/\.fleetwright-holder-join$/);
  for (const key of ['"hostId"', '"pin"', '"address"', '"secret"']) {
    assert.ok(IOS_SSH.includes(key) && ANDROID_SSH.includes(key), `a phone writes no ${key}`);
  }
  // Their own, by the tag and outside the pool, as the box finds it.
  for (const src of [IOS_SSH, ANDROID_SSH]) {
    assert.ok(src.includes('"fleetwright-holder"') && src.includes('"fleetwright"') && src.includes(':8006'));
  }
});

test('both phones ask the fleet for the pin, keep the secret where approval finds it, and retire one made again', () => {
  assert.match(read('apps/ios/Fleetwright/Fleet.swift'), /post\("\/api\/holders", body: \["address": address\]\)/);
  assert.match(read(`${A}/Fleet.kt`), /post\("\/api\/holders", JSONObject\(\)\.put\("address", address\)\)/);
  assert.match(read('apps/ios/Fleetwright/HolderJoin.swift'), /static let proxmoxSetup = "proxmox setup"/);
  assert.match(read(`${A}/HolderJoin.kt`), /const val PROXMOX_SETUP = "proxmox setup"/);
  // Approval tries those secrets for any request: the proof says which.
  assert.match(read('apps/ios/Fleetwright/HolderJoin.swift'), /let pending = await secrets\(for: proxmoxSetup\)/);
  assert.match(read(`${A}/HolderJoin.kt`), /val pending = secrets\(settings, PROXMOX_SETUP\)/);
  for (const src of [IOS_ADD, ANDROID_SHEET]) {
    assert.match(src, /holderPin\(address/);
    assert.match(src, /revokeHost/);
    assert.match(src, /\^holder-\[0-9a-f\]\{6\}\$/);
  }
  assert.match(IOS_ADD, /HolderJoin\.newSecret\(for: HolderJoin\.proxmoxSetup\)/);
  assert.match(ANDROID_SHEET, /HolderJoin\.newSecret\(settings, HolderJoin\.PROXMOX_SETUP\)/);
  // Through a machine: only where it says it can, with the secret.
  assert.match(IOS_THROUGH, /setup\.can\?\.contains\("pve-holder"\) == true/);
  assert.match(ANDROID_THROUGH, /"pve-holder" in b\.setup\.can/);
  for (const src of [IOS_THROUGH, ANDROID_THROUGH]) assert.match(src, /holderSecret/);
});

// THE ONE MADE AGAIN IS RETIRED BY ITS FLEET NAME whichever name its VM has:
// the setup names it `fw-pve-` and the fleet name, and renames one from
// before (install/fleetwright-pve-setup, holder-join.js). Read by the name
// alone, a VM so named was never retired and sat under Machines as not
// reporting beside its replacement. iOS: the mark is the box's, and taken
// off before the name is checked and revoked.
test('iOS retires the one made again by its fleet name, from fw-pve-holder-… or the bare name', async () => {
  const { HOLDER_VM_PREFIX } = await import('../src/fleet/protocol/holder-join.js');
  assert.equal(/static let holderVMPrefix = "([^"]+)"/.exec(IOS_SSH)?.[1], HOLDER_VM_PREFIX.proxmox);
  const revoke = IOS_ADD.slice(IOS_ADD.indexOf('THE ONE MADE AGAIN goes from the fleet too'), IOS_ADD.indexOf('.revokeHost(', IOS_ADD.indexOf('THE ONE MADE AGAIN goes from the fleet too')));
  for (const part of ['hasPrefix(ProxmoxSSH.holderVMPrefix)', 'dropFirst(ProxmoxSSH.holderVMPrefix.count)', '"^holder-[0-9a-f]{6}$"']) {
    assert.ok(revoke.includes(part), `the name revoked is not the VM's without the mark: no ${part}`);
  }
});

test('the options carry the keys the box takes, and a run made again is never kept for the next', () => {
  const read2 = pveSetup.pveOptionsOf({ holder: true, holderAgain: true, holderSecret: 'a'.repeat(64) });
  assert.equal(read2.problem, null);
  for (const src of [IOS_ADD, ANDROID_SHEET]) {
    assert.match(src, /"holder"/);
    assert.match(src, /"holderAgain"/);
  }
  assert.match(IOS_ADD, /kept\.holderAgain = nil/);
  assert.ok(!/put\("holderAgain"/.test(/fun saved\(\)[\s\S]*?toString\(\)/.exec(ANDROID_SHEET)?.[0] ?? ''), 'Android keeps a run made again for the next');
});

test('both phones say the step and the cluster’s own machine in the same words', () => {
  assert.ok(PVESETUP_STEPS.includes('holder'));
  assert.ok(IOS_SSH.includes('case "holder": return "Its own machine"'));
  assert.ok(ANDROID_SSH.includes('"holder" -> "Its own machine"'));
  const words = [
    ['ownHeader', 'OWN_HEADER'],
    ['ownNone', 'OWN_NONE'],
    ['makeOwn', 'MAKE_OWN'],
    ['makeOwnAgain', 'MAKE_OWN_AGAIN'],
    ['makeOwnAgainFooter', 'MAKE_OWN_AGAIN_FOOTER'],
  ];
  for (const [ios, android] of words) {
    const a = new RegExp(`static let ${ios} = "([^"]+)"`).exec(IOS_PAGE)?.[1];
    assert.ok(a, `iOS has no ${ios}`);
    assert.equal(new RegExp(`const val ${android} = "([^"]+)"`).exec(ANDROID_PAGE)?.[1], a, `${android} differs`);
  }
  assert.ok(IOS_PAGE.includes('running ? "\\(name), running" : "\\(name), off. Setting it up again starts it."'));
  assert.ok(ANDROID_PAGE.includes('if (running) "$name, running" else "$name, off. Setting it up again starts it."'));
  for (const [ios, android] of [['holderHint', 'HOLDER_HINT'], ['holderNeedsImage', 'HOLDER_NEEDS_IMAGE']]) {
    const a = new RegExp(`static let ${ios} = "([^"]+)"`).exec(IOS_ADD)?.[1];
    assert.ok(a, `iOS has no ${ios}`);
    assert.equal(new RegExp(`const val ${android} = "([^"]+)"`).exec(ANDROID_SHEET)?.[1], a);
  }
});

test('both phones offer the edge router with the box’s flags and keys, and say it in the same words', () => {
  assert.ok(PVESETUP_STEPS.includes('edge'));
  assert.ok(IOS_SSH.includes('case "edge": return "The edge router, which takes a few minutes"'));
  assert.ok(ANDROID_SSH.includes('"edge" -> "The edge router, which takes a few minutes"'));
  // The flags the box's optionArgs gives, in its order: after the labs.
  assert.equal(pveSetup.optionArgs({ labsClosed: 2, edge: true, edgeBlock: true, edgeAgain: true }), ' --labs-closed 2 --edge-block --edge-again');
  assert.ok(IOS_ADD.includes('if wantsEdge { a += edgeBlock == true ? " --edge-block" : " --edge" }'));
  assert.ok(IOS_ADD.includes('if wantsEdge && edgeAgain == true { a += " --edge-again" }'));
  assert.ok(ANDROID_SHEET.includes('if (edge) a.append(if (edgeBlock) " --edge-block" else " --edge")'));
  assert.ok(ANDROID_SHEET.includes('if (edge && edgeAgain == true) a.append(" --edge-again")'));
  for (const key of ['"edge"', '"edgeBlock"', '"edgeAgain"']) assert.ok(IOS_ADD.includes(key) && ANDROID_SHEET.includes(key), key);
  assert.match(IOS_ADD, /kept\.edgeAgain = nil/);
  for (const [ios, android] of [['edgeNone', 'EDGE_NONE'], ['makeEdge', 'MAKE_EDGE'], ['makeEdgeAgain', 'MAKE_EDGE_AGAIN'], ['makeEdgeAgainFooter', 'MAKE_EDGE_AGAIN_FOOTER']]) {
    const a = new RegExp(`static let ${ios} = "([^"]+)"`).exec(IOS_PAGE)?.[1];
    assert.ok(a, `iOS has no ${ios}`);
    assert.equal(new RegExp(`const val ${android} = "([^"]+)"`).exec(ANDROID_PAGE)?.[1], a, `${android} differs`);
  }
  for (const [ios, android] of [['edgeHint', 'EDGE_HINT'], ['edgeBlock', 'EDGE_BLOCK'], ['edgeBlockHint', 'EDGE_BLOCK_HINT']]) {
    const a = new RegExp(`static let ${ios} = "([^"]+)"`).exec(IOS_ADD)?.[1];
    assert.ok(a, `iOS has no ${ios}`);
    assert.equal(new RegExp(`const val ${android} = "([^"]+)"`).exec(ANDROID_SHEET)?.[1], a);
  }
  for (const words of ['Running, dropping what its threat rules match', 'Running, logging what its threat rules match']) {
    assert.ok(IOS_PAGE.includes(words) && ANDROID_PAGE.includes(words), words);
  }
});

test('both phones show a cluster’s edge routers on the very card a pool’s page has, in the same place', () => {
  // Asked for on seeing the two pages side by side: "Two completely dif UIs".
  // One card, shared, and both pages draw it second, under how current it is.
  for (const [s, k] of [['edgeNoReading', 'EDGE_NO_READING'], ['edgeUnchecked', 'EDGE_UNCHECKED'], ['machinesHeader', 'MACHINES_HEADER'], ['setUpAgain', 'SET_UP_AGAIN']]) {
    const ios = new RegExp(`static let ${s} = "([^"]*)"`).exec(IOS_PAGE)?.[1];
    assert.ok(ios, `iOS has no ${s}`);
    assert.equal(new RegExp(`const val ${k} = "([^"]*)"`).exec(ANDROID_PAGE)?.[1], ios, `${s} differs`);
    assert.ok(ios.length <= 100);
  }
  assert.match(IOS_MANAGE_VIEW, /struct EdgeRoutersCard: View/);
  assert.match(IOS_MANAGE_VIEW, /Manage\.Words\.edgeStatus\(reached: r\.reached, problem: r\.problem, gateway: r\.gateway, role: r\.role\)/);
  assert.match(IOS_MANAGE_VIEW, /EdgeRoutersView\(edges: e\)/);
  assert.match(ANDROID_POOL_PAGE, /internal fun EdgeCard\(e: Fleet\.VmEdges\?, empty: String, note: Pair<String, Boolean>\? = null/);
  // The pool's page and the cluster's page both use it, and neither draws its own.
  assert.match(IOS_MANAGE_VIEW, /EdgeRoutersCard\(edges: edges, empty:/);
  assert.match(IOS_PAGE, /return EdgeRoutersCard\(\n?\s*edges: edges,/);
  assert.doesNotMatch(IOS_PAGE, /EdgeRoutersView\(edges:/);
  assert.match(ANDROID_PAGE, /EdgeCard\(\s*edges,/);
  assert.doesNotMatch(ANDROID_PAGE, /Manage\.Words\.edgeStatus/);
  // Second on both pages: the status card, then the routers.
  const iosBody = IOS_PAGE.slice(IOS_PAGE.indexOf('struct HypervisorPageView'));
  assert.ok(iosBody.indexOf('statusCard') < iosBody.indexOf('edgeCard') && iosBody.indexOf('edgeCard') < iosBody.indexOf('machines'));
  const androidBody = ANDROID_PAGE.slice(ANDROID_PAGE.indexOf('private fun HypervisorPage('));
  assert.ok(androidBody.indexOf('HypervisorWords.answer(') < androidBody.indexOf('EdgeCard(') && androidBody.indexOf('EdgeCard(') < androidBody.indexOf('MACHINES_HEADER'));
  // The report found by the cluster's address.
  assert.match(IOS_PAGE, /vmEdges\(\)\?\.first \{ \$0\.address == row\.address \}/);
  assert.match(ANDROID_PAGE, /all\?\.firstOrNull \{ it\.address == row\.address \}/);
  assert.match(ANDROID_PAGE, /EdgePage\(it\) \{ showingEdge = false \}/);
  // Its own machine is made first, so the router knows where to send its logs.
  assert.ok(PVESETUP_STEPS.indexOf('holder') < PVESETUP_STEPS.indexOf('edge'));
});

test('both phones offer two edge routers with the box’s flag and key, and keep a pair a pair', () => {
  const swift = (/** @type {string} */ name) => new RegExp(`static let ${name} = "([^"]*)"`).exec(IOS_ADD)?.[1];
  const kotlin = (/** @type {string} */ name) => new RegExp(`const val ${name} = "([^"]*)"`).exec(ANDROID_SHEET)?.[1];
  for (const [s, k] of [['edgePair', 'EDGE_PAIR'], ['edgePairHint', 'EDGE_PAIR_HINT']]) {
    assert.ok(swift(s), `iOS has no ${s}`);
    assert.equal(kotlin(k), swift(s));
  }
  // The flag the box passes, and the key the box takes.
  assert.equal(pveSetup.optionArgs({ edge: true, edgePair: true }), ' --edge --edge-pair');
  assert.ok(IOS_ADD.includes('if wantsEdge && edgePair == true { a += " --edge-pair" }'));
  assert.ok(ANDROID_SHEET.includes('if (edge && edgePair) a.append(" --edge-pair")'));
  assert.ok(IOS_ADD.includes('if edgePair == true { p["edgePair"] = true }'));
  assert.ok(ANDROID_SHEET.includes('if (edgePair) p.put("edgePair", true)'));
  assert.deepEqual(pveSetup.pveOptionsOf({ edge: true, edgePair: true }).options, { edge: true, edgePair: true });
  // MAKE IT AGAIN keeps two as two, on both.
  assert.ok(IOS_PAGE.includes('edgePair: pair ? true : nil'));
  assert.ok(read(`${A}/MachinesScreen.kt`).includes('edgePair = "pair" in p'));
  // The cluster's page says a pair in the same words.
  for (const words of ['Two running, dropping what their threat rules match', 'Two running, logging what their threat rules match', 'Both off. Setting it up again starts them.']) {
    assert.ok(IOS_PAGE.includes(`"${words}"`) && ANDROID_PAGE.includes(`"${words}"`), words);
  }
});

test('both phones let a cluster’s machines take updates and reboots from chat, in a Xen Orchestra pool’s words', () => {
  // Asked for: "no way to allow updates and reboots for proxmox vms those exist in xen".
  const XO_IOS = read('apps/ios/Fleetwright/AddHypervisorView.swift');
  for (const [s, k] of [['grantsHeader', 'GRANTS_HEADER'], ['grantsUpdates', 'GRANTS_UPDATES'], ['grantsUpdatesHint', 'GRANTS_UPDATES_HINT'], ['grantsReboot', 'GRANTS_REBOOT'], ['grantsRebootHint', 'GRANTS_REBOOT_HINT'], ['grantsFooter', 'GRANTS_FOOTER']]) {
    const ios = new RegExp(`static let ${s} = "([^"]*)"`).exec(IOS_ADD)?.[1];
    assert.ok(ios, `iOS has no ${s}`);
    assert.equal(new RegExp(`const val ${k} = "([^"]*)"`).exec(ANDROID_SHEET)?.[1], ios, `${s} differs`);
    assert.ok(ios.length <= 100);
  }
  // The same words a pool's policy uses for the same two answers.
  for (const w of ['Update their system from the app', 'Sessions keep running while it updates.', 'Reboot from the app', 'A reboot ends every session on that machine.']) assert.ok(XO_IOS.includes(w), w);
  // To the script as the box sends it (pve-setup.js grantsArg), both or nothing.
  assert.equal(pveSetup.optionArgs({ grants: { upgrades: true, reboot: false } }), ' --grants upgrades');
  assert.ok(IOS_ADD.includes('if let g = grantsArg { a += " --grants \\(g)" }'));
  assert.ok(ANDROID_SHEET.includes('grantsArg?.let { a.append(" --grants $it") }'));
  assert.ok(IOS_ADD.includes('if let u = machineUpdates, let r = machineReboot { p["grants"] = ["upgrades": u, "reboot": r] }'));
  assert.ok(ANDROID_SHEET.includes('if (u != null && r != null) p.put("grants", JSONObject().put("upgrades", u).put("reboot", r))'));
  for (const [src, who] of [[IOS_ADD, 'iOS'], [ANDROID_SHEET, 'Android']]) {
    for (const arg of ['"upgrades,reboot"', '"upgrades"', '"reboot"', '"none"']) assert.ok(src.includes(arg), `${who} has no ${arg}`);
  }
});

test('a cluster’s own machine is made again from its own page, as a pool’s is', () => {
  // Asked for: "the make it again from the holder page on xen doesnt exist on holder on proxmox".
  const host = read('apps/ios/Fleetwright/HostView.swift');
  assert.match(host, /if holder, let holds, !holdsHere, holdsProxmox, settings\.showsAdmin \{/);
  assert.match(host, /AddProxmoxView\(settings: settings, startNode: HypervisorAddress\.node\(holds\), startOptions: ProxmoxOptions\(holder: true, holderAgain: true\)\)/);
  assert.match(host, /\$0\.address == a && \$0\.kind == "proxmox"/);
  const machines = read(`${A}/MachinesScreen.kt`);
  assert.match(machines, /if \(h\?\.holder == true && holds != null && !holdsHere && holdsProxmox && admin == true\) \{/);
  assert.match(machines, /OpenRow\(HOLDER_AGAIN_TITLE\) \{ onMakeProxmoxAgain\(HypervisorAddress\.node\(holds\)\) \}/);
  assert.match(machines, /onMakeProxmoxAgain = \{ node -> showing = null; proxmoxAt = node;[^}]*proxmoxOwn = "again"; addingProxmox = true \}/);
  assert.match(machines, /it\.address == a && it\.kind == "proxmox"/);
});

// THE ONE MADE AGAIN IS RETIRED BY ITS FLEET NAME whichever name its VM has:
// the setup names it `fw-pve-` and the fleet name, and renames one from
// before (install/fleetwright-pve-setup, holder-join.js). Read by the name
// alone, a VM so named was never retired and sat under Machines as not
// reporting beside its replacement. Android: the mark is the box's, and taken
// off before the name is checked and revoked.
test('Android retires the one made again by its fleet name, from fw-pve-holder-… or the bare name', async () => {
  const { HOLDER_VM_PREFIX } = await import('../src/fleet/protocol/holder-join.js');
  assert.equal(/const val HOLDER_VM_PREFIX = "([^"]+)"/.exec(ANDROID_SSH)?.[1], HOLDER_VM_PREFIX.proxmox);
  const from = ANDROID_SHEET.indexOf('THE ONE MADE AGAIN goes from the fleet too');
  const revoke = ANDROID_SHEET.slice(from, ANDROID_SHEET.indexOf('.revokeHost(', from));
  for (const part of ['removePrefix(ProxmoxSsh.HOLDER_VM_PREFIX)', 'Regex("^holder-[0-9a-f]{6}$")']) {
    assert.ok(revoke.includes(part), `the name revoked is not the VM's without the mark: no ${part}`);
  }
  assert.ok(revoke.indexOf('removePrefix(') < revoke.indexOf('Regex('), 'the mark is taken off after the name is checked');
});
