// Managing a Xen Orchestra pool from a phone, directly: what a person sees,
// and what the phone holds itself to. docs/manage.md, "The first slice".
//
//   node --test test/manage-in-apps.test.js
//
// WHAT IS PROVEN WHERE. The rules (which row an object becomes, which actions
// a method list draws, how each asks, every sentence) are run on both phones
// against one table, test/fixtures/parity/manage.json, by
// FleetwrightTests/ManageParityTests.swift and its Kotlin twin. This file
// checks that table against the host's own definitions, so a phone and the
// machine that ran the setup cannot disagree about a pin or a method name
// without one of them failing here, and reads the Swift for the few things
// a table cannot hold: that the pin is checked in the TLS challenge, that no
// password is reached for, that a screen draws only what the model offers, and
// where the page is.
//
// The Android half is at the bottom, with what holds the two phones to the
// same structure where a table cannot: the same sections, in the same order.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';
import { certSha256 } from '../src/fleet/host/xo-ws.js';
import { RESIZE_METHODS } from '../src/fleet/host/xo-setup.js';

const read = (/** @type {string} */ p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const bare = (/** @type {string} */ s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const TABLE = JSON.parse(read('test/fixtures/parity/manage.json'));
const IOS = iosSources();
const IOS_MODEL = read('apps/ios/Fleetwright/Manage.swift');
const IOS_LINK = read('apps/ios/Fleetwright/XOLink.swift');
const IOS_WATCH = read('apps/ios/Fleetwright/PoolWatch.swift');
const IOS_SCREEN = read('apps/ios/Fleetwright/ManageView.swift');
const IOS_MACHINES = read('apps/ios/Fleetwright/MachinesView.swift');
// THE ONE HYPERVISORS PAGE, where the pools this phone holds are listed now.
const IOS_HYPERVISORS = read('apps/ios/Fleetwright/HypervisorsView.swift');

test('the pin the phone compares is the one the machine wrote', () => {
  // The machine records the pin as certSha256 of the certificate's DER
  // (xo-ws.js); both phones compute the same from the same bytes, run against
  // this row of the table.
  assert.equal(certSha256(Buffer.from(TABLE.pin.der, 'base64')), TABLE.pin.sha256);
  // And the record the table hands both phones carries it as setup writes it.
  const record = JSON.parse(TABLE.records[0].text);
  assert.equal(record.pin, TABLE.pin.sha256);
  assert.equal(TABLE.records[0].pin, TABLE.pin.sha256);
});

test('a disk grows through the call the host uses, in the host’s order', () => {
  // RESIZE_METHODS is what the machine image is grown with; the phone asks
  // the same server the same way, and prefers what the host prefers.
  const all = TABLE.methods.all;
  for (const m of RESIZE_METHODS) assert.ok(all.includes(m), `${m} is not in the table's method list`);
  const running = TABLE.tuning.find((/** @type {any} */ t) => t.component === 'vm-1' && t.methods === 'all');
  assert.equal(running.grow, RESIZE_METHODS[0]);
  const older = TABLE.tuning.find((/** @type {any} */ t) => Array.isArray(t.methods) && t.methods.length === 1 && t.methods[0] === RESIZE_METHODS[1]);
  assert.equal(older.grow, RESIZE_METHODS[1]);
});

test('the table offers nothing a server does not list, and nothing for a state it cannot tell', () => {
  // C-2 as data: every offered action's method is one the case listed.
  const all = new Set(TABLE.methods.all);
  for (const d of TABLE.details) {
    const listed = d.methods === 'all' ? all : new Set(d.methods);
    assert.ok(listed.has(d.method), `${d.component} ${d.action} calls ${d.method}, which its case does not list`);
  }
  const offered = (/** @type {string} */ id, /** @type {any} */ methods) =>
    TABLE.actions.find((/** @type {any} */ a) => a.component === id && JSON.stringify(a.methods) === JSON.stringify(methods)).offered;
  assert.deepEqual(offered('vm-1', []), []);
  assert.deepEqual(offered('vm-1', null), []);
  assert.deepEqual(offered('vm-7', 'all'), [], 'a VM whose state is not known is offered something');
  // What it costs decides how it asks, and the table holds that ladder.
  for (const d of TABLE.details) {
    const kind = { reversible: 'none', interrupting: 'ask', destructive: 'type' }[/** @type {'reversible'|'interrupting'|'destructive'} */ (d.cost)];
    assert.equal(d.confirm.kind, kind, `${d.component} ${d.action} costs ${d.cost} and asks ${d.confirm.kind}`);
    if (kind === 'type') assert.ok(d.confirm.title.includes(d.confirm.name), 'a typed confirmation names what is typed');
  }
});

test('cannot tell is said as Unknown, never as zero', () => {
  // C-5, in the rows a person reads: a host with no numbers, a VM with no
  // state, storage with no size. The word is Unknown (docs/design-system.md,
  // Words): §7 kept, as a word rather than a sentence naming what did not
  // answer.
  const rows = Object.fromEntries(TABLE.components.map((/** @type {any} */ c) => [c.id, c]));
  assert.equal(rows['0f1e2d3c4b5a'].state, 'Unknown');
  assert.match(rows['0f1e2d3c4b5a'].numbers, /cores: Unknown · memory: Unknown/);
  assert.equal(rows['vm-7'].state, 'Unknown');
  assert.equal(rows['sr-3'].numbers, 'space: Unknown');
  for (const c of TABLE.components) assert.doesNotMatch(`${c.what} ${c.numbers}`, /\b0 (GiB|vCPUs|cores)\b|undefined|null|NaN|cannot tell/);
  // A host the pool's account cannot see is unknown, never none.
  assert.equal(rows['vm-6'].what, 'VM on an unknown host');
});

test('iOS: the pin is checked in the TLS challenge, and nothing is sent to any other certificate', () => {
  const code = bare(IOS_LINK);
  // The server-trust challenge, the leaf's SHA-256 against the pin, and a
  // cancelled challenge for anything else.
  assert.match(code, /NSURLAuthenticationMethodServerTrust/);
  assert.match(code, /if XOLink\.fingerprint\(of: trust\) == pin \{\s*completionHandler\(\.useCredential, URLCredential\(trust: trust\)\)\s*\} else \{[\s\S]{0,120}?completionHandler\(\.cancelAuthenticationChallenge, nil\)/);
  assert.equal((code.match(/\.useCredential/g) ?? []).length, 1, 'a second place accepts a certificate');
  assert.match(code, /SHA256|Manage\.fingerprint\(der:/);
  // TLS only: there is no plain-HTTP path, and a pool set up over plain HTTP
  // is told so in words.
  assert.ok(IOS_LINK.includes('URL(string: "wss://\\(address)/api/")'));
  assert.ok(!IOS_LINK.includes('"ws://'));
  assert.match(bare(IOS_WATCH), /guard !record\.plain, let pin = record\.pin else \{\s*phase = \.stopped\(Manage\.Words\.plainPool\(address\), retry: false\)/);
  // The bound xo-ws.js keeps, so a large pool's answer arrives whole.
  assert.match(code, /maximumMessageSize = 16 \* 1024 \* 1024/);
});

test('iOS: the token is the one setup handed back, and no password is reached for', () => {
  const code = [IOS_MODEL, IOS_LINK, IOS_WATCH, IOS_SCREEN].map(bare).join('\n');
  // The record XOSetupHandoff keeps under the address, signed in with as a token.
  assert.match(code, /Keychain\.get\(XOSetupHandoff\.tokenAccount\(address\)\)/);
  assert.match(code, /link\.call\("session\.signIn", \["token": record\.token\]\)/);
  // Never the admin sign-in a person may keep for setup, and never a password.
  for (const banned of ['XOSaved', 'password', 'email']) assert.ok(!code.includes(banned), `the Manage code reaches for ${banned}`);
  // And it is written nowhere: these files keep when the pool was last
  // looked at, and the page as it was then, which is drawn until the pool
  // answers (Manage.savedPage). The page is what the screen draws, in a
  // protected file out of backups; never the token, never the Keychain.
  assert.ok(!/Keychain\.set\(/.test(code), 'the Manage code writes to the Keychain');
  assert.equal((code.match(/UserDefaults\.standard\.set\(/g) ?? []).length, 1, 'the Manage code keeps something besides when it last looked');
  const saving = bare(IOS_MODEL).slice(bare(IOS_MODEL).indexOf('static func savePage('), bare(IOS_MODEL).indexOf('private static func pageFile('));
  assert.match(saving, /JSONEncoder\(\)\.encode\(page\)/, 'what is saved is the page, a Snapshot');
  assert.match(saving, /\.completeFileProtection/);
  assert.match(saving, /isExcludedFromBackup = true/);
  assert.ok(!/token/i.test(saving), 'the page file is written with nothing that signs in');
});

test('iOS: an action is drawn only from what the model offers, and asks by what it costs', () => {
  const screen = bare(IOS_SCREEN);
  // The buttons are the model's, so the parity table decides which there are.
  assert.match(screen, /let offered = Manage\.offered\(c, methods: methods\)/);
  assert.match(screen, /ForEach\(offered\) \{ a in\s*Button\(a\.label, role: a\.cost == \.destructive \? ButtonRole\.destructive : nil\) \{ tap\(a, c\) \}/);
  for (const d of TABLE.details) {
    assert.ok(!screen.includes(`Button("${d.label}"`), `${d.label} is drawn by the screen rather than offered by the model`);
  }
  // One tap, a question naming the cost, or the name typed back.
  assert.match(screen, /case \.none:\s*Task \{ await perform\(\.action\(a\)\) \}\s*case let \.ask\(title, button\):\s*asking = /);
  assert.match(screen, /case let \.typeName\(title, name, button\):\s*typing = /);
  // The typed one is off until the name matches.
  assert.match(screen, /Button\(button, role: \.destructive\) \{[\s\S]{0,200}?\}\s*\.disabled\(typed\.trimmingCharacters\(in: \.whitespaces\) != name\)/);
  // Nothing to offer is said, and why: unknown methods first.
  assert.match(screen, /\} else if methods == nil \{\s*note\(Manage\.Words\.methodsUnknown\)\s*\} else if offered\.isEmpty && !resize && !needsStopped && disks\.isEmpty \{\s*note\(Manage\.Words\.nothingOffered\)/);
  // A size change that needs the VM stopped is a sentence, not a button.
  assert.match(screen, /if resize \{\s*resizeRows\(c\)\s*\} else if needsStopped \{\s*note\(Manage\.Words\.tuneNeedsStopped\)/);
});

test('iOS: every control on the pool’s pages is a 44pt target', () => {
  const screen = bare(IOS_SCREEN);
  const controls = (screen.match(/\bButton\(|\bStepper\(|NavigationLink \{|TextField\(/g) ?? []).length;
  // The Cancel buttons of the dialog and the sheet's toolbar are the system's own, sized by it.
  const system = (screen.match(/Button\("Cancel"/g) ?? []).length;
  const tall = (screen.match(/\.frame\(minHeight: 44(, alignment: \.leading)?\)/g) ?? []).length;
  assert.ok(controls - system > 0);
  assert.ok(tall >= controls - system, `${controls - system} controls and ${tall} 44pt frames`);
});

test('iOS: the page is under Machines, on the row that names the pool, and says when it was last looked at', () => {
  // Machines → Hypervisors → the pool. The policy is a row on that page now.
  assert.match(IOS_MACHINES, /NavigationLink \{\s*HypervisorsView\(settings: settings\)/);
  assert.match(IOS_HYPERVISORS, /if row\.onPhone, let pool = held\.first\(where: \{ \$0\.address == row\.address \}\) \{\s*PoolManageView\(settings: settings, pool: pool\)/);
  assert.match(IOS_SCREEN, /if settings\.showsAdmin \{\s*NavigationLink \{\s*AddHypervisorView\(settings: settings, policyFor: pool\.address\)/);
  // The row says how current the page will be: when, or never.
  assert.match(IOS_HYPERVISORS, /Manage\.lastLooked\(row\.address\)\.map \{ HypervisorWords\.updated\([^\n]*\n\s*\?\? HypervisorWords\.neverOpened\b/);
  // And the page: Live, or read through a machine at a time, or when it was
  // last updated, in a row's words (docs/reviews/copy-2026-11-06.md, 104 and
  // 105). That nothing watches while the app is closed is docs/manage.md's
  // to say, not every page's.
  assert.match(bare(IOS_SCREEN), /case \.live: return watch\.currentLine/);
  assert.match(IOS_MODEL, /static func lookedAt\(_ when: String\) -> String \{ "Updated \\\(when\)" \}/);
  assert.ok(TABLE.words.never === 'Not checked yet.');
  // The socket closes when the app leaves the foreground, said as such.
  assert.match(bare(IOS_SCREEN), /if now == \.background \{\s*watch\.stop\(\)/);
});

test('iOS: notifications are applied in the order they arrived', () => {
  // The socket hands messages over in order and an enter then exit must not
  // become an exit then enter: the main queue keeps the order, a Task per
  // message need not.
  assert.match(bare(IOS_WATCH), /link\.onNotice = \{ \[weak self, weak link\] method, params in\s*DispatchQueue\.main\.async \{\s*MainActor\.assumeIsolated \{\s*guard let self, let link else \{ return \}\s*self\.notice\(method, params, from: link\)/);
  // And one from a link already let go of is not applied.
  assert.match(bare(IOS_WATCH), /private func notice\(_ method: String, _ params: XOLink\.Answer, from link: XOLink\) \{\s*guard holder\.peek\(\) === link else \{ return \}/);
  assert.ok(!/onNotice = \{[^}]*Task \{/.test(bare(IOS_WATCH)));
});

test('iOS: the question iOS asks before the local network says why', () => {
  const project = read('apps/ios/project.yml');
  assert.match(project, /NSLocalNetworkUsageDescription: >-\s*\n\s*Talking to your Xen Orchestra directly from this phone/);
  // And the table's own words reach the test bundle with the rest.
  assert.match(project, /- path: \.\.\/\.\.\/test\/fixtures\/parity\s*\n\s*type: folder/);
  assert.ok(IOS.includes('forResource: "manage", withExtension: "json", subdirectory: "parity"') || read('apps/ios/FleetwrightTests/ManageParityTests.swift').includes('forResource: "manage", withExtension: "json", subdirectory: "parity"'));
});

// ─── Android ────────────────────────────────────────────────────────────────

const KT_DIR = 'apps/android/app/src/main/java/network/thetech/fleetwright';
const ANDROID = androidSources();
const KT_MODEL = read(`${KT_DIR}/Manage.kt`);
const KT_LINK = read(`${KT_DIR}/XoLink.kt`);
const KT_WATCH = read(`${KT_DIR}/PoolWatch.kt`);
const KT_SCREEN = read(`${KT_DIR}/PoolPage.kt`);
const KT_MACHINES = read(`${KT_DIR}/MachinesScreen.kt`);
const KT_HYPERVISORS = read(`${KT_DIR}/HypervisorsScreen.kt`);

test('Android: the pin is checked in the handshake, before the upgrade is written', () => {
  const code = bare(KT_LINK);
  // A trust manager that accepts the leaf whose SHA-256 is the pin, and throws
  // for any other: the handshake ends and nothing is written.
  assert.match(code, /override fun checkServerTrusted\([^)]*\) \{\s*val leaf = chain\?\.firstOrNull\(\) \?: throw CertificateException\([^)]*\)\s*if \(Manage\.fingerprint\(leaf\.encoded\) != pin\) \{\s*mismatch = true\s*throw CertificateException/);
  // ORDER: the handshake, then the upgrade request, the first bytes written.
  const open = code.slice(code.indexOf('suspend fun handshakeTrusting('), code.indexOf('private fun upgrade('));
  assert.ok(open.indexOf('ssl.startHandshake()') > 0, 'the handshake is not started explicitly');
  assert.ok(open.indexOf('upgrade(ssl, host, port, path, headers)') > open.indexOf('ssl.startHandshake()'), 'the upgrade is written before the pin is checked');
  // A wrong certificate is said as one, not as a connection that failed.
  assert.match(open, /if \(mismatched\(\)\) throw Failure\("the certificate was not the pinned one", Failure\.Kind\.WRONG_CERTIFICATE\)/);
  // Two trust managers in the app, and neither accepts a certificate that is
  // not pinned: this one, and the relay's look at what an address presents
  // (XoRelay.kt, Reader), which refuses every certificate it reads
  // (test/relay-in-apps.test.js holds it to that). The third is a Proxmox VE
  // cluster's (ProxmoxConsole.kt, ClusterTrust): its own CA and only it, or a
  // public certificate held to its name, as the boxes hold it (pve-api.js);
  // test/vm-console-in-apps.test.js holds it to that. A fourth is something new.
  const managers = (ANDROID.match(/class (\w+)(?:\([^)]*\))? : X509TrustManager/g) ?? []).map((m) => m.replace(/^class (\w+)[\s\S]*$/, '$1')).sort();
  assert.deepEqual(managers, ['ClusterTrust', 'PinTrust', 'Reader'], 'a trust manager other than the pin, the relay’s look and a cluster’s CA is in the app');
  assert.ok(!ANDROID.includes('HostnameVerifier'), 'something turns hostname checks off for the rest of the app');
  // TLS only, and a pool set up over plain HTTP is told so in words.
  assert.match(bare(KT_WATCH), /if \(record\.plain \|\| pin == null\) \{\s*phase = Phase\.Stopped\(Manage\.Words\.plainPool\(address\), retry = false\)/);
  // The bound xo-ws.js keeps.
  assert.match(code, /const val MAX_MESSAGE_BYTES = 16 \* 1024 \* 1024/);
});

test('Android: the token is the one setup handed back, and no password is reached for', () => {
  const code = [KT_MODEL, KT_LINK, KT_WATCH, KT_SCREEN].map(bare).join('\n');
  assert.match(code, /settings\.secret\(XoHandoff\.tokenName\(address\)\)\?\.let \{ Manage\.record\(it, address\) \}/);
  assert.match(code, /opened\.call\("session\.signIn", JSONObject\(\)\.put\("token", record\.token\)\)/);
  for (const banned of ['XoSaved', 'password', 'email']) assert.ok(!code.includes(banned), `the Manage code reaches for ${banned}`);
  // Written nowhere but when it last looked.
  assert.ok(!/putSecret\(/.test(code), 'the Manage code writes a secret');
  assert.equal((code.match(/settings\.xoLooked = /g) ?? []).length, 1);
});

test('Android: an action is drawn only from what the model offers, and asks by what it costs', () => {
  const screen = bare(KT_SCREEN);
  assert.match(screen, /val offered = Manage\.offered\(c, methods\)/);
  assert.match(screen, /offered\.forEach \{ a ->\s*QuietButton\(\s*a\.label,\s*onClick = \{ tap\(a, c\) \},\s*enabled = !busy,\s*destructive = a\.cost == Manage\.Cost\.DESTRUCTIVE,/);
  for (const d of TABLE.details) {
    assert.ok(!screen.includes(`Text("${d.label}")`), `${d.label} is drawn by the screen rather than offered by the model`);
  }
  assert.match(screen, /Manage\.Confirmation\.None -> perform\(Run\.Act\(a\)\)\s*is Manage\.Confirmation\.Ask -> asking = /);
  assert.match(screen, /is Manage\.Confirmation\.TypeName -> typing = /);
  // The typed one is off until the name matches.
  assert.match(screen, /val matches = typed\.trim\(\) == ask\.name/);
  assert.match(screen, /QuietButton\(ask\.button, onClick = \{ onDismiss\(\); onConfirm\(\) \}, enabled = matches, destructive = true\)/);
  // The same order of reasons as iOS for offering nothing.
  assert.match(screen, /methods == null -> Hint\(Manage\.Words\.methodsUnknown\)\s*offered\.isEmpty\(\) && !resize && !needsStopped && disks\.isEmpty\(\) -> Hint\(Manage\.Words\.nothingOffered\)/);
  assert.match(screen, /\} else if \(needsStopped\) \{\s*Hint\(Manage\.Words\.tuneNeedsStopped\)/);
});

test('Android: every control on the pool’s pages is a 48dp target', () => {
  const screen = bare(KT_SCREEN);
  // Every button is one of the design's two, each 48dp whatever the type
  // size (Screens.kt); a Material button would be a third kind and its own
  // height.
  assert.doesNotMatch(screen, /\b(?:OutlinedButton|TextButton)\(/, 'a button that is not the design’s');
  assert.ok((screen.match(/\b(?:QuietButton|PrimaryButton)\(/g) ?? []).length > 0);
  const screens = bare(read(`${KT_DIR}/Screens.kt`));
  for (const name of ['PrimaryButton', 'QuietButton']) {
    assert.match(screens, new RegExp(`fun ${name}\\([\\s\\S]{0,700}?heightIn\\(min = 48\\.dp\\)`), `${name} is 48dp`);
  }
  // And every row is a ListRow, the whole of which is the way in, 60dp tall.
  assert.match(screen, /ListRow\([\s\S]{0,300}?onOpen = onClick,/);
  assert.match(bare(read(`${KT_DIR}/Rows.kt`)), /\.heightIn\(min = 60\.dp\)\s*\.clickable\(role = Role\.Button, onClick = onOpen\)/);
});

test('Android: notifications are applied in the order they arrived', () => {
  // One coroutine reads the channel the socket's thread fills, in order, on
  // the composition's scope; nothing applies a notice from the socket's thread.
  assert.match(bare(KT_WATCH), /scope\.launch \{\s*for \(\(method, params\) in opened\.notices\) \{/);
  assert.match(bare(KT_LINK), /val notices = Channel<Pair<String, Any\?>>\(Channel\.UNLIMITED\)/);
  assert.match(bare(KT_LINK), /notices\.trySend\(method to msg\.opt\("params"\)\)/);
});

test('Android: the page is under Machines, on the row that names the pool, and says when it was last looked at', () => {
  assert.match(KT_MACHINES, /PoolPage\(settings, pool, admin, onChangePolicy = \{ policyFor = address \}, onDismiss = \{ managing = null \}, onReconnect = \{ reconnectVia = null; reconnectStorage = false; reconnectFor = address \}, onReconnectStorage = \{ reconnectVia = null; reconnectStorage = true; reconnectFor = address \}, onAddWatchdog = \{ watchdogFor = address \}, onFixEdge = \{ fixEdgeFor = address \}\)/);
  // Machines → Hypervisors → the pool: the list closes and the page opens.
  assert.match(KT_MACHINES, /onOpenPool = \{ listingHypervisors = false; managing = it \}/);
  assert.match(KT_HYPERVISORS, /Manage\.lastLooked\(settings, row\.address\)\?\.let \{ HypervisorWords\.updated\(relative\(it\)\.toString\(\)\) \} \?: HypervisorWords\.NEVER_OPENED/);
  assert.match(bare(KT_SCREEN), /PoolWatch\.Phase\.Live -> watch\.currentLine/);
  assert.match(KT_MODEL, /fun lookedAt\(time: String\) = "Updated \$time"/);
  // The socket closes when the app stops, said as such.
  assert.match(bare(KT_SCREEN), /if \(event == Lifecycle\.Event\.ON_STOP\) watch\.stop\(\)/);
});

test('both phones: the same sections, in the same order', () => {
  // The kinds are listed in the order each enum declares them.
  assert.match(IOS_MODEL, /enum Kind: String, CaseIterable(?:, Codable)? \{\s*case pool, host, vm, sr\s*\}/);
  assert.match(KT_MODEL, /enum class Kind\(val raw: String\) \{ POOL\("pool"\), HOST\("host"\), VM\("vm"\), SR\("sr"\) \}/);
  // A component's page: what it is, how it is, what it can do.
  const ios = bare(IOS_SCREEN);
  const iosOrder = ['whatSection(c)', 'howSection(c)', 'doSection(c)'].map((s) => ios.indexOf(s));
  assert.deepEqual([...iosOrder].sort((a, b) => a - b), iosOrder);
  assert.ok(iosOrder[0] > 0);
  const kt = bare(KT_SCREEN);
  const ktOrder = ['SectionHead(Manage.Words.whatItIs)', 'SectionHead(Manage.Words.howItIs)', 'SectionHead(Manage.Words.whatItCanDo)'].map((s) => kt.indexOf(s));
  assert.deepEqual([...ktOrder].sort((a, b) => a - b), ktOrder);
  assert.ok(ktOrder[0] > 0);
  // The same facts on that page, by the same labels.
  for (const label of ['"Kind"', '"Where"', '"Address"', '"State"']) {
    assert.ok(ios.includes(`fact(${label}`), `iOS has no ${label} fact`);
    assert.ok(kt.includes(`Fact(${label}`), `Android has no ${label} fact`);
  }
  // And the change to the policy is on the pool's page on both, for an admin.
  assert.match(ios, /if settings\.showsAdmin \{\s*NavigationLink \{\s*AddHypervisorView/);
  assert.match(kt, /if \(admin == true\) \{[\s\S]{0,200}?OpenRow\(Manage\.Words\.changePolicy\)/);
});

test('both phones: a pool the phone could not reach is read through one of your machines, and says which and when', () => {
  // ON 5G the page sat at "Connecting to 10.10.10.230…" and then gave a bare
  // network error; then it said why; now ("Both, in that order") it loads
  // through a machine that holds the pool's token. A socket that never
  // opened is a pool this phone could not reach, and goes to the fleet; one
  // that opened and then went is still "ended". docs/manage.md, "From away".
  const ios = bare(IOS_WATCH);
  assert.match(ios, /try await link\.open\(\)\s*\} catch XOLink\.Failure\.wrongCertificate \{[\s\S]{0,300}?\} catch \{[\s\S]{0,220}?await readThrough\(after: error\.localizedDescription\)[\s\S]{0,40}?\}\s*if !relayingNow \{ early\.cancel\(\) \}\s*reached = true/);
  // A wrong certificate drops an ask under way with it, so a machine's late
  // page never covers it.
  assert.match(ios, /catch XOLink\.Failure\.wrongCertificate \{\s*early\.cancel\(\)\s*if stale\(\) \{ return \}\s*generation \+= 1/);
  // AND NOT ONLY AFTER THE SOCKET'S WHOLE DEADLINE: a machine is asked as
  // well once the socket has had directFirst, and the socket's answer, when
  // it comes, takes over from the machine's. Asked for: "why does connecting
  // and loading info take so long".
  assert.match(ios, /static let directFirst: Duration = \.milliseconds\(2500\)/);
  assert.match(ios, /try\? await Task\.sleep\(for: PoolWatch\.directFirst\)[\s\S]{0,200}?!self\.reached, self\.phase == \.connecting else \{ return \}\s*await self\.readThrough\(after: Manage\.Words\.notYet\)/);
  assert.match(ios, /generation \+= 1\s*polling\?\.cancel\(\)\s*polling = nil\s*via = nil[\s\S]{0,80}?snapshot = next/);
  // All at once on the one socket: the object types in a task group.
  assert.match(ios, /withThrowingTaskGroup[\s\S]{0,120}?for type in Manage\.objectTypes \{\s*group\.addTask \{ XOLink\.Answer\(value: try await link\.call\("xo\.getAllObjects"/);
  assert.match(ios, /if reached \{\s*phase = \.stopped\(Manage\.Words\.lost\(reason\), retry: true\)\s*\} else \{\s*Task \{ await readThrough\(after: reason\) \}/);
  // Its own deadline, and only while the socket is still opening.
  assert.match(bare(IOS_LINK), /asyncAfter\(deadline: \.now\(\) \+ timeout\) \{ \[weak self\] in\s*guard let self, self\.lock\.withLock\(\{ self\.opening != nil \}\) else \{ return \}/);
  const kt = bare(KT_WATCH);
  assert.equal((kt.match(/readThrough\(e\.message \?: "it did not answer"\)/g) ?? []).length, 2);
  assert.ok(kt.indexOf('readThrough(e.message') < kt.indexOf('link = opened'), 'only before the socket is open');
  // The same early ask on Android, the same concurrent reads, and the same
  // takeover; an ask already under way is left to finish rather than
  // cancelled into "none of your machines could read it".
  assert.match(kt, /const val DIRECT_FIRST_MS = 2_500L/);
  assert.match(kt, /delay\(DIRECT_FIRST_MS\)\s*if \(generation == mine && !reached && phase == Phase\.Connecting\) readThrough\(Manage\.Words\.notYet\)/);
  assert.equal((kt.match(/if \(!relayingNow\) early\.cancel\(\)/g) ?? []).length, 3);
  assert.match(kt, /WRONG_CERTIFICATE\) \{\s*early\.cancel\(\)\s*generation\+\+\s*phase = Phase\.Stopped\(Manage\.Words\.wrongCertificate/);
  assert.match(kt, /Manage\.objectTypes\.map \{ type ->\s*async \{ opened\.call\("xo\.getAllObjects"/);

  // SEALED TO A KEY MADE FOR THE ONE LOOK, under the AAD the host seals with;
  // the table's row is checked against seal.js above and on both phones.
  assert.match(ios, /let key = Seal\.newKey\(\)[\s\S]{0,120}?fleet\.xolook\(address, reply: key\.publicKey\)[\s\S]{0,300}?Seal\.open\(key, aad: Seal\.xolookAAD\(address: address\)/);
  assert.match(kt, /val key = Seal\.newKey\(\)[\s\S]{0,120}?xolook\(address, key\.publicKey\)[\s\S]{0,300}?Seal\.open\(key, Seal\.xolookAad\(address\), sealed\)/);
  // NEVER "WATCHING NOW" THROUGH A MACHINE: it is read on a timer (C-5).
  assert.match(ios, /guard let via else \{ return Manage\.Words\.watching \}\s*return Manage\.Words\.through\(via/);
  assert.match(kt, /val host = via \?: return Manage\.Words\.watching[\s\S]{0,200}?return Manage\.Words\.through\(host, time\)/);
  // Its actions go the same way, and are never held for later.
  assert.match(ios, /if via != nil, let fleet, phase == \.live \{\s*return await runThrough\(fleet, method, params, done: done\)/);
  assert.match(kt, /if \(via != null && phase == Phase\.Live\) return runThrough\(method, params, done\)/);
  assert.match(bare(read('apps/ios/Fleetwright/Fleet.swift')), /intent\("xoact", params: \["address": address, "method": method, "args": args\],\s*idempotencyKey: "app-/);
});

test('a page read through a machine opens under the AAD the machine seals it with', async () => {
  const { xolookAad } = await import('../src/fleet/seal.js');
  assert.deepEqual(TABLE.xolookAad, ['xo.lan', xolookAad('xo.lan')]);
});

test('both phones keep the routers’ key a policy job seals back, beside the pool’s token, and show the routers on the pool’s page', async () => {
  // docs/hypervisors.md, "Watching the edge routers". Asked for: "Why is
  // there no live info of opnsense in the app to help trouble shoot this?"
  const { xosetupWatchAad } = await import('../src/fleet/seal.js');
  assert.deepEqual(TABLE.xosetupWatchAad, ['0123456789ab', 'xo.lan', xosetupWatchAad('0123456789ab', 'xo.lan')]);
  const iosPolicy = bare(read('apps/ios/Fleetwright/AddHypervisorView.swift'));
  assert.match(iosPolicy, /state\.state == "done", let sealed = state\.watch, let policyJob,\s*XOSetupHandoff\.keepEdgeKey\(sealed, job: job, address: policyJob\.address, key: policyJob\.reply\) \{\s*_ = await XOSetupHandoff\.keepInFleet/);
  const ktPolicy = bare(read('apps/android/app/src/main/java/network/thetech/fleetwright/HypervisorSheet.kt'));
  assert.match(ktPolicy, /XoHandoff\.keepEdgeKey\(settings, watch, id, address\.trim\(\), key\)\s*\) \{\s*XoHandoff\.keepInFleet\(settings, fleet, address\.trim\(\)\)/);
  // AND THE KEY IT OPENS WITH OUTLIVES APPLY. Apply let go of the key it read
  // the pool with, the done job reached for that same key, found none, and the
  // routers' key was never kept on Android. Whatever the done job reads, Apply
  // must not clear it.
  const doneKey = /val key = (\w+)\s*if \(policy && r\.xosetup\.state == "done"/.exec(ktPolicy)?.[1];
  assert.ok(doneKey, 'the done job names the key it opens the routers’ key with');
  const applied = /if \(r\.ok\) \{[^}]*?applied = true[^}]*\}/.exec(ktPolicy)?.[0] ?? '';
  assert.ok(applied, 'Apply’s success branch');
  assert.ok(!new RegExp(`\\b${doneKey} = null`).test(applied), `Apply clears ${doneKey}, which the done job needs`);
  // Kept under `edge` in the record, the name the box reads (xo-pools.js, edgeKey).
  assert.match(bare(read('apps/ios/Fleetwright/XOSetupHandoff.swift')), /record\["edge"\] = \["key": edgeKey, "secret": secret, "pin": pin, "routers": routers\]/);
  assert.match(bare(read('apps/android/app/src/main/java/network/thetech/fleetwright/XoHandoff.kt')), /record\.put\("edge", JSONObject\(\)\.put\("key", edgeKey\)\.put\("secret", secret\)\.put\("pin", pin\)\.put\("routers", routers\)\)/);
  // The card, under the status, on both; only once the fleet was asked, and not from a coordinator too old to say.
  assert.match(bare(IOS_SCREEN), /statusCard\s*\.fleetRow\(\)\s*if edgesAsked && edgesKnown \{\s*edgeCard/);
  assert.match(bare(KT_SCREEN), /StatusCard\(watch, masters, onSetUpAgain = [^\n]*\)\s*if \(edgesAsked && edgesKnown\) EdgeCard\(edges, empty = if \(edgesFailed\) Manage\.Words\.edgeUnasked else Manage\.Words\.edgeNobody\) \{ showingEdges = true \}/);
  // MEASURED (edge-router.js): the way out with its numbers, names by count
  // and what was refused most, and a machine that cannot listen, on both: on
  // the routers' own page, which the card on the pool's page opens, since the
  // card says one word per router (docs/reviews/copy-2026-11-06.md, 113).
  for (const [screen, who] of [[bare(IOS_SCREEN), 'iOS'], [bare(KT_SCREEN), 'Android']]) {
    for (const word of ['edgeWayOut', 'edgeNames', 'edgeRefused', 'edgeNotListening']) assert.ok(screen.includes(`Manage.Words.${word}`), `${who} does not draw ${word}`);
  }
  assert.match(bare(IOS_SCREEN), /if edges\.listening == false \{\s*Text\(Manage\.Words\.edgeNotListening\)[\s\S]*?Design\.Palette\.attention/, 'iOS: not listening is said in the attention tone');
  assert.match(bare(KT_SCREEN), /if \(e\.listening == false\) Text\(Manage\.Words\.edgeNotListening, style = Design\.Style\.label, color = Design\.Palette\.attention\.now\)/);
});

test('a quiet router is said as quiet, and a count not read as not read, in the same words on both phones', () => {
  // ASKED FOR, from a screenshot of a pool with no machines behind its
  // routers: "Answering names", "0 DHCP leases", "No log lines from it yet"
  // read as a card that was broken or unfinished, when every one was the
  // truth of a router nothing had asked anything. The words now say the
  // quiet case as quiet, say what is not known as not known (a lease count
  // that was not read used to vanish, which is "nothing" by C-5's rule),
  // and put the way out first, since it is what the machines behind the
  // router have or have not. Since then the sentences became a row's words
  // (docs/reviews/copy-2026-11-06.md, 113); the rule is the same.
  const ios = bare(IOS_MODEL);
  const kt = bare(read('apps/android/app/src/main/java/network/thetech/fleetwright/Manage.kt'));
  for (const words of [
    'DNS up',
    'Leases: Unknown',
    'No leases',
    '1 lease',
    'No log lines received',
    ', no loss',
    'Internet up · ',
  ]) {
    assert.ok(ios.includes(words), `iOS: ${words}`);
    assert.ok(kt.includes(words), `Android: ${words}`);
  }
  // The count not read is drawn, not skipped: no phone guards the line on the count being there.
  const iosRows = bare(IOS_SCREEN);
  const ktRows = bare(KT_SCREEN);
  assert.ok(/Text\(Manage\.Words\.edgeLeases\(r\.leases\)\)/.test(iosRows), 'iOS draws the lease line whatever the count');
  assert.ok(/Text\(Manage\.Words\.edgeLeases\(r\.leases\),/.test(ktRows), 'Android draws the lease line whatever the count');
  assert.ok(!/if let n = r\.leases/.test(iosRows) && !/r\.leases\?\.let/.test(ktRows), 'neither phone hides a count it does not have');
  // The way out before the names, on both.
  for (const [rows, who] of [[iosRows, 'iOS'], [ktRows, 'Android']]) {
    const wayOut = rows.indexOf('Manage.Words.edgeWayOut(');
    const names = rows.indexOf('Manage.Words.edgeNames(');
    assert.ok(wayOut > 0 && names > wayOut, `${who}: the way out is drawn before the names`);
  }
});

// AN EDGE ROUTER WITH LESS MEMORY THAN IT NEEDS, and the one button that
// rebuilds it. Reported from a running pool: "fleetwright-edge needs at least
// 4GB of ram otherwise it crashes"; and then, since a router already there
// was only rebuilt on the next Apply, "prompt users to one click fix". The
// box says how much each router has and needs (edge-watch.js, `memory` and
// `needs`); these four hold what the phones do with the two numbers.

const KT_FLEET = read(`${KT_DIR}/Fleet.kt`);
const KT_SHEET = read(`${KT_DIR}/HypervisorSheet.kt`);
const IOS_FLEET = read('apps/ios/Fleetwright/Fleet.swift');
const IOS_POLICY = read('apps/ios/Fleetwright/AddHypervisorView.swift');

/**
 * A sentence as a person reads it, with `{}` wherever the phone puts a value
 * in: Swift's `\(…)`, which nests, and Kotlin's `${…}` and `$name`.
 *
 * @param {string} literal
 */
function withHoles(literal) {
  let out = '';
  for (let i = 0; i < literal.length; i += 1) {
    if (literal.startsWith('\\(', i)) {
      let depth = 1;
      i += 2;
      while (i < literal.length && depth > 0) {
        if (literal[i] === '(') depth += 1;
        if (literal[i] === ')') depth -= 1;
        i += 1;
      }
      i -= 1;
      out += '{}';
    } else if (literal.startsWith('${', i)) {
      i = literal.indexOf('}', i);
      out += '{}';
    } else if (literal[i] === '$' && /\w/.test(literal[i + 1] ?? '')) {
      while (/\w/.test(literal[i + 1] ?? '')) i += 1;
      out += '{}';
    } else {
      out += literal[i];
    }
  }
  return out;
}

test('both phones say a router short of memory in the same words, and what the rebuild costs once', () => {
  const ios = bare(IOS_MODEL);
  const kt = bare(KT_MODEL);
  const iosShort = /static func edgeShort\(_ name: String, memory: Double, needs: Double\) -> String \{\s*"([^\n]*)"\s*\}/.exec(ios)?.[1];
  const ktShort = /fun edgeShort\(name: String, memory: Long, needs: Long\) =\s*"([^\n]*)"/.exec(kt)?.[1];
  const iosFix = /static func edgeFix\(needs: Double\) -> String \{ "([^\n]*)" \}/.exec(ios)?.[1];
  const ktFix = /fun edgeFix\(needs: Long\) = "([^\n]*)"/.exec(kt)?.[1];
  assert.ok(iosShort && ktShort && iosFix && ktFix, 'both phones have the sentence and the button');
  // The router by name, what it has, what it needs, and why that matters.
  assert.equal(withHoles(iosShort), '{} has {} of memory and needs {}. It crashes with less.');
  assert.equal(withHoles(ktShort), withHoles(iosShort));
  // The button is named for what it does, and with how much.
  assert.equal(withHoles(iosFix), 'Rebuild it with {}');
  assert.equal(withHoles(ktFix), withHoles(iosFix));
  // Every size through the one formatter the table holds both phones to
  // (`bytes` in manage.json), so 2 GiB and 4 GiB are those words on both.
  for (const [literal, sizes, who] of [[iosShort, 2, 'iOS'], [iosFix, 1, 'iOS'], [ktShort, 2, 'Android'], [ktFix, 1, 'Android']]) {
    assert.equal((literal.match(/Manage\.bytes\(/g) ?? []).length, sizes, `${who}: ${literal}`);
  }
  // WHAT IT COSTS is the line a rebuild already had, drawn from where it is
  // kept: written once on each phone, so the two places cannot drift apart.
  const cost = 'Builds a fresh one. Machines have no internet access while it starts.';
  assert.equal(IOS.split(`"${cost}"`).length - 1, 1, 'iOS writes the cost once');
  assert.equal(ANDROID.split(`"${cost}"`).length - 1, 1, 'Android writes the cost once');
  assert.match(bare(IOS_SCREEN), /Text\(Manage\.Words\.edgeFix\(needs: needs\)\)[\s\S]{0,220}?Text\(HypervisorWords\.makeEdgeAgainFooter\)/, 'iOS: the cost under the button');
  assert.match(bare(KT_SCREEN), /QuietButton\(Manage\.Words\.edgeFix\(needs\), onClick = onFix\)\s*Text\(HypervisorWords\.MAKE_EDGE_AGAIN_FOOTER,/, 'Android: the cost under the button');
});

test('a router is short only when both numbers were read, and a missing one draws nothing', () => {
  // C-5. `memory` is null when the hypervisor did not give it, and `needs`
  // from a box before it said: either way cannot tell, and cannot tell is
  // never short. A default of zero for either would call every router short.
  assert.match(bare(IOS_FLEET), /let memory: Double\?\s*let needs: Double\?\s*var short: Bool \{\s*guard let memory, let needs else \{ return false \}\s*return memory < needs\s*\}/);
  const kt = bare(KT_FLEET);
  assert.match(kt, /val short: Boolean get\(\) = memory != null && needs != null && memory < needs/);
  assert.match(kt, /memory = r\.num\("memory"\)\?\.toLong\(\),\s*needs = r\.num\("needs"\)\?\.toLong\(\),/, 'Android reads both as absent or a number, never as zero');
  // The sentence under the card is drawn for the short ones and no other,
  // and not at all while there are none.
  const ios = bare(IOS_SCREEN);
  const iosCluster = bare(IOS_HYPERVISORS);
  for (const [page, who] of [[ios, 'a pool’s page'], [iosCluster, 'a cluster’s page']]) {
    assert.match(page, /let short = edges\?\.routers\.filter \{ \$0\.short \} \?\? \[\]\s*if !short\.isEmpty \{/, `iOS, ${who}`);
  }
  const ktScreen = bare(KT_SCREEN);
  assert.match(ktScreen, /val short = e\?\.routers\?\.filter \{ it\.short \} \?: emptyList\(\)\s*if \(short\.isEmpty\(\)\) return/);
  // And on the router's own page it is the first thing under its name.
  assert.match(ios, /Text\(r\.name\)\s*\.fleetType\(\.bodyStrong\)\s*\.foregroundStyle\(Design\.Palette\.ink\)\s*if r\.short, let memory = r\.memory, let needs = r\.needs \{\s*Text\(Manage\.Words\.edgeShort\(r\.name, memory: memory, needs: needs\)\)\s*\.fleetType\(\.label\)\s*\.foregroundStyle\(Design\.Palette\.attention\)/);
  assert.match(ktScreen, /Text\(r\.name, style = Design\.Style\.bodyStrong, color = Design\.Palette\.ink\.now\)\s*val memory = r\.memory\s*val needs = r\.needs\s*if \(r\.short && memory != null && needs != null\) Text\(Manage\.Words\.edgeShort\(r\.name, memory, needs\), style = Design\.Style\.label, color = Design\.Palette\.attention\.now\)/);
});

test('the rebuild button is drawn only for somebody who can use it', () => {
  // C-2. The sentence is for everybody who sees the card; the button is for
  // whoever the page can send somewhere that works.
  const ios = bare(IOS_SCREEN);
  const iosCluster = bare(IOS_HYPERVISORS);
  // Directly under the card, on both pages that draw it.
  assert.match(ios, /edgeCard\s*\.fleetRow\(\)\s*edgeShort\s*\}/);
  assert.match(iosCluster, /if let card = edgeCard \{\s*card\s*\.fleetRow\(\)\s*edgeShort\s*\}/);
  // The prompt draws its button only when the page offers one.
  assert.match(ios, /if offers, let needs = short\.compactMap\(\{ \$0\.needs \}\)\.max\(\) \{\s*NavigationLink \{\s*fix\(\)\s*\} label: \{\s*Text\(Manage\.Words\.edgeFix\(needs: needs\)\)\s*\.fleetType\(\.body\)\s*\.frame\(minHeight: 44, alignment: \.leading\)/);
  // A POOL THIS PHONE HOLDS: behind the condition the policy row is behind,
  // and into that same screen, for that pool.
  assert.match(ios, /EdgeShortPrompt\(short: short, offers: settings\.showsAdmin\) \{\s*AddHypervisorView\(settings: settings, policyFor: pool\.address, fixEdge: true\)/);
  assert.match(ios, /if settings\.showsAdmin \{\s*NavigationLink \{\s*AddHypervisorView\(settings: settings, policyFor: pool\.address\)/);
  // A CLUSTER THAT SAYS ITS ROUTER IS THERE: where Make the edge router
  // again is, and to the very setup that row opens.
  assert.match(iosCluster, /if row\.proxmox, case let \.there\(_, blocks, pair\)\? = row\.fleet\?\.edge \{\s*EdgeShortPrompt\(short: short, offers: true\) \{\s*edgeAgain\(blocks: blocks, pair: pair\)\s*\}/);
  assert.match(iosCluster, /action\(HypervisorWords\.makeEdgeAgain, HypervisorWords\.makeEdgeAgainFooter, "shield\.lefthalf\.filled"\) \{\s*edgeAgain\(blocks: blocks, pair: pair\)\s*\}/);
  assert.match(iosCluster, /func edgeAgain\(blocks: Bool, pair: Bool\) -> AddProxmoxView \{\s*AddProxmoxView\(settings: settings, startNode: HypervisorAddress\.node\(row\.address\), startOptions: ProxmoxOptions\(edge: true, edgeBlock: blocks \? true : nil, edgeAgain: true, edgePair: pair \? true : nil\)\)/);
  // ANYWHERE ELSE, the sentence alone: a pool this phone holds no token for.
  assert.match(iosCluster, /\} else \{\s*EdgeShortPrompt\(short: short, offers: false\) \{ EmptyView\(\) \}/);
  // And those three are every place iOS draws it.
  const iosDrawn = [...bare(IOS).matchAll(/EdgeShortPrompt\(short: short, offers: ([^)]*)\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(iosDrawn, ['false', 'settings.showsAdmin', 'true']);

  const kt = bare(KT_SCREEN);
  const ktCluster = bare(KT_HYPERVISORS);
  assert.match(kt, /if \(onFix != null && needs != null\) \{\s*(?:\/\/[^\n]*\n\s*)*QuietButton\(Manage\.Words\.edgeFix\(needs\), onClick = onFix\)/);
  // The pool's page: under the card, for an admin, as the policy row is.
  assert.match(kt, /\{ showingEdges = true \}\s*if \(edgesAsked && edgesKnown\) EdgeShortPrompt\(edges, onFix = if \(admin == true\) onFixEdge else null\)/);
  assert.match(kt, /if \(admin == true\) \{[\s\S]{0,200}?OpenRow\(Manage\.Words\.changePolicy\)/);
  assert.match(bare(KT_MACHINES), /fixEdgeFor\?\.let \{ pool ->\s*key\("fix-edge\/\$pool"\) \{\s*HypervisorSheet\(settings, policyFor = pool, fixEdge = true, onDismiss = \{ fixEdgeFor = null \}\)/);
  // The cluster's page: under the card, where the row that makes it again
  // is, through the callback that row uses and as the router is now.
  assert.match(ktCluster, /EdgeCard\(edges, empty = ""\) \{ showingEdge = true \}\s*\}\s*EdgeShortPrompt\(edges, onFix = if \(row\.proxmox && edge != null && edge\.there\) \(\{ onMakeEdge\(true, edge\.blocks, edge\.pair\) \}\) else null\)/);
  assert.match(ktCluster, /if \(edge\.there\) HypervisorWords\.MAKE_EDGE_AGAIN_FOOTER else null,\s*\) \{ onMakeEdge\(edge\.there, edge\.blocks, edge\.pair\) \}/);
  // And those two are every place Android draws it.
  const ktDrawn = (bare(ANDROID).match(/(?<!fun )EdgeShortPrompt\(/g) ?? []).length;
  assert.equal(ktDrawn, 2);
});

test('the rebuild goes by itself only with a router there, its switch on and nothing to refuse, and otherwise opens the form with why', () => {
  // "One click": the tap on the pool's page and the sign-in are the asking.
  // The choice is the pool as it stands, since the box rebuilds a short
  // router on any Apply, so nothing is switched on for it, and Apply's own
  // function sends it. When it cannot go, the form, with one line on why.
  const ios = bare(IOS_POLICY);
  const kt = bare(KT_SHEET);
  assert.match(ios, /\} else if fixEdge \{\s*if choice\.edge, choice\.problem\(in: opened\) == nil, opened\.edge\(on: choice\.egress\) != nil \{\s*straightThrough = true\s*await applyPolicy\(opened, job: job\)\s*\} else \{\s*result = straightRefusal\(opened\)\s*failed = false\s*\}/, 'iOS');
  assert.match(kt, /\} else if \(policy && fixEdge && c != null\) \{\s*if \(c\.edge && XoPolicy\.edgeOn\(opened, c\.egress\) != null && XoPolicy\.problem\(opened, c\) == null\) \{\s*straight = true\s*applyChoice\(r\.xosetup\)\s*\} else \{\s*straightNote = straightRefusal\(/, 'Android');
  // It changes nothing in the choice: no line that reads it writes one.
  assert.doesNotMatch(ios, /fixEdge[^\n]*choice\.\w+ = /);
  assert.doesNotMatch(kt, /fixEdge[^\n]*\.copy\(/);
  // Why not, in the same words: the machine cannot build a router at all,
  // or found none where it looked, or would refuse the choice as it stands.
  for (const why of [
    'needs an update to do this. Choose below instead.',
    ' found no edge router on ',
    '’s uplink. Choose below.',
    'Not done by itself: ',
  ]) {
    assert.ok(ios.includes(why), `iOS says why not: ${why}`);
    assert.ok(kt.includes(why), `Android says why not: ${why}`);
  }
  // Android's refusal is told which errand it is refusing, so a router's
  // rebuild is never answered in the words for the pool's own machine.
  assert.match(kt, /straightNote = straightRefusal\([^\n]*fixEdge = true, canEdge = canEdge\)/);
});
