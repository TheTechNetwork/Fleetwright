// Storage that is unplugged, on the iPhone: how its row and page say so, the
// Reconnect its storage button on its page, the reconnect's storage results,
// its step on the Lock Screen and the storage-lost push. Asked for: "watchdog
// for hosts followed by srs", with "a button too" on the storage's page.
//
//   node --test test/storage-reconnect-ios-in-apps.test.js
//
// A read of the sources, beside xoreconnect-ios-in-apps.test.js, whose flow
// this extends. What each rule decides (which storage is unplugged, what each
// connection's result reads as, which pushes open what) is run by
// ManageParityTests and XOReconnectTests against the shared table; what is
// pinned here is what those cannot reach: that a PBD's configuration, which
// can hold a secret, is read by no code in the app at all, and where each
// sentence and button is drawn, for whom, and when (C-2).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
/** Code without its commentary, so a rule is never confused with a note about one. */
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
/** From one marker to the next, which must both be there. */
const between = (/** @type {string} */ src, /** @type {string} */ from, /** @type {string} */ to) => {
  const at = src.indexOf(from);
  assert.ok(at >= 0, `no ${from}`);
  const end = src.indexOf(to, at + from.length);
  assert.ok(end > at, `no ${to} after ${from}`);
  return src.slice(at, end);
};

const MANAGE = read('apps/ios/Fleetwright/Manage.swift');
const PAGE = read('apps/ios/Fleetwright/ManageView.swift');
const RECONNECT = read('apps/ios/Fleetwright/XOReconnect.swift');
const SCREEN = read('apps/ios/Fleetwright/AddHypervisorView.swift');
const ANSWERS = read('apps/ios/Fleetwright/NotificationAnswers.swift');
const WORDS = read('apps/ios/Fleetwright/XOSetupActivity.swift');
const TABLE = JSON.parse(read('test/fixtures/parity/manage.json'));

test('iOS: the page reads PBDs, and keeps of each only whether it is plugged in and where', () => {
  assert.match(MANAGE, /static let objectTypes = \[[^\]]*"PBD"[^\]]*\]/);
  // The one reader: the fields it touches are these and no others.
  const reader = between(bare(MANAGE), 'static func connection(_ o: [String: Any]) -> Connection? {', '\n    }');
  const touched = new Set([...reader.matchAll(/o\["([^"]+)"\]/g)].map((m) => m[1]));
  assert.deepEqual([...touched].sort(), ['SR', 'attached', 'host', 'id']);
  // What is kept is three facts.
  const kept = between(bare(MANAGE), 'struct Connection: Equatable, Codable {', '\n    }');
  assert.deepEqual([...kept.matchAll(/let (\w+):/g)].map((m) => m[1]), ['attached', 'host', 'sr']);
  // And a PBD enters the page through that reader only.
  assert.match(bare(MANAGE), /case "PBD":\s*if let c = Manage\.connection\(o\) \{ connections\[id\] = c \}/);
});

test('iOS: no code in the app reads a PBD’s device_config or otherConfig, which can hold a secret', () => {
  // On every path: the page, the saved page, the reconnect's results, and
  // whatever is written next. Named in a comment is fine; read is not.
  for (const dir of ['apps/ios/Fleetwright', 'apps/ios/FleetwrightActivity', 'apps/ios/FleetwrightPush']) {
    for (const name of readdirSync(new URL(`../${dir}`, import.meta.url))) {
      if (!name.endsWith('.swift')) continue;
      const code = bare(read(`${dir}/${name}`));
      for (const secret of ['device_config', 'deviceConfig', 'otherConfig', 'other_config']) {
        assert.ok(!code.includes(secret), `${dir}/${name} reads ${secret}`);
      }
    }
  }
  // What a reconnect seals back about storage is names and what was done.
  const storage = between(bare(RECONNECT), 'struct Storage: Decodable, Equatable {', '\n        }');
  assert.deepEqual([...storage.matchAll(/let (\w+):/g)].map((m) => m[1]), ['sr', 'host', 'action', 'error']);
});

