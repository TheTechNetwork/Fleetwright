// What both phones say a machine's sessions, and each session, can reach on
// the internet (docs/egress.md, src/fleet/protocol/egress.js).
//
//   node --test test/egress-in-apps.test.js
//
// A read of the sources, not a run: the Swift and the Kotlin compile only in
// CI, and each phone's own test (EgressTests.swift, EgressTest.kt) runs the
// choice of row and line. What this holds:
//
//   1. THE SAME WORDS ON BOTH PHONES. Every sentence a person reads about it,
//      in Egress.swift and Egress.kt, as the build contract's §5 fixed them:
//      the machine page's section, row and sentence, the session's line and
//      New session's. A phone that drifted by a word would tell two people
//      holding two phones two different things about the same machine.
//   2. EVERY WORD A MACHINE CAN SEND, HANDLED ON BOTH. Each of EGRESS_FACTS
//      and each reason a phone words (`docker`, `args`) is named in both
//      files, and Android keeps exactly the protocol's lists when it reads a
//      machine's report, so a word the protocol adds fails here first rather
//      than reading as Unknown on one phone and something else on the other.
//   3. THE SESSION'S LINE IS NEVER DROPPED ON THE WAY: every Android caller
//      of the session's page hands it the machine's word, without which the
//      line is silently never drawn.
//
// The observe and docker words are here although no machine sends them yet:
// both phones word every fact the protocol fixes, so the day a machine sends
// one there is nothing to ship first. An interpolation is read as `{}`
// whatever it names, so renaming a variable changes nothing here and
// changing a sentence does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { EGRESS_FACTS, EGRESS_SOURCES, EGRESS_WHY, SEEN_WHY, SEEN_WOULD, ALLOWED_BY, EGRESS_ALLOW_PROTOCOL, ALLOW_KINDS, ALLOW_SCOPES, EGRESS_LAN_PROTOCOL, LAN_SWITCH } from '../src/fleet/protocol/egress.js';
import { iosSources } from './helpers/ios-sources.js';
import { androidSources } from './helpers/android-sources.js';

const IOS_FILE = 'apps/ios/Fleetwright/Egress.swift';
const ANDROID_FILE = 'apps/android/app/src/main/java/network/thetech/fleetwright/Egress.kt';

/** A phone's Egress file. The iOS one arrives in its own pull request, merged before this one. */
function source(/** @type {string} */ path) {
  assert.ok(existsSync(path), `${path} is missing: the words live there on that phone`);
  return readFileSync(path, 'utf8');
}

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

// The words as fixed (CONTRACT §5), `{}` where the phone puts the machine's
// name. The em dash is the product's joint between a thing and its
// qualification (CLAUDE.md, "The one rule we do not follow").
const WORDS = [
  // E1-E6: the machine page's section and its row.
  'Internet for sessions',
  'Limited', 'Watched', 'Open', 'No sandbox', 'Unknown',
  // E7, E19, E8, E20, E21, E9, E10: the sentence under the row.
  'Sessions here reach only the sites allowed for them.',
  'Nothing through this machine’s proxy is blocked yet; each session lists what a list would block.',
  'Sessions here can reach any site on the internet.',
  'Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman.',
  'Sessions here can reach any site: this machine’s configuration gives them network access of their own.',
  'Sessions here run without a container, so nothing here limits what they reach.',
  'This machine has not said what its sessions can reach. Update fleetwright on it.',
  // E11, E22: the mechanism, once, where something limits or watches.
  'Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only.',
  'A tool that skips the proxy, like ssh, cannot reach the internet here, even while nothing is blocked.',
  // E12-E18: a session's page.
  'Internet: limited',
  'Internet: watched',
  'Internet: open',
  'Internet: not limited',
  'Internet: unknown',
  'Internet: open — started before this machine limited it, and limited when it restarts',
  'Internet: limited — started before this machine opened it, and open when it restarts',
  // S1a-S1e: New session, beside the permission mode.
  'Internet: limited on {}',
  'Internet: watched on {}',
  'Internet: open on {}',
  'Internet: not limited — {} runs sessions without a container',
  'Internet: unknown on {}',
];

test('both phones say every sentence about what sessions reach on the internet in the same words', () => {
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const said = literals(source(path));
    for (const words of WORDS) assert.ok(said.has(words), `${name} does not say "${words}" in ${path}`);
  }
});

