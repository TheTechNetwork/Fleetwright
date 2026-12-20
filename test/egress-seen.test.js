// Which sites each person's sessions asked their proxy for, as the hub keeps
// and reports it (src/core/egress-seen.js, docs/egress.md "What is recorded").
//
//   node --test test/egress-seen.test.js
//
// Against a podman that answers from files the test writes: a proxy's log as
// sandbox/egress/proxy.mjs prints it (test/egress-proxy.test.js holds the
// proxy to those lines), the containers on a person's network and their
// addresses. What is held here: each line taken once however the reads
// overlap; a client address named as a session only when that session is the
// person's; the record's bounds and its thirty days; the file only the
// service account reads; why each site is allowed now; and nothing kept of a
// session or a person the fleet forgot.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { EgressSeen, forgetSeen, SEEN_KEEP_EACH } from '../src/core/egress-seen.js';
import { notRecording } from '../src/core/egress.js';
import { ownerTag } from '../src/core/accounts.js';

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const A = ownerTag(ALICE);
/** An hour ago, on the minute: inside the thirty days the record keeps. */
const T = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;

/**
 * A box: a state directory, a podman that serves each proxy's log from
 * `logs-<tag>` and each person's network from `ps-<tag>` and `ip-<name>`,
 * and the hub's session records.
 * @param {import('node:test').TestContext} t
 * @param {Partial<import('../src/config.js').Config>} [patch]
 */
