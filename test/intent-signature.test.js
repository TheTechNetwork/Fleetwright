// What a box makes of a signature on an intent. docs/signed-intents.md.
//
//   node --test test/intent-signature.test.js
//
// The box's half of the check, over a key made the way a phone's is and a
// directory shaped the way the minter's answer leaves it. What each verdict
// guards is the reason the signature covers what it covers: the box (so a
// stop for one box does not run on another), the actor (so one person's key
// is not taken for another's) and the parameters.

import test from 'node:test';
import assert from 'node:assert/strict';

import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import {
  checkDelegation, checkIntentSignature, delegationSigningInput, grantShape, intentSigningInput, keyId, DELEGATION_MAX_MS,
} from '../src/fleet/protocol/intent-signature.js';
import { SPAWN_GRANT_MAX_MS } from '../src/fleet/protocol/spawn.js';

const NINA = 'nina@example.test';

async function phone() {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) };
  return { key, privateJwk, kid: await keyId(key) };
}

const intent = (over = {}) => ({ actor: NINA, id: 'intent-0001', issuedAt: 1_800_000_000_000, verb: 'stop', params: { name: 'build' }, ...over });

test('a box takes an intent signed for it by a key the minter lists for the person asking, and nothing changed on the way', async () => {
  const nina = await phone();
  const other = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key, label: 'Nina’s iPhone' }]]]);
  const sig = await sign(nina.privateJwk, intentSigningInput(intent(), 'box-a'));

  const at = (/** @type {any} */ over) => checkIntentSignature({ intent: intent(), sig, kid: nina.kid, host: 'box-a', directory, ...over });
  assert.deepEqual(await at({}), { verdict: 'signed', label: 'Nina’s iPhone', held: 'v1' });
  // Another box, other parameters, another person, another key.
  assert.equal((await at({ host: 'box-b' })).verdict, 'bad-signature');
  assert.equal((await at({ intent: intent({ params: { name: 'prod' } }) })).verdict, 'bad-signature');
  assert.equal((await at({ intent: intent({ verb: 'forget' }) })).verdict, 'bad-signature');
  assert.equal((await at({ intent: intent({ actor: 'kim@example.test' }) })).verdict, 'unknown-key');
  assert.equal((await at({ kid: other.kid })).verdict, 'unknown-key');
  // What the coordinator writes after the person asked (`setBy: 'fleet'`) is
  // its own word and not the person's, so a start it adds `boxSecrets` to still
  // holds; anything else it adds does not.
  const start = intent({ verb: 'start', params: { name: 'build' } });
  const startSig = await sign(nina.privateJwk, intentSigningInput(start, 'box-a'));
  assert.equal((await at({ sig: startSig, intent: { ...start, params: { name: 'build', boxSecrets: 'no' } } })).verdict, 'signed');
  assert.equal((await at({ sig: startSig, intent: { ...start, params: { name: 'build', task: 'rm -rf' } } })).verdict, 'bad-signature');
  // No key list from the minter: the box cannot tell.
  assert.equal((await at({ directory: null })).verdict, 'no-directory');
  // The actor is matched as the box matches it everywhere: case does not make another person.
  assert.equal((await checkIntentSignature({
    intent: intent({ actor: 'Nina@Example.test' }), sig: await sign(nina.privateJwk, intentSigningInput(intent({ actor: 'Nina@Example.test' }), 'box-a')), kid: nina.kid, host: 'box-a', directory,
  })).verdict, 'signed');
});

test('an unsigned intent is told apart from one that will need a signature', async () => {
  const directory = new Map();
  assert.equal((await checkIntentSignature({ intent: intent(), host: 'box-a', directory })).verdict, 'unsigned');
  assert.equal((await checkIntentSignature({ intent: intent({ verb: 'readfile', params: { name: 'build', path: 'a' } }), host: 'box-a', directory })).verdict, 'unsigned');
  assert.equal((await checkIntentSignature({ intent: intent({ verb: 'list', params: {} }), host: 'box-a', directory })).verdict, 'not-needed');
  // Present and malformed is not "unsigned": somebody sent something.
  assert.equal((await checkIntentSignature({ intent: intent(), sig: 'nope', kid: 'nope', host: 'box-a', directory })).verdict, 'bad-signature');
});