test('iOS: storage with a connection unplugged says so on its row and its page, in the attention tone', () => {
  // The same words as Android, run against the table by ManageParityTests:
  // "not connected on 1 of 2 hosts", "not connected on 1 of 1 host".
  assert.ok(MANAGE.includes('"not connected on \\(out) of \\(of) host\\(of == 1 ? "" : "s")"'));
  // Said only when something is known to be unplugged (C-5).
  assert.match(bare(MANAGE), /guard let u = s\.unplugged\(c\), u\.out > 0 else \{ return nil \}/);
  const row = between(bare(PAGE), 'private func row(_ c: Manage.Component) -> some View {', '.accessibilityHint(');
  assert.match(row, /let unplugged = Manage\.storageState\(c, in: s\)\s*let word = Manage\.stateWords\(c\) \?\? unplugged/);
  assert.match(row, /let tone = unplugged != nil \? Design\.Palette\.attention :/);
  // A shape beside the words, so the state is never the colour alone.
  assert.match(bare(PAGE), /case \.sr: return unplugged \? "exclamationmark\.triangle" : "externaldrive"/);
  assert.match(bare(PAGE), /\} else if let unplugged = Manage\.storageState\(c, in: watch\.snapshot\) \{\s*fact\("State", unplugged, tone: Design\.Palette\.attention\)/);
});