test('both phones handle every word a machine can send, and Android reads exactly the protocol’s', () => {
  // The reasons a phone words; `machines` is reserved and said as plain open.
  const worded = EGRESS_WHY.filter((w) => w !== 'machines');
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const src = source(path);
    for (const word of [...EGRESS_FACTS, ...worded]) {
      // A quoted word, or an enum case of that name in Swift.
      assert.match(src, new RegExp(`"${word}"|\\bcase \\.?${word}\\b`), `${name} does not handle "${word}" in ${path}`);
    }
  }
  /** The quoted words in the list after `marker`. */
  const list = (/** @type {string} */ src, /** @type {string} */ marker) => {
    const at = src.indexOf(marker);
    assert.ok(at >= 0, `${marker} is gone from Egress.kt`);
    const m = /listOf\(([^)]*)\)/.exec(src.slice(at));
    return [...String(m?.[1]).matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  };
  const K = source(ANDROID_FILE);
  assert.deepEqual(list(K, 'val FACTS'), [...EGRESS_FACTS]);
  assert.deepEqual(list(K, 'val SOURCES'), [...EGRESS_SOURCES]);
  assert.deepEqual(list(K, 'val WHYS'), [...EGRESS_WHY]);
});

// SITES REACHED (protocol 30, docs/egress.md "What is recorded"): the
// machine's row (E23 to E29), the Sites page (W1 to W21), a site's page (X1
// to X19) and a session's line (SL1 to SL3), as the round-3 plan fixed them,
// with the singular forms each count needs and one group title for an
// address the fleet does not know.
const SITE_WORDS = [
  // E23, E27-E29; E24-E26 as their parts.
  'Sites reached', 'None yet', 'Unknown', 'Not recorded',
  '1 site', '{} sites', '{} · {} blocked', '{} · {} would be blocked',
  // W2-W8.
  '{} blocked the one site its sessions asked for.',
  '{} blocked {} of the {} sites its sessions asked for.',
  '{} let through every site its sessions asked for.',
  'Nothing is blocked on {} yet. A limit would block the one site its sessions asked for.',
  'Nothing is blocked on {} yet. A limit would block {} of the {} sites its sessions asked for.',
  'Nothing is blocked on {} yet, and a limit would block none of the sites its sessions asked for.',
  '{} has not said which sites its sessions reached. Update fleetwright on it.',
  '{} is not recording sites: it could not build the part that records them. Whoever runs it can see why in its log.',
  'No session of yours on {} has asked for a site yet.',
  'No session on {} has asked for a site yet.',
  // W9-W11.
  'Your sessions', '{}’s sessions', 'Someone else’s sessions', 'Started on the machine itself',
  // W12-W16.
  '1 time', '{} times', '{} · {} · {}', '{} · plain HTTP · {} · {}', 'plain HTTP · {} · {}',
  'Allowed', 'Blocked', 'Would be blocked',
  // W17-W21.
  '1 more site is kept on {} and not shown here.',
  '{} more sites are kept on {} and not shown here.',
  '1 more was reached and not kept: the record keeps 512 sites a person.',
  '{} more were reached and not kept: the record keeps 512 sites a person.',
  'As of {}',
  'How this list is made',
  'Each site is a name a session asked this machine’s proxy for. Sites are kept for 30 days after they were last asked for, and only you and the people who run this machine see the ones your sessions asked for. A tool that skips the proxy, like ssh, is not listed.',
  // X1-X19.
  'Status',
  'Always allowed: Claude needs it.',
  'Allowed on every machine that limits sessions.',
  'Allowed in this machine’s own settings.',
  'Allowed for the engines these sessions use.',
  'Not on the list of sites sessions here may reach.',
  'Not listed for plain HTTP here. Over HTTPS it is treated like any other site.',
  'Asked for on port {}. Only port 443 is reached through this machine, and plain HTTP on port 80.',
  'Asked for by address. Only sites asked for by name can be allowed.',
  'Its name leads to an address sessions are never let reach, such as this machine’s own or another person’s session.',
  'No longer allowed here.',
  'First asked for', 'Last asked for', 'Let through', 'Sessions',
  'Allowing it',
  'On the machine, add {} to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW in /etc/fleetwright.env and restart fleetwright.',
  'On the machine, add {} to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP in /etc/fleetwright.env and restart fleetwright.',
  // SL1-SL3.
  'Sites reached: {}', 'Sites reached: {} · {} blocked', 'Sites reached: {} · {} would be blocked',
];

test('both phones say every sentence about the sites a machine’s sessions reached in the same words', () => {
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const said = literals(source(path));
    for (const words of SITE_WORDS) assert.ok(said.has(words), `${name} does not say "${words}" in ${path}`);
  }
});