// A delegation is a standing permission the person signed on their phone for
// the coordinator to use while they are not there. What it is worth is what
// it names, and the box checks each part: the person, the verb, the box, the
// parameters it was signed with, and the window.
test('a delegation covers only what its maker signed, here, inside its window, until they revoke it', async () => {
  const nina = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key, label: 'Nina’s Pixel' }]]]);
  const now = 1_800_000_000_000;
  const grant = {
    v: 1, id: 'keep-ready-0001-aaaa', actor: NINA, verbs: ['provision', 'vmctl'], hosts: ['holder-1'],
    match: { template: 'debian-13' }, issuedAt: now - 60_000, expires: now + 3_600_000,
  };
  const delegation = { grant, sig: await sign(nina.privateJwk, delegationSigningInput(grant)), kid: nina.kid };
  const ask = (/** @type {any} */ over = {}) => checkDelegation({
    intent: { actor: NINA, verb: 'provision', params: { template: 'debian-13', ticket: 'set-by-the-fleet' } },
    delegation, host: 'holder-1', directory, now, ...over,
  });

  assert.deepEqual(await ask(), { verdict: 'delegated', label: 'Nina’s Pixel', id: grant.id, held: 'v1' });
  // Each thing it names, missed one at a time.
  assert.equal((await ask({ host: 'holder-2' })).verdict, 'not-covered');
  assert.equal((await ask({ intent: { actor: NINA, verb: 'start', params: { template: 'debian-13' } } })).verdict, 'not-covered');
  assert.equal((await ask({ intent: { actor: NINA, verb: 'provision', params: { template: 'windows' } } })).verdict, 'not-covered');
  assert.equal((await ask({ intent: { actor: NINA, verb: 'provision', params: {} } })).verdict, 'not-covered');
  assert.equal((await ask({ intent: { actor: 'kim@example.test', verb: 'provision', params: { template: 'debian-13' } } })).verdict, 'not-covered');
  assert.equal((await ask({ now: grant.expires + 1 })).verdict, 'not-covered');
  assert.match(String((await ask({ now: grant.expires + 1 })).gap), /run out/);
  // Revoked from the phone, which the minter's list carries.
  assert.equal((await ask({ revoked: new Map([[NINA, new Set([grant.id])]]) })).verdict, 'revoked');
  // A grant changed on the way no longer holds, and one made by a key the
  // minter does not list for the person is not theirs.
  assert.equal((await ask({ delegation: { ...delegation, grant: { ...grant, hosts: ['*'] } } })).verdict, 'bad-signature');
  assert.equal((await ask({ directory: new Map() })).verdict, 'unknown-key');
  assert.equal((await ask({ directory: null })).verdict, 'no-directory');
});

test('a delegation is refused in a shape a box could be made to spend time on, or that runs longer than a month', () => {
  const g = { v: 1, id: 'held-start-0001-aaaa', actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: 1, expires: 2 };
  assert.ok(grantShape(g));
  assert.equal(grantShape({ ...g, expires: 1 + DELEGATION_MAX_MS + 1 }), null);
  assert.equal(grantShape({ ...g, hosts: ['*', 'box-a'] }), null);
  // A verb a box answers whoever asks needs no delegation, and one nobody knows is not a verb.
  assert.equal(grantShape({ ...g, verbs: ['list'] }), null);
  assert.equal(grantShape({ ...g, verbs: ['rm'] }), null);
  assert.equal(grantShape({ ...g, actor: 'nobody' }), null);
  assert.equal(grantShape({ ...g, match: { task: 'x'.repeat(9000) } }), null);
});