test('iOS: Reconnect its storage is a quiet button on its page, for an admin, once loaded and while something is unplugged', () => {
  assert.match(MANAGE, /static let reconnectStorage = "Reconnect its storage"/);
  // The words both phones run from the shared table.
  assert.equal(TABLE.storage.words.reconnectStorage, 'Reconnect its storage');
  const section = bare(PAGE);
  assert.match(section, /let storageFix = settings\.showsAdmin && Manage\.offersStorageReconnect\(c, loaded: watch\.phase == \.live, in: watch\.snapshot\)/);
  assert.match(section, /if storageFix \{\s*Button\(Manage\.Words\.reconnectStorage\) \{ reconnectingStorage = true \}\s*\.buttonStyle\(\.fleetQuiet\)/);
  assert.match(bare(MANAGE), /static func offersStorageReconnect\(_ c: Component, loaded: Bool, in s: Snapshot\) -> Bool \{\s*loaded && storageState\(c, in: s\) != nil\s*\}/);
  // It opens the reconnect the pool's page opens for its servers, from the
  // machine that read this page, told it was asked for storage.
  assert.match(section, /\.navigationDestination\(isPresented: \$reconnectingStorage\) \{\s*AddHypervisorView\(settings: settings, reconnectFor: watch\.address, via: watch\.via, storage: true\)/);
});

test('iOS: asked for storage, a machine that cannot plug it in is not sent the sign-in', () => {
  assert.match(bare(RECONNECT), /can\.contains\("reconnect-storage"\) \? nil : "\\\(machine\) can reconnect servers but not storage yet\. Update it, or choose another\."/);
  // Asked in begin, before anything can be sent ...
  const begin = between(SCREEN, 'private func begin(', 'private func vaultApproval(');
  const askAt = begin.indexOf('if forStorage, let why = XOReconnect.storageRefusal(can: can, machine: machine) {');
  assert.ok(askAt > 0, 'begin does not ask whether the machine can plug storage in');
  assert.ok(askAt < begin.indexOf('await send()'), 'send is reachable before it is asked');
  assert.match(begin.slice(askAt), /^if forStorage, let why = XOReconnect\.storageRefusal\(can: can, machine: machine\) \{\s*_ = try\? await fleet\.cancelSetup\(job: begunJob\)/);
  // ... and again where the seal is, so no path reaches it without.
  const send = between(SCREEN, 'private func sendForReconnect(', '\n    private func ');
  const sealAskAt = send.indexOf('if forStorage, let why = XOReconnect.storageRefusal(can: begun.can, machine: begun.hostId) {');
  assert.ok(sealAskAt > 0 && sealAskAt < send.indexOf('Seal.seal('), 'the seal is reachable before it is asked');
  // Only from the storage's page: the flag is a reconnect's and nothing else's.
  assert.match(SCREEN, /self\.forStorage = address == nil && pool != nil && storage/);
  assert.match(SCREEN, /: forStorage \? Manage\.Words\.reconnectStorage/);
});

test('iOS: what the reconnect did to each storage connection is listed under the servers, the failed one in a tone', () => {
  assert.ok(SCREEN.includes('Text("Reconnects disconnected servers, then storage unplugged on a running host if the machine can. Nothing else changes.")'));
  const sections = between(SCREEN, '@ViewBuilder private var reconnectSections: some View {', 'private func serverRow(');
  // Only when it found some: none, or a machine that does not plug storage
  // in, is nothing new to say, as on Android.
  assert.match(sections, /if let storage = outcome\.storage, !storage\.isEmpty \{\s*Section \{\s*ForEach\(Array\(storage\.enumerated\(\)\), id: \\\.offset\) \{ _, connection in\s*storageRow\(connection\)/);
  assert.ok(sections.indexOf('SectionHead(Manage.Words.heading(.sr))') > sections.indexOf('SectionHead("Pools it shows now")'));
  assert.match(SCREEN, /\.foregroundStyle\(XOReconnect\.storageFailed\(connection\) \? Design\.Palette\.bad : Design\.Palette\.ink\)/);
  // The same words as Android's plugWords; which action gets which is run
  // by XOReconnectTests.
  for (const words of ['"plugged in again"', '"could not be plugged in: \\($0)"', '"could not be plugged in, and Xen Orchestra gave no reason"',
    '"left: its host is down"', '"left: storage in maintenance mode"', '"the machine said something about it this app does not know"',
    '"Storage with no name"', '"A host with no name"']) {
    assert.ok(RECONNECT.includes(words), words);
  }
});

test('iOS: the reconnect’s last step, Storage, has words on the screen and the Lock Screen', () => {
  // Pinned here whether or not the protocol lists the step yet: the steps
  // test in xoreconnect-ios-in-apps.test.js takes it from intents.js.
  const phrase = between(WORDS, 'static func phrase(', 'static func bytes(');
  assert.match(phrase, /case "wait": return "Waiting for the pools to come back"\s*case "storage": return "Storage"/);
});

test('iOS: a storage-lost push is answered as a pool-lost one, and storage-back opens the pool', () => {
  const answers = bare(ANSWERS);
  assert.match(answers, /static func opensPool\(_ kind: String\) -> Bool \{\s*kind == "pool-lost" \|\| kind == "pool-back" \|\| kind == "storage-lost" \|\| kind == "storage-back"\s*\}/);
  assert.match(answers, /static func offersReconnect\(_ kind: String\) -> Bool \{\s*kind == "pool-lost" \|\| kind == "storage-lost"\s*\}/);
  // And a storage-lost push's Reconnect is the reconnect FOR STORAGE, as the
  // storage page's button is, so an older machine is refused rather than
  // reconnecting the servers alone.
  assert.match(answers, /static func forStorage\(_ kind: String\) -> Bool \{ kind == "storage-lost" \}/);
  assert.match(bare(read('apps/ios/Fleetwright/FleetwrightApp.swift')), /PoolAsk\(address: address, reconnect: true, via: host\.isEmpty \? nil : host, storage: storage\)/);
  assert.match(bare(read('apps/ios/Fleetwright/MachinesView.swift')), /AddHypervisorView\(settings: settings, reconnectFor: ask\.address, via: ask\.via, storage: ask\.storage\)/);
  // The coordinator sends the same category for it, once it sends it.
  const core = read('src/fleet/coordinator/core.js');
  if (core.includes('storage-lost')) assert.ok(core.includes("'fleet.pool.reconnect'"), 'the coordinator sends another category');
});