// WORDED IN THIS ROUND'S PHONE LAYERS (protocol 33, the machine's own
// network): `lan` is in the protocol from its coordinator layer, which keeps
// it, and both phones word it in theirs. The Android layer, the last of the
// two, empties this. A phone without it says a site refused for it as
// Blocked with no reason, which is true.
const WORDED_LATER = new Set(['lan']);

test('both phones handle every refusal, would-refuse and allowed-by word the fleet can send about a site', () => {
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const src = source(path);
    for (const word of [...SEEN_WHY, ...SEEN_WOULD, ...ALLOWED_BY].filter((w) => !WORDED_LATER.has(w))) {
      assert.match(src, new RegExp(`"${word}"`), `${name} does not handle "${word}" in ${path}`);
    }
  }
});

test('Android: every caller of a session’s page hands it its machine’s word', () => {
  const src = androidSources().replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const calls = [];
  for (let at = src.indexOf('SessionSheet('); at >= 0; at = src.indexOf('SessionSheet(', at + 1)) {
    if (/fun\s+$/.test(src.slice(Math.max(0, at - 8), at))) continue;
    let depth = 0;
    let end = at + 'SessionSheet'.length;
    for (; end < src.length; end += 1) {
      if (src[end] === '(') depth += 1;
      if (src[end] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(at, end + 1));
  }
  assert.ok(calls.length >= 2, 'the session’s page is opened from the list and from a task');
  for (const call of calls) assert.match(call, /\bmachineEgress\s*=/, `a SessionSheet call drops the machine’s word:\n${call.slice(0, 200)}`);
  // And the sites it reached, without which the session's Sites line is
  // silently never drawn (protocol 30).
  for (const call of calls) assert.match(call, /\bmachineSeen\s*=/, `a SessionSheet call drops the machine’s sites:\n${call.slice(0, 200)}`);
  // And what it says of allowing a site (protocol 31), without which the
  // session's Sites page offers no Allow.
  for (const call of calls) assert.match(call, /\bmachineAllow\s*=/, `a SessionSheet call drops what the machine allows:\n${call.slice(0, 200)}`);
});

// ── Allowing a site from the phone (protocol 31) ──────────────────────────
//
// The same words on both phones (A1 to A21), every word the protocol fixes
// for it handled on both, the first protocol each offers it from the same,
// and the request signed for its machine: sent with the machine named, which
// is what makes each phone sign it (DeviceSigning), and never among the
// verbs a phone leaves unsigned or puts in a delegation.

const ALLOW_WORDS = [
  'Allow for my sessions', 'Allow for everyone on {}',
  'Sessions already running reach it within a few seconds of allowing it.',
  'Allow {}?',
  'Your sessions on {}, the ones running now included, will reach {}. Whatever they send it leaves the machine.',
  'Your sessions on {}, the ones running now included, will reach {} over plain HTTP, which anybody on the way can read and change.',
  'Every person’s sessions on {}, the ones running now included, will reach {}. Whatever they send it leaves the machine.',
  'Every person’s sessions on {}, the ones running now included, will reach {} over plain HTTP, which anybody on the way can read and change.',
  'Allow',
  'Stop allowing for my sessions', 'Stop allowing for everyone', 'Stop allowing {}?',
  'Sessions on {} will be refused {} again, and a connection to it that is open now is closed.',
  'Stop allowing', 'Asking {}…',
  'Allowed from a phone for everyone on this machine.',
  'Allowed from a phone for your sessions here.',
  'Allowed from a phone for this person’s sessions here.',
  '{} runs a release from before a site could be allowed from a phone.',
  'Allowed from a phone', 'For everyone', 'For your sessions', 'For {}’s sessions', 'For someone else’s sessions',
  '1 more is allowed and not shown here.', '{} more are allowed and not shown here.', ' · plain HTTP',
];

test('both phones say every sentence about allowing a site in the same words', () => {
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const said = literals(source(path));
    for (const words of ALLOW_WORDS) assert.ok(said.has(words), `${name} does not say "${words}" in ${path}`);
    assert.doesNotMatch([...said].filter((w) => ALLOW_WORDS.includes(w)).join('\n'), /—/, `${name}: a new sentence joins two clauses with a dash`);
  }
});