function box(t, patch = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'egress-seen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = path.join(dir, 'calls.log');
  const bin = path.join(dir, 'podman');
  writeFileSync(bin, `#!/bin/sh
echo "$@" >> ${calls}
for last; do :; done
case "$1" in
  logs) f="${dir}/logs-\${last#agent-egress-proxy-}"; [ -f "$f" ] || { echo "Error: no container with name or ID \\"$last\\" found" >&2; exit 125; }; cat "$f"; exit 0 ;;
  ps) for a; do case "$a" in network=agent-egress-*) cat "${dir}/ps-\${a#network=agent-egress-}" 2>/dev/null ;; esac; done; exit 0 ;;
  container) for a; do [ -f "${dir}/ip-$a" ] && echo "/$a|$(cat "${dir}/ip-$a")"; done; exit 0 ;;
esac
exit 0
`);
  chmodSync(bin, 0o755);
  const stateDir = path.join(dir, 'state');
  mkdirSync(path.join(stateDir, 'egress'), { recursive: true });
  /** @type {Map<string, { createdBy: string|null }>} */
  const records = new Map();
  const cfg = /** @type {any} */ ({ stateDir, podmanBin: bin, sandboxEgress: 'allowlist', sandboxEgressAllow: ['pypi.org'], ...patch });
  const seen = new EgressSeen(cfg, { get: (name) => records.get(name) ?? null });
  return {
    cfg, seen, records, stateDir,
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    /** A person's proxy, with these lines in its log, and these lists. @param {string} tag @param {object[]} lines @param {{ allow?: string[], http?: string[] }} [lists] */
    proxy(tag, lines, { allow = ['api.anthropic.com', 'github.com', 'pypi.org', 'chatgpt.com'], http = [] } = {}) {
      mkdirSync(path.join(stateDir, 'egress', tag, 'lists'), { recursive: true });
      writeFileSync(path.join(stateDir, 'egress', tag, 'lists', 'allow.list'), allow.map((h) => `${h}\n`).join(''));
      writeFileSync(path.join(stateDir, 'egress', tag, 'lists', 'http.list'), http.map((h) => `${h}\n`).join(''));
      writeFileSync(path.join(dir, `logs-${tag}`), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    },
    /** A session container on a person's network, at an address. @param {string} tag @param {string} name @param {string} ip */
    container(tag, name, ip) {
      writeFileSync(path.join(dir, `ps-${tag}`), `${existsSync(path.join(dir, `ps-${tag}`)) ? readFileSync(path.join(dir, `ps-${tag}`), 'utf8') : ''}agent-${name}\n`);
      writeFileSync(path.join(dir, `ip-agent-${name}`), ip);
    },
    file: (/** @type {string} */ tag) => JSON.parse(readFileSync(path.join(stateDir, 'egress', tag, 'seen.json'), 'utf8')),
  };
}

/** A tally line as the proxy prints one. @param {Partial<Record<string, unknown>>} o */
const tally = (o) => ({ t: 'tally', boot: 'b0000001', seq: 1, src: '10.89.201.5', host: 'example.com', port: 443, kind: 'connect', n: 1, r: 0, first: T, last: T, lastRefused: null, why: null, would: null, ...o });
/** A person's entry in the report, by owner. @param {any} report @param {string} owner */
const person = (report, owner) => report.people.find((/** @type {any} */ p) => p.owner === owner);
/** A site in an entry, by host. @param {any} entry @param {string} host */
const site = (entry, host) => entry.sites.find((/** @type {any} */ s) => s.host === host);

test('each line is taken once however reads overlap, the proxy’s other lines are not read as tallies, and minutes add up', async (t) => {
  const b = box(t);
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  b.container(A, 'alice-1', '10.89.201.5');
  b.proxy(A, [
    { t: 'start', boot: 'b0000001', mode: 'allowlist', digest: '0123456789abcdef', allow: 4, http: 0 },
    'agent-egress: 4 sites by CONNECT to 443, 0 by plain HTTP. Accepting connections on 0.0.0.0:3128.',
    // Round 2's refusal line, which has no `t`, and a line cut short.
    '{"src":"10.89.201.5","host":"example.com","port":443,"kind":"connect","why":"unlisted"}',
    '{"t":"tally","boot":"b0000001","seq":',
    tally({ seq: 1, n: 0, r: 2, lastRefused: T, why: 'unlisted' }),
    tally({ seq: 2, host: 'api.anthropic.com', n: 5 }),
  ]);
  await b.seen.ingest();
  // The same lines again, as a read from a little before the last one finds
  // them, and one more minute.
  b.proxy(A, [
    tally({ seq: 1, n: 0, r: 2, lastRefused: T, why: 'unlisted' }),
    tally({ seq: 2, host: 'api.anthropic.com', n: 5 }),
    tally({ seq: 3, n: 0, r: 1, first: T + 60_000, last: T + 60_000, lastRefused: T + 60_000, why: 'unlisted' }),
    { t: 'overflow', boot: 'b0000001', seq: 4, n: 7 },
  ]);
  await b.seen.ingest();
  const alice = person(b.seen.report(), `person.${A}`);
  assert.deepEqual(site(alice, 'example.com'), {
    host: 'example.com', port: 443, kind: 'connect', first: T, last: T + 60_000, n: 0, refused: 3, lastRefused: T + 60_000, why: 'unlisted',
    would: 'unlisted', allowedBy: null, sessions: ['alice-1'],
  });
  assert.equal(site(alice, 'api.anthropic.com').n, 5, 'taken once');
  assert.equal(alice.overflow, 7);
  // The second read began where the first ended, less a little for the clocks.
  const reads = b.calls().filter((c) => c.startsWith('logs '));
  assert.match(reads[0], new RegExp(`^logs agent-egress-proxy-${A}$`));
  assert.match(reads[1], new RegExp(`^logs --since \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z agent-egress-proxy-${A}$`));
});

test('an address is named as a session only when that session is the person’s; any other is kept with no session', async (t) => {
  const b = box(t);
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  // A container on Alice's network whose record is Bob's: never named in hers.
  b.records.set('bobs', { createdBy: `fleet:${BOB}` });
  b.container(A, 'alice-1', '10.89.201.5');
  b.container(A, 'bobs', '10.89.201.6');
  b.proxy(A, [
    tally({ seq: 1, src: '10.89.201.5', host: 'one.example.com' }),
    tally({ seq: 2, src: '10.89.201.6', host: 'two.example.com' }),
    tally({ seq: 3, src: '10.89.201.99', host: 'three.example.com' }),
  ]);
  await b.seen.ingest();
  const alice = person(b.seen.report(), `person.${A}`);
  assert.deepEqual(['one', 'two', 'three'].map((h) => site(alice, `${h}.example.com`).sessions), [['alice-1'], [], []]);
  assert.equal(b.seen.report().people.length, 1, 'and nothing of hers lands in anybody else’s record');
});

test('why each site is allowed, or would be refused, is worked out from the lists as they are when reported, by port and kind', async (t) => {
  const b = box(t);
  b.proxy(A, [
    tally({ seq: 1, host: 'api.anthropic.com' }),
    tally({ seq: 2, host: 'github.com' }),
    tally({ seq: 3, host: 'pypi.org' }),
    tally({ seq: 4, host: 'chatgpt.com' }),
    tally({ seq: 5, host: 'github.com', port: 8443 }),
    tally({ seq: 6, host: 'deb.debian.org', port: 80, kind: 'http' }),
    tally({ seq: 7, host: 'github.com', port: 80, kind: 'http' }),
    tally({ seq: 8, host: '93.184.215.14' }),
  ], { http: ['deb.debian.org'] });
  await b.seen.ingest();
  const alice = person(b.seen.report(), `person.${A}`);
  const of = (/** @type {string} */ host, port = 443, kind = 'connect') => alice.sites.find((/** @type {any} */ s) => s.host === host && s.port === port && s.kind === kind);
  assert.deepEqual([of('api.anthropic.com'), of('github.com'), of('pypi.org'), of('chatgpt.com')].map((s) => [s.allowedBy, s.would]), [
    ['required', null], ['default', null], ['env', null], ['engine', null],
  ]);
  // Listed for a tunnel to 443 is listed for nothing else.
  assert.deepEqual([of('github.com', 8443), of('github.com', 80, 'http'), of('deb.debian.org', 80, 'http'), of('93.184.215.14')].map((s) => [s.allowedBy, s.would]), [
    [null, 'port'], [null, 'unlisted'], ['env', null], [null, 'ip-literal'],
  ]);
});

test('a person’s record keeps 512 sites, the least recently asked for going first and counted; eight sessions a site; thirty days', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T });
  const b = box(t);
  const lines = [];
  for (let i = 0; i < SEEN_KEEP_EACH + 1; i++) lines.push(tally({ seq: i + 1, host: `s${i}.example.com`, first: T + i, last: T + i }));
  for (let i = 0; i < 10; i++) {
    b.records.set(`alice-${i}`, { createdBy: `fleet:${ALICE}` });
    b.container(A, `alice-${i}`, `10.89.201.${10 + i}`);
    lines.push(tally({ seq: SEEN_KEEP_EACH + 2 + i, src: `10.89.201.${10 + i}`, host: 'shared.example.com', first: T + 1000 + i, last: T + 1000 + i }));
  }
  b.proxy(A, lines);
  await b.seen.ingest();
  const alice = person(b.seen.report(), `person.${A}`);
  assert.equal(alice.sites.length, SEEN_KEEP_EACH);
  assert.equal(site(alice, 's0.example.com'), undefined, 'the oldest went');
  assert.equal(site(alice, 's1.example.com'), undefined, 'and the next, to make room for the shared one');
  assert.equal(alice.overflow, 2);
  assert.deepEqual(site(alice, 'shared.example.com').sessions, ['alice-9', 'alice-8', 'alice-7', 'alice-6', 'alice-5', 'alice-4', 'alice-3', 'alice-2'], 'the eight that asked last, last first');

  t.mock.timers.tick(31 * 86_400_000);
  assert.equal(person(b.seen.report(), `person.${A}`).sites.length, 0, 'nobody asked for any of them in thirty days');
});