// A SESSION'S GRANT TO START SESSIONS (protocol 26, spawn.js) is worth what
// it names and no more: its tree, its mode, its depth and seven days. The box
// asks this with a real signature before it takes a child, and a gap it
// quotes is one of these words, so each is the exact string.
test('a grant to start sessions covers a child only in its tree, mode and depth, for a week at most, and no other grant covers one', async () => {
  const nina = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key, label: 'Nina’s iPhone' }]]]);
  const now = 1_800_000_000_000;
  const tree = 'k3J9-xQ2_mZ8vR4tL7wN1pYb';
  const spawnGrant = (/** @type {Record<string, any>} */ over = {}) => ({
    v: 1, id: 'spawn-grant-0001-aaaa', actor: NINA, verbs: ['start', 'peek', 'stop'], hosts: ['*'], match: {},
    spawn: { tree, depth: 2, perDay: 20, mode: 'safe', engines: 'claude-code,codex=house-model' }, issuedAt: now - 60_000, expires: now + 86_400_000, ...over,
  });
  const child = (/** @type {Record<string, any>} */ over = {}) => ({ actor: NINA, verb: 'start', params: { task: 'tidy', mode: 'safe', tree, treeDepth: 2, treeParent: 'box-a/root', ...over } });
  const check = async (/** @type {any} */ grant, /** @type {any} */ asked) => checkDelegation({
    intent: asked, delegation: { grant, sig: await sign(nina.privateJwk, delegationSigningInput(grant)), kid: nina.kid }, host: 'box-b', directory, now,
  });
  /** @type {Array<[string, any, any, string|null]>} */
  const cases = [
    ['a child in its tree, mode and depth', spawnGrant(), child(), null],
    ['a peek in its window', spawnGrant(), { actor: NINA, verb: 'peek', params: { name: 'kid' } }, null],
    ['a grant over seven days', spawnGrant({ expires: now - 60_000 + SPAWN_GRANT_MAX_MS + 1 }), child(), 'a grant to start sessions lasts seven days at most'],
    ['a child of another tree', spawnGrant(), child({ tree: 'another-tree-000000000' }), 'it is for the sessions of another session'],
    ['a child in the other mode', spawnGrant(), child({ mode: 'dangerous' }), 'it starts sessions in safe mode only'],
    ['a child too deep', spawnGrant(), child({ treeDepth: 3 }), 'it starts sessions at most 2 deep'],
    ['a child that says no depth', spawnGrant(), child({ treeDepth: undefined }), 'it starts sessions at most 2 deep'],
    ['a child as a member it does not name', spawnGrant(), child({ member: 'debbie' }), 'it does not cover starting a session as debbie'],
    ['a verb it does not name', spawnGrant(), { actor: NINA, verb: 'writefile', params: { name: 'kid', path: 'a', content: 'b' } }, 'it does not cover writefile'],
    ['a child on an engine its line names', spawnGrant(), child({ engines: 'codex=house-model' }), null],
    ['a child on an engine its line does not name, a paid key', spawnGrant(), child({ engines: 'opencode=openrouter/house-model' }), 'it starts sessions only on the engines it was signed with'],
    ['a child on another model than its line names', spawnGrant(), child({ engines: 'codex=other-model' }), 'it starts sessions only on the engines it was signed with'],
    ['a member’s child the fleet wrote other engines for', spawnGrant({ members: ['debbie'] }), child({ member: 'debbie', memberEngines: 'opencode=openrouter/house-model' }), 'it starts sessions only on the engines it was signed with'],
    ['a child on Claude Code under a line that leaves it out', spawnGrant({ spawn: { tree, depth: 2, perDay: 20, mode: 'safe', engines: 'codex=house-model' } }), child(), 'it starts sessions only on the engines it was signed with'],
    ['a child under a grant that is not for sessions', { ...spawnGrant(), spawn: undefined }, child(), 'it does not cover a session started by a session'],
    ['a child that says only its parent, under one that is not', { ...spawnGrant(), spawn: undefined }, child({ treeDepth: undefined }), 'it does not cover a session started by a session'],
  ];
  for (const [why, grant, asked, gap] of cases) {
    const r = await check(grant, asked);
    if (gap === null) assert.equal(r.verdict, 'delegated', `${why}: ${r.gap}`);
    else assert.deepEqual([r.verdict, r.gap], ['not-covered', gap], why);
  }
});

test('a grant to start sessions holds only as it was signed: a limit raised or its spawn dropped on the way is a forgery, and it is nothing but a child’s grant', async () => {
  const nina = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key }]]]);
  const now = 1_800_000_000_000;
  const tree = 'k3J9-xQ2_mZ8vR4tL7wN1pYb';
  const grant = { v: 1, id: 'spawn-grant-0002-aaaa', actor: NINA, verbs: ['start', 'peek', 'stop'], hosts: ['*'], match: {}, spawn: { tree, depth: 1, perDay: 5, mode: 'safe', engines: '' }, issuedAt: now, expires: now + 86_400_000 };
  const sig = await sign(nina.privateJwk, delegationSigningInput(grant));
  const asked = { actor: NINA, verb: 'start', params: { task: 'x', mode: 'dangerous', tree, treeDepth: 3, treeParent: 'box-a/root' } };
  const at = (/** @type {any} */ g) => checkDelegation({ intent: asked, delegation: { grant: g, sig, kid: nina.kid }, host: 'box-b', directory, now });
  // Its limits raised after it was signed, to cover what was asked: not a grant Nina made.
  assert.equal((await at({ ...grant, spawn: { ...grant.spawn, depth: 3, mode: 'dangerous', perDay: 50 } })).verdict, 'bad-signature');
  // Nor its engines widened to a paid key.
  assert.equal((await at({ ...grant, spawn: { ...grant.spawn, engines: 'claude-code,opencode=openrouter/house-model' } })).verdict, 'bad-signature');
  // Its spawn left out, which is what a box from before 26 rebuilds: badly signed too, never a wider grant.
  assert.equal((await at({ ...grant, spawn: undefined })).verdict, 'bad-signature');
  // And in no shape but a child's: any box, no parameters, one member at most, and nothing else in spawn.
  const shaped = (/** @type {Record<string, any>} */ over) => grantShape({ ...grant, ...over });
  assert.ok(shaped({ members: ['debbie'] }));
  assert.equal(shaped({ hosts: ['box-a'] }), null);
  assert.equal(shaped({ match: { name: 'x' } }), null);
  assert.equal(shaped({ verbs: ['start', 'writefile'] }), null);
  assert.equal(shaped({ members: ['debbie', 'jason'] }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, depth: 4 } }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, perDay: 51 } }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, also: 1 } }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, tree: 'short' } }), null);
  // Its engines line is required, and is one: a grant without it has nothing
  // to hold a child to, and is not read as allowing any.
  const { engines: _gone, ...unlined } = grant.spawn;
  assert.equal(shaped({ spawn: unlined }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, engines: null } }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, engines: 'opencode' } }), null);
  assert.equal(shaped({ spawn: { ...grant.spawn, engines: 'nothing-real' } }), null);
});