test('both phones offer Allow from the same protocol, send every word the verb takes, and sign it for its machine', () => {
  const I = source(IOS_FILE);
  const K = source(ANDROID_FILE);
  assert.match(I, new RegExp(`static let since = ${EGRESS_ALLOW_PROTOCOL}\\b`));
  assert.match(K, new RegExp(`const val SINCE = ${EGRESS_ALLOW_PROTOCOL}\\b`));
  for (const [name, src] of [['iOS', I], ['Android', K]]) {
    for (const word of [...ALLOW_KINDS, ...ALLOW_SCOPES]) assert.match(src, new RegExp(`"${word}"`), `${name} does not say "${word}"`);
  }
  // Sent with the machine named, which is what makes each phone sign it.
  assert.match(iosSources(), /intent\("egressallow", params: \["site": site, "kind": kind, "scope": scope, "op": add \? "add" : "remove"\], host: host\)/);
  assert.match(androidSources(), /intent\("egressallow", mapOf\("site" to site, "kind" to kind, "scope" to scope, "op" to if \(add\) "add" else "remove"\), host = host\)/);
  // And never left unsigned, nor delegated.
  for (const [name, list] of [['iOS', /static let unsignedVerbs: Set<String> = \[([^\]]*)\]/.exec(iosSources())?.[1]], ['Android', /val unsignedVerbs = setOf\(([^)]*)\)/.exec(androidSources())?.[1]]]) {
    assert.ok(list !== undefined, `${name} has no list of unsigned verbs`);
    assert.doesNotMatch(String(list), /egressallow/, `${name} sends egressallow unsigned`);
  }
});

test('both phones label a site refused in the feed', () => {
  assert.match(source('apps/ios/Fleetwright/ReasonWords.swift'), /"session\.egress-blocked": "Site blocked",/);
  assert.match(source('apps/android/app/src/main/java/network/thetech/fleetwright/ReasonWords.kt'), /"session\.egress-blocked" to "Site blocked",/);
});

// ── The machine's own network (protocol 33) ───────────────────────────────
//
// The same words on both phones (L1 to L11, X20, W22), the first protocol
// each shows the switch from the same, both positions sent as the verb
// takes them, and the request signed for its machine: sent with the machine
// named, and never among the verbs a phone leaves unsigned.

const LAN_WORDS = [
  'Sessions may reach this network', 'On', 'Off',
  'Sessions here can reach the network this machine is on: its LAN, Tailscale and other private addresses.',
  'Sessions here are refused the network this machine is on: its LAN, Tailscale and other private addresses, even for a site allowed by name.',
  'Let sessions reach this network?',
  'Every person’s sessions on {}, the ones running now included, will reach the devices on its network: your router, other computers, and anything with a private or Tailscale address. A site allowed by name that leads there is reached too.',
  'Let them reach it',
  'Keep sessions off this network?',
  'Sessions on {} will be refused its network again, and a connection to it that is open now is closed.',
  'Keep them off',
  'Its name leads to an address on this machine’s own network, which sessions here are refused unless whoever runs the machine lets them reach it.',
  'on this machine’s own network',
];

test('both phones say every sentence about the machine’s own network in the same words', () => {
  const LAN = new Set(LAN_WORDS);
  for (const [name, path] of [['iOS', IOS_FILE], ['Android', ANDROID_FILE]]) {
    const said = literals(source(path));
    for (const words of LAN_WORDS) assert.ok(said.has(words), `${name} does not say "${words}" in ${path}`);
    assert.doesNotMatch([...said].filter((w) => LAN.has(w)).join('\n'), /—/, `${name}: a new sentence joins two clauses with a dash`);
  }
});

test('both phones show the switch from the same protocol, send both positions, and sign it for its machine', () => {
  const I = source(IOS_FILE);
  const K = source(ANDROID_FILE);
  assert.match(I, new RegExp(`static let since = ${EGRESS_LAN_PROTOCOL}\\b`));
  assert.match(K, new RegExp(`const val SINCE = ${EGRESS_LAN_PROTOCOL}\\b`));
  assert.deepEqual([...LAN_SWITCH], ['on', 'off']);
  assert.match(iosSources(), /intent\("egresslan", params: \["to": on \? "on" : "off"\], host: host\)/);
  assert.match(androidSources(), /intent\("egresslan", mapOf\("to" to if \(on\) "on" else "off"\), host = host\)/);
  for (const [name, list] of [['iOS', /static let unsignedVerbs: Set<String> = \[([^\]]*)\]/.exec(iosSources())?.[1]], ['Android', /val unsignedVerbs = setOf\(([^)]*)\)/.exec(androidSources())?.[1]]]) {
    assert.ok(list !== undefined, `${name} has no list of unsigned verbs`);
    assert.doesNotMatch(String(list), /egresslan/, `${name} sends egresslan unsigned`);
  }
});