test('the record is the service account’s alone, written beside itself and renamed into place', async (t) => {
  const b = box(t);
  b.proxy(A, [tally({ seq: 1 })]);
  await b.seen.ingest();
  const file = path.join(b.stateDir, 'egress', A, 'seen.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.join(b.stateDir, 'egress', A)).sort(), ['lists', 'seen.json'], 'nothing half-written left beside it, and not among the lists the proxy reads');
});

test('a machine whose proxy is from before says it is not recording; one with no proxy at all says nothing', async (t) => {
  const b = box(t);
  b.proxy(A, [tally({ seq: 1 })]);
  await b.seen.ingest();
  assert.equal(b.seen.report()?.recording, true);
  notRecording(b.cfg).add(A);
  t.after(() => notRecording(b.cfg).delete(A));
  assert.equal(b.seen.report()?.recording, false);
  const open = box(t, { sandboxEgress: 'open' });
  assert.equal(open.seen.report(), null, 'open: no proxy, so nothing to say, which is not "nothing reached"');
  assert.equal((await box(t, { sandboxEgress: 'observe' }).seen.report())?.recording, true);
});

test('a forgotten session is taken out of every site, and a forgotten person’s record is deleted', async (t) => {
  const b = box(t);
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  b.container(A, 'alice-1', '10.89.201.5');
  b.proxy(A, [tally({ seq: 1 })]);
  await b.seen.ingest();
  b.seen.forgetSession('alice-1');
  assert.deepEqual(site(person(b.seen.report(), `person.${A}`), 'example.com').sessions, []);
  assert.equal(forgetSeen(b.cfg, ALICE), true);
  assert.equal(existsSync(path.join(b.stateDir, 'egress', A, 'seen.json')), false);
  assert.equal(person(b.seen.report(), `person.${A}`), undefined);
  assert.equal(forgetSeen(b.cfg, ALICE), false, 'nothing left to forget');
});

// ── Round 4: sites a phone allowed, and the notice of one refused ──────────
//
// What a phone allowed (src/core/egress-allowed.js) is said as `machine` or
// `me` on the sites it lets through, after what would keep a site allowed
// whatever a phone does. And a session refused a site its list does not
// hold is a notice for its person, once an hour at most, with the rest it
// was refused in between counted (docs/egress.md "Told when a site is
// blocked").

test('a site a phone allowed is said as allowed for everybody or for you, after what keeps it allowed anyway', async (t) => {
  const b = box(t);
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  b.container(A, 'alice-1', '10.89.201.5');
  writeFileSync(path.join(b.stateDir, 'egress', 'machine-allowed.json'), JSON.stringify({ v: 1, https: ['everyone.example.com', 'pypi.org'], http: ['deb.debian.org'] }));
  mkdirSync(path.join(b.stateDir, 'egress', A), { recursive: true });
  writeFileSync(path.join(b.stateDir, 'egress', A, 'allowed.json'), JSON.stringify({ v: 1, https: ['mine.example.com'], http: [] }));
  b.proxy(A, [
    tally({ seq: 1, host: 'everyone.example.com', n: 2 }),
    tally({ seq: 2, host: 'mine.example.com', n: 1 }),
    tally({ seq: 3, host: 'pypi.org', n: 1 }),
    tally({ seq: 4, host: 'deb.debian.org', port: 80, kind: 'http', n: 1 }),
    tally({ seq: 5, host: 'chatgpt.com', n: 1 }),
  ], { allow: ['api.anthropic.com', 'pypi.org', 'chatgpt.com', 'everyone.example.com', 'mine.example.com'], http: ['deb.debian.org'] });
  await b.seen.ingest();
  const alice = person(b.seen.report(), `person.${A}`);
  assert.deepEqual(
    ['everyone.example.com', 'mine.example.com', 'pypi.org', 'deb.debian.org', 'chatgpt.com'].map((h) => site(alice, h).allowedBy),
    ['machine', 'me', 'env', 'machine', 'engine'],
    'pypi.org is in this box’s own settings, which keep it whatever a phone does',
  );
});

test('a session refused a site its list does not hold is a notice once an hour, with the rest it was refused counted into the next', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: T + 120_000 });
  const b = box(t);
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  b.container(A, 'alice-1', '10.89.201.5');
  const refused = (/** @type {number} */ seq, /** @type {string} */ host, /** @type {Record<string, unknown>} */ more = {}) =>
    tally({ seq, host, n: 0, r: 1, lastRefused: T, why: 'unlisted', ...more });
  b.proxy(A, [
    refused(1, 'first.example.com'),
    refused(2, 'second.example.com'),
    // Refused for something a phone cannot allow is not a notice: another
    // port, an address, an address this box never reaches.
    refused(3, 'third.example.com', { port: 8443, why: 'port' }),
    refused(4, '93.184.215.14', { why: 'ip-literal' }),
    refused(5, 'inside.example.com', { why: 'loopback' }),
  ]);
  await b.seen.ingest();
  assert.deepEqual(b.seen.blocked(), [{ name: 'alice-1', site: 'first.example.com', kind: 'https', why: 'unlisted', at: T + 120_000, more: 1 }]);

  // Within the hour: held, and the notice stays as it was.
  t.mock.timers.setTime(T + 30 * 60_000);
  b.proxy(A, [refused(6, 'fourth.example.com'), refused(7, 'fifth.example.com', { port: 80, kind: 'http' })]);
  await b.seen.ingest();
  assert.equal(b.seen.blocked()[0].at, T + 120_000);

  // An hour on, the next refusal is a notice that counts the two held.
  t.mock.timers.setTime(T + 120_000 + 61 * 60_000);
  b.proxy(A, [refused(8, 'sixth.example.com')]);
  await b.seen.ingest();
  assert.deepEqual(b.seen.blocked(), [{ name: 'alice-1', site: 'sixth.example.com', kind: 'https', why: 'unlisted', at: T + 120_000 + 61 * 60_000, more: 2 }]);

  // A session the fleet forgot has no notice, and nobody else's is made of
  // an address on this person's network that is not their session.
  b.seen.forgetSession('alice-1');
  assert.deepEqual(b.seen.blocked(), []);
});

