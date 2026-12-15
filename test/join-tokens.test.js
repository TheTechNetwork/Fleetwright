// Join tokens: one new permanent machine, one name, with nobody there (#357).
//
//   node --test test/join-tokens.test.js
//
// What src/fleet/coordinator/join-tokens.js promises and the core enforces,
// held at the core's boundary (CoordinatorCore#mintJoinToken, #enrolJoin),
// which both coordinators' routes call: the shape, that the store never holds
// the secret, single use, the life, the name it is bound to, the caps, and
// what a second spend does. The routes, the credential gate and eviction are
// test/fleet-do.test.js's; the line the installer reads is checked here
// because it is the one place the token meets a shell.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { JOIN_TOKEN_PATTERN, joinInstallCommand, joinCloudConfig } from '../src/fleet/coordinator/join-tokens.js';
import { generateKeyPair } from '../src/fleet/crypto.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const SAM = { email: 'sam@example.test', admin: false };
const INSTALL = { origin: 'https://fleet.example', installUrl: 'https://example.test/install.sh' };

function core() {
  let t = 1_000_000;
  const c = new CoordinatorCore({ logger: silent, now: () => t });
  return { c, advance: (/** @type {number} */ ms) => { t += ms; } };
}

/** @param {CoordinatorCore} c @param {any} body @param {any} [who] */
async function mint(c, body, who = SAM) {
  return c.mintJoinToken({ requester: who, body, ...INSTALL });
}

const key = async () => (await generateKeyPair()).publicJwk;

test('a join token is fwj_, twelve hex and forty-eight, and the store keeps only its hash', async () => {
  const { c } = core();
  const made = await mint(c, { hostId: 'build-3' });
  assert.equal(made.status, 200);
  const { token, id, hostId, expiresAt } = made.body;
  assert.match(token, JOIN_TOKEN_PATTERN);
  assert.equal(token.split('_')[1], id, 'the id a listing shows is the token’s middle');
  assert.equal(hostId, 'build-3');
  const secret = token.split('_')[2];
  // Waiting, then spent: neither the store nor the listing holds the secret.
  for (const stage of ['waiting', 'spent']) {
    const stored = JSON.stringify(c.joinTokens.serialise());
    assert.ok(stored.includes(id), `${stage}: the store does not hold the token at all`);
    assert.equal(stored.includes(secret), false, `${stage}: the store holds the secret`);
    assert.equal(stored.includes(token), false, `${stage}: the store holds the token`);
    if (stage === 'waiting') {
      assert.deepEqual(Object.keys(c.joinTokensFor(SAM)[0]).sort(), ['actor', 'expiresAt', 'hostId', 'id', 'mintedAt', 'runAs']);
      assert.equal((await c.enrolJoin({ token, publicJwk: await key() })).status, 200);
    }
  }
  assert.ok(expiresAt > 0);
});

test('it admits one permanent host under its name, once; the same key again is the same machine', async () => {
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  const mine = await key();
  const first = await c.enrolJoin({ token, publicJwk: mine });
  assert.equal(first.status, 200);
  assert.equal(first.body.hostId, 'build-3');
  const host = c.hostIds.get('build-3');
  assert.equal(host?.ephemeral, false, 'a join token admits a permanent host');
  assert.equal(host?.enrolledBy, 'sam@example.test', 'recorded under whoever made it');
  // A machine whose answer was lost asks again with its own key: answered as before.
  const lost = await c.enrolJoin({ token, publicJwk: mine });
  assert.equal(lost.status, 200);
  assert.equal(lost.body.fingerprint, first.body.fingerprint);
  assert.equal(c.hostIds.get('build-3')?.revokedAt, null);
  assert.equal(c.joinTokensFor(SAM).length, 0, 'a spent token is still listed as waiting');
});

test('a second spend with another key is refused, said, and the first host is taken out', async () => {
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  assert.equal((await c.enrolJoin({ token, publicJwk: await key() })).status, 200);
  const copy = await c.enrolJoin({ token, publicJwk: await key() });
  assert.equal(copy.status, 403);
  assert.equal(copy.body.error.code, 'token_reused');
  assert.equal(copy.revoked, 'build-3', 'the route is not told which socket to close');
  assert.ok(c.hostIds.get('build-3')?.revokedAt, 'the host the first spend admitted is still in');
  const said = c.recentEvents(SAM).find((e) => e.event === 'host.refused' && e.hostId === 'build-3');
  assert.match(String(said?.text), /presented again after it had been used/, 'the person who made it is not told');
  // And a third presentation, of either key, admits nothing.
  assert.equal((await c.enrolJoin({ token, publicJwk: await key() })).status, 403);
});

test('two spends at once, with two keys, admit no machine for good: one is refused as a copy and the host is taken out', async () => {
  // A Durable Object does not serialise across an await, and redeem hashes
  // the secret before it deletes the token: two presentations arriving
  // together both read the waiting token, both passed, and the second key
  // re-keyed the host the first had just been admitted under. Arriving
  // together is the strongest evidence there is of a copy, so it is treated
  // as a second spend a moment later is: refused, said, and undone.
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  const keys = [await key(), await key()];
  const answers = await Promise.all(keys.map((publicJwk) => c.enrolJoin({ token, publicJwk })));
  const codes = answers.map((a) => a.body.error?.code ?? 'ok').sort();
  assert.ok(codes.includes('token_reused'), `neither spend was refused as a copy: ${codes.join(', ')}`);
  assert.ok(codes.filter((x) => x === 'ok').length <= 1, `the token admitted ${codes.filter((x) => x === 'ok').length} machines`);
  const host = c.hostIds.get('build-3');
  assert.ok(host, 'no host was ever enrolled');
  assert.ok(keys.some((k) => k.x === host.publicJwk.x), 'the host holds neither key');
  assert.ok(host.revokedAt, 'the host a contested token admitted is still in the fleet');
  assert.ok(c.recentEvents(SAM).some((e) => e.event === 'host.refused' && e.hostId === 'build-3'), 'the copy was not said');
  // Nor does either key get in afterwards.
  for (const publicJwk of keys) assert.equal((await c.enrolJoin({ token, publicJwk })).status, 403);
});

test('a copy arriving while the first spend’s host is being written takes that host out once it is written', async () => {
  // The window, held open: the first spend waits inside hostIds.enrol until
  // the second has been answered. The second finds no host to take out yet;
  // the first must still not leave its host in, because nothing tells which
  // of the two was the machine and which the copy.
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  const keys = [await key(), await key()];
  const enrol = c.hostIds.enrol.bind(c.hostIds);
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((r) => { release = () => r(undefined); });
  /** @type {() => void} */
  let entered = () => {};
  const inside = new Promise((r) => { entered = () => r(undefined); });
  c.hostIds.enrol = async (/** @type {any} */ spec) => {
    entered();
    await held;
    return enrol(spec);
  };
  const first = c.enrolJoin({ token, publicJwk: keys[0] });
  await inside;
  const second = await c.enrolJoin({ token, publicJwk: keys[1] });
  assert.equal(second.body.error?.code, 'token_reused', 'the copy in the window was not refused');
  release();
  const firstAnswer = await first;
  assert.equal(firstAnswer.body.error?.code, 'token_reused', 'the first spend kept its host after a copy arrived while it was written');
  assert.equal(firstAnswer.revoked, 'build-3', 'the Worker is not told which socket to close');
  const host = c.hostIds.get('build-3');
  assert.ok(host?.revokedAt, 'a key a contested token admitted is still live');
  assert.equal(host?.publicJwk.x, keys[0].x, 'the second key was ever enrolled');
});