// THE MACHINE'S OWN NETWORK (protocol 33): a site the list holds whose name
// led there is refused as `lan`, in either mode, and its person is told it
// was that, so nobody allows again a site that is allowed.
test('a site refused for this machine’s own network is a notice saying so, in either mode', async (t) => {
  for (const sandboxEgress of ['allowlist', 'observe']) {
    t.mock.timers.enable({ apis: ['Date'], now: T + 120_000 });
    const b = box(t, { sandboxEgress });
    b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
    b.container(A, 'alice-1', '10.89.201.5');
    // Under the allowlist, refused the list's way first and then this
    // machine's own network: the notice names the second, which allowing
    // would not fix. Observe refuses no list, so only the network there.
    const lanTally = tally({ seq: 2, host: 'nas.example.com', n: 0, r: 2, lastRefused: T, why: 'lan' });
    b.proxy(A, sandboxEgress === 'allowlist' ? [tally({ seq: 1, host: 'unlisted.example.com', n: 0, r: 1, lastRefused: T, why: 'unlisted' }), lanTally] : [lanTally], { allow: ['api.anthropic.com', 'nas.example.com'] });
    await b.seen.ingest();
    const more = sandboxEgress === 'allowlist' ? 1 : 0;
    assert.deepEqual(b.seen.blocked(), [{ name: 'alice-1', site: 'nas.example.com', kind: 'https', why: 'lan', at: T + 120_000, more }], sandboxEgress);
    // The record says it was that, for the phone's Sites reached row.
    assert.equal(site(person(b.seen.report(), `person.${A}`), 'nas.example.com').why, 'lan', sandboxEgress);
    t.mock.timers.reset();
  }
});

test('nothing is a notice under observe, which refuses no list', async (t) => {
  const b = box(t, { sandboxEgress: 'observe' });
  b.records.set('alice-1', { createdBy: `fleet:${ALICE}` });
  b.container(A, 'alice-1', '10.89.201.5');
  b.proxy(A, [tally({ seq: 1, host: 'example.com', n: 3, r: 0, would: 'unlisted' })]);
  await b.seen.ingest();
  assert.deepEqual(b.seen.blocked(), []);
});