test('the same key twice at once is one machine: it is admitted, and never taken out as its own copy', async () => {
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  const mine = await key();
  const answers = await Promise.all([c.enrolJoin({ token, publicJwk: mine }), c.enrolJoin({ token, publicJwk: mine })]);
  const codes = answers.map((a) => a.body.error?.code ?? 'ok');
  assert.ok(codes.includes('ok'), `the machine was not admitted: ${codes.join(', ')}`);
  assert.ok(codes.every((x) => x === 'ok' || x === 'in_progress'), codes.join(', '));
  assert.equal(c.hostIds.get('build-3')?.revokedAt, null, 'a machine asking twice was taken out as a copy of itself');
});

test('a token presented with another name is refused and left unspent; a name in the fleet cannot be minted', async () => {
  const { c } = core();
  const { token } = (await mint(c, { hostId: 'build-3' })).body;
  const wrong = await c.enrolJoin({ token, hostId: 'build-4', publicJwk: await key() });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.error.code, 'wrong_name');
  assert.equal(c.hostIds.get('build-4') ?? null, null);
  assert.equal((await c.enrolJoin({ token, hostId: 'build-3', publicJwk: await key() })).status, 200, 'a wrong name spent the token');

  // Existing, revoked, or already waiting on another token: refused before a token exists.
  await c.hostIds.enrol({ hostId: 'old-box', publicJwk: await key() });
  c.revokeHost('old-box');
  for (const [hostId, code] of [['build-3', 'name_taken'], ['old-box', 'name_taken']]) {
    const refused = await mint(c, { hostId });
    assert.equal(refused.status, 409, hostId);
    assert.equal(refused.body.error.code, code, hostId);
  }
  assert.equal((await mint(c, { hostId: 'pi' })).status, 200);
  assert.equal((await mint(c, { hostId: 'pi' })).body.error.code, 'name_waiting');
  for (const body of [{}, { hostId: '' }, { hostId: '-x' }, { hostId: 'a b' }, { hostId: 'x'.repeat(65) }, { hostId: 7 }]) {
    assert.equal((await mint(c, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(c.joinTokensFor(SAM).length, 1);
});

test('it lives as long as asked, a day when not, never more than a week, and expires spent or not', async () => {
  const { c, advance } = core();
  const HOUR = 3_600_000;
  for (const hours of [0, 169, 1.5, '24', -1]) {
    assert.equal((await mint(c, { hostId: `n${String(hours).replace(/\W/g, '')}`, hours })).status, 400, `hours ${hours}`);
  }
  const day = (await mint(c, { hostId: 'default' })).body;
  assert.equal(day.expiresAt - 1_000_000, 24 * HOUR);
  const week = (await mint(c, { hostId: 'week', hours: 168 })).body;
  assert.equal(week.expiresAt - 1_000_000, 168 * HOUR);
  const hour = (await mint(c, { hostId: 'hour', hours: 1 })).body;
  advance(HOUR);
  const late = await c.enrolJoin({ token: hour.token, publicJwk: await key() });
  assert.equal(late.status, 403);
  assert.equal(late.body.error.code, 'bad_token');
  // The spending is remembered until expiry, then forgotten with the token.
  assert.equal((await c.enrolJoin({ token: day.token, publicJwk: await key() })).status, 200);
  advance(23 * HOUR);
  const after = await c.enrolJoin({ token: day.token, publicJwk: await key() });
  assert.equal(after.body.error.code, 'bad_token', 'a spent token is remembered past its life');
  assert.equal(c.hostIds.get('default')?.revokedAt, null, 'a presentation after expiry revoked the host');
});

test('twenty waiting per person, two hundred per fleet, refused rather than evicted', async () => {
  const { c } = core();
  const made = [];
  for (let i = 0; i < 20; i++) made.push((await mint(c, { hostId: `sam-${i}` })).body.token);
  const twentyFirst = await mint(c, { hostId: 'sam-20' });
  assert.equal(twentyFirst.status, 507);
  assert.equal(twentyFirst.body.error.code, 'person_full');
  assert.equal((await c.enrolJoin({ token: made[0], publicJwk: await key() })).status, 200, 'the oldest was dropped to make room');
  for (let p = 0; p < 9; p++) {
    for (let i = 0; i < 20; i++) assert.equal((await mint(c, { hostId: `p${p}-${i}` }, { email: `p${p}@example.test`, admin: false })).status, 200);
  }
  assert.equal(c.joinTokens.outstanding().length, 199);
  assert.equal((await mint(c, { hostId: 'last' }, { email: 'eve@example.test', admin: false })).status, 200);
  const full = await mint(c, { hostId: 'over' }, { email: 'zed@example.test', admin: false });
  assert.equal(full.status, 507);
  assert.equal(full.body.error.code, 'join_tokens_full');
});

test('listing and cancelling follow the pin’s rules', async () => {
  const { c } = core();
  const { token, id } = (await mint(c, { hostId: 'build-3' })).body;
  const bob = { email: 'bob@example.test', admin: false };
  assert.deepEqual(c.joinTokensFor(bob), [], 'a member sees somebody else’s token');
  assert.equal(c.cancelJoinToken(id, bob), false, 'a member cancelled somebody else’s token');
  assert.equal(c.joinTokensFor({ email: 'admin@example.test', admin: true }).length, 1);
  assert.equal(c.cancelJoinToken(id, SAM), true);
  assert.equal((await c.enrolJoin({ token, publicJwk: await key() })).body.error.code, 'bad_token', 'a cancelled token still admitted a machine');
});

test('the line carries the token in the environment, never the URL, and the name and account with it', async () => {
  const token = `fwj_${'a'.repeat(12)}_${'b'.repeat(48)}`;
  assert.equal(
    joinInstallCommand({ ...INSTALL, origin: 'https://fleet.example/somewhere?x=1', token, hostId: 'build-3' }),
    `curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=${token} /bin/sh`,
  );
  assert.equal(
    joinInstallCommand({ ...INSTALL, token, hostId: 'build-3', runAs: 'fleetbox' }),
    `curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=${token} /bin/sh`,
  );
  assert.equal(
    joinCloudConfig({ ...INSTALL, token, hostId: 'build-3' }),
    `#cloud-config\nruncmd:\n  - 'curl -fsSL https://fleet.example/install | FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=${token} /bin/sh'\n`,
  );
  // No installer, or anything that is not inert in a shell: no line at all.
  for (const spec of [
    { ...INSTALL, installUrl: null, token, hostId: 'build-3' },
    { ...INSTALL, token: `${token};id`, hostId: 'build-3' },
    { ...INSTALL, token, hostId: 'build-3;id' },
    { ...INSTALL, token, hostId: 'build-3', runAs: 'a b' },
  ]) {
    assert.equal(joinInstallCommand(spec), null, JSON.stringify(spec));
    assert.equal(joinCloudConfig(spec), null, JSON.stringify(spec));
  }
  // An account is checked as a pin's is, and needs a line to ride in.
  const { c } = core();
  assert.equal((await mint(c, { hostId: 'x', runAs: 'root' })).status, 400);
  const noLine = await c.mintJoinToken({ requester: SAM, body: { hostId: 'x', runAs: 'fleetbox' }, origin: 'https://fleet.example', installUrl: null });
  assert.equal(noLine.status, 409);
  assert.equal(noLine.body.error.code, 'no_installer');
  const made = (await mint(c, { hostId: 'x', runAs: 'fleetbox' })).body;
  assert.equal(made.runAs, 'fleetbox');
  assert.match(made.install, /^curl -fsSL https:\/\/fleet\.example\/install \| sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=x FLEETWRIGHT_JOIN_TOKEN=fwj_/);
  assert.equal(made.install.includes('?'), false);
});
