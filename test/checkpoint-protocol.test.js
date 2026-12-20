// Checkpoint commits on the wire (protocol 35, docs/checkpoints.md): which
// branch names and intervals a start may carry at all, and what a person's
// signature holds a checkpoint setting to.
//
//   node --test test/checkpoint-protocol.test.js
//
// THE BOUNDARY IS THE WIRE'S OWN. `validateIntent` is what a box runs on what
// it was sent and `buildIntent` is what the fleet runs before it sends, so a
// name refused here is refused at whichever end reads it first. The signature
// and the delegation checks are the box's (intent-signature.js), over a key
// made the way a phone's is.
import test from 'node:test';
import assert from 'node:assert/strict';

import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { buildIntent, validateIntent, checkParams, PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { checkDelegation, checkIntentSignature, delegationSigningInput, intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { CHECKPOINT_PROTOCOL, minutesOf, checkpointSession, checkpointHost } from '../src/fleet/protocol/checkpoint.js';

const NINA = 'nina@example.test';

async function phone() {
  const { publicJwk, privateJwk } = await generateKeyPair();
  const key = { kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) };
  return { key, privateJwk, kid: await keyId(key) };
}

test('a start names a checkpoint branch of its own or is refused at the wire: never main, a ref, a flag or a path', () => {
  /** A start as the fleet builds it and as a box then reads it. @param {Record<string, unknown>} params */
  const through = (params) => {
    /** @type {any} */
    let built;
    try {
      built = buildIntent({ verb: 'start', params: /** @type {any} */ ({ task: 'do it', ...params }), actor: NINA, id: 'intent-000000001' });
    } catch (e) {
      return { built: false, read: false, why: /** @type {Error} */ (e).message, params: undefined };
    }
    const read = validateIntent(built);
    return { built: true, read: read.ok, why: read.ok ? '' : String(/** @type {any} */ (read).error), params: built.params };
  };
  const taken = ['cloud-work', 'wip/eli', 'checkpoints/2026-12-20', 'a', 'release-1.2', 'maintenance', 'x'.repeat(100)];
  for (const name of taken) {
    const r = through({ checkpointBranch: name });
    assert.deepEqual([r.built, r.read, r.params?.checkpointBranch], [true, true, name], `${name}: ${r.why}`);
  }
  // What each of these would be to git or to a command line is why it is refused.
  const refused = /** @type {Array<[string, string]>} */ ([
    ['main', 'the branch a checkpoint must never reach'],
    ['Master', 'in any case'],
    ['MAIN', 'in any case'],
    ['gh-pages', 'a push there publishes a website'],
    ['HEAD', 'not a branch'],
    ['refs/heads/main', 'a full ref, which would name main'],
    ['-x', 'a flag on a command line'],
    ['--force', 'a flag on a command line'],
    ['a..b', 'a range to git'],
    ['a//b', 'an empty part'],
    ['a/.b', 'a hidden part git refuses'],
    ['x.lock', 'git’s own lock file'],
    ['x.lock/y', 'git’s own lock file, as a part'],
    ['x/', 'a trailing slash'],
    ['x.', 'a trailing dot'],
    ['/x', 'an absolute path'],
    ['a b', 'a space'],
    ['a:b', 'a refspec'],
    ['a~1', 'a revision'],
    ['a\\b', 'a backslash'],
    ['', 'nothing'],
    ['x'.repeat(101), 'over a hundred characters'],
  ]);
  for (const [name, what] of refused) {
    const r = through({ checkpointBranch: name });
    assert.equal(r.built && r.read, false, `${JSON.stringify(name)} was taken, and it is ${what}`);
  }
  // A box holds the same line whatever the fleet built: one sent past it is refused there.
  const sent = validateIntent({ v: PROTOCOL_VERSION, kind: 'intent', verb: 'start', id: 'intent-000000002', actor: NINA, issuedAt: Date.now(), params: { task: 'do it', checkpointBranch: 'main' } });
  assert.equal(sent.ok, false);
  assert.match(String(/** @type {any} */ (sent).error), /start\.checkpointBranch is not in the form a branch of its own, like cloud-work \(not main, master, HEAD or gh-pages\)/);

  // Whole minutes, 5 to 240: one spelling to sign, and no interval longer than a temporary machine lives.
  for (const every of [5, 15, 240]) assert.equal(through({ checkpointBranch: 'cloud-work', checkpointEvery: every }).read, true, String(every));
  for (const every of [4, 241, 0, -15, 15.5, '15']) assert.equal(through({ checkpointBranch: 'cloud-work', checkpointEvery: every }).built, false, `${JSON.stringify(every)} was taken as an interval`);
  for (const open of ['yes', 'no']) assert.equal(through({ checkpointBranch: 'cloud-work', checkpointPublic: open }).read, true);
  for (const open of ['true', true, 'public']) assert.equal(through({ checkpointBranch: 'cloud-work', checkpointPublic: open }).built, false, `${JSON.stringify(open)} was taken for yes or no`);
});

test('a machine older than 35 is never handed a start with the setting in it, which is why the fleet must refuse rather than send', () => {
  // WHAT buildIntent DOES for a parameter newer than the box: leaves it out.
  // Right for an optional capability, and for this one it would start a
  // session that never pushes and break the person's signature. The fleet's
  // refusal is test/checkpoint-coordinator.test.js; this is the fact it rests on.
  const setting = { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: 'yes' };
  const old = buildIntent({ verb: 'start', params: setting, actor: NINA, id: 'intent-000000003', speaks: CHECKPOINT_PROTOCOL - 1 });
  assert.deepEqual([old.v, old.params], [CHECKPOINT_PROTOCOL - 1, { task: 'do it' }]);
  const now = buildIntent({ verb: 'start', params: setting, actor: NINA, id: 'intent-000000004', speaks: CHECKPOINT_PROTOCOL });
  assert.deepEqual([now.v, now.params], [CHECKPOINT_PROTOCOL, setting]);
});

test('a person’s signature covers all three: none can be added, changed or taken away after they signed', async () => {
  const nina = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key, label: 'Nina’s iPhone' }]]]);
  const start = (/** @type {Record<string, unknown>} */ params) => ({ actor: NINA, id: 'intent-0001', issuedAt: 1_800_000_000_000, verb: 'start', params });
  /** What a box makes of `sent` when Nina signed `signed`. */
  const verdict = async (/** @type {Record<string, unknown>} */ signed, /** @type {Record<string, unknown>} */ sent) =>
    (await checkIntentSignature({ intent: start(sent), sig: await sign(nina.privateJwk, intentSigningInput(start(signed), 'box-a')), kid: nina.kid, host: 'box-a', directory })).verdict;

  const whole = { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: 'yes' };
  assert.equal(await verdict(whole, whole), 'signed');
  // SIGNED WITHOUT A CHECKPOINT: nobody on the way can turn one on, and
  // least of all allow a public repository.
  const plain = { task: 'do it' };
  assert.equal(await verdict(plain, { ...plain, checkpointBranch: 'cloud-work' }), 'bad-signature');
  assert.equal(await verdict(plain, { ...plain, checkpointBranch: 'cloud-work', checkpointPublic: 'yes' }), 'bad-signature');
  // SIGNED FOR A PRIVATE REPOSITORY ONLY: the switch cannot be added or flipped.
  const closed = { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15 };
  assert.equal(await verdict(closed, { ...closed, checkpointPublic: 'yes' }), 'bad-signature');
  assert.equal(await verdict({ ...closed, checkpointPublic: 'no' }, { ...closed, checkpointPublic: 'yes' }), 'bad-signature');
  // Nor the branch aimed elsewhere, the interval changed, or the setting dropped.
  assert.equal(await verdict(whole, { ...whole, checkpointBranch: 'somewhere-else' }), 'bad-signature');
  assert.equal(await verdict(whole, { ...whole, checkpointEvery: 240 }), 'bad-signature');
  assert.equal(await verdict(whole, { task: 'do it' }), 'bad-signature');
  // The fleet's own word on a start still rides beside what was signed.
  assert.equal(await verdict(whole, { ...whole, boxSecrets: 'no', archive: 'nina/archive' }), 'signed');
});

test('a grant covers a checkpoint only as it was signed, and a session’s grant covers none', async () => {
  const nina = await phone();
  const directory = new Map([[NINA, [{ kid: nina.kid, key: nina.key, label: 'Nina’s iPhone' }]]]);
  const now = 1_800_000_000_000;
  const grant = (/** @type {Record<string, any>} */ over) => ({ v: 1, id: 'held-start-0001-aaaa', actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: now - 60_000, expires: now + 3_600_000, ...over });
  const check = async (/** @type {any} */ g, /** @type {Record<string, unknown>} */ params) => {
    const r = await checkDelegation({ intent: { actor: NINA, verb: 'start', params }, delegation: { grant: g, sig: await sign(nina.privateJwk, delegationSigningInput(g)), kid: nina.kid }, host: 'gha-nina-1', directory, now });
    return r.verdict === 'delegated' ? null : String(/** @type {any} */ (r).gap ?? r.verdict);
  };
  // A START HELD FOR A NEW MACHINE, signed over its words and its checkpoint.
  const held = grant({ match: { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15 } });
  assert.equal(await check(held, { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15 }), null);
  // The public switch added to it afterwards, by anybody, is not what was signed.
  assert.equal(await check(held, { task: 'do it', checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: 'yes' }), 'it covers start only with the checkpoint setting as signed');
  assert.equal(await check(held, { task: 'do it', checkpointBranch: 'elsewhere', checkpointEvery: 15 }), 'it covers start only with checkpointBranch as signed');
  // ONE SIGNED OVER ITS WORDS ALONE: `match` says what a start must carry,
  // and before this rule said nothing of what else it could. A checkpoint
  // added to it is refused, public or not.
  const words = grant({ match: { task: 'do it' } });
  assert.equal(await check(words, { task: 'do it' }), null);
  assert.equal(await check(words, { task: 'do it', checkpointBranch: 'cloud-work' }), 'it covers start only with the checkpoint setting as signed');
  assert.equal(await check(words, { task: 'do it', checkpointBranch: 'cloud-work', checkpointPublic: 'yes' }), 'it covers start only with the checkpoint setting as signed');
  // And signed for public, it is covered: the switch is the person's own.
  const open = grant({ match: { task: 'do it', checkpointBranch: 'cloud-work', checkpointPublic: 'yes' } });
  assert.equal(await check(open, { task: 'do it', checkpointBranch: 'cloud-work', checkpointPublic: 'yes' }), null);
  // A STANDING GRANT THAT NAMES NOTHING (an MCP client's) is leave for any
  // start, a checkpoint among them: that is what its person signed.
  assert.equal(await check(grant({ verbs: ['start', 'stop'] }), { task: 'do it', checkpointBranch: 'cloud-work', checkpointPublic: 'yes' }), null);
  // A SESSION'S GRANT, which also names nothing, covers no checkpoint at
  // all: a session cannot give one to a session it starts.
  const tree = 'k3J9-xQ2_mZ8vR4tL7wN1pYb';
  const spawn = grant({ id: 'spawn-grant-0001-aaaa', verbs: ['start', 'peek', 'stop'], spawn: { tree, depth: 2, perDay: 20, mode: 'safe', engines: 'claude-code' }, expires: now + 86_400_000 });
  const child = { task: 'a part of it', mode: 'safe', tree, treeDepth: 1, treeParent: 'box-a/root' };
  assert.equal(await check(spawn, child), null);
  assert.equal(await check(spawn, { ...child, checkpointBranch: 'cloud-work' }), 'it does not cover a checkpoint: a session cannot give one to a session it starts');
  assert.equal(await check(spawn, { ...child, checkpointBranch: 'cloud-work', checkpointPublic: 'yes' }), 'it does not cover a checkpoint: a session cannot give one to a session it starts');
});

test('an interval is read from the words it was written in, and anything else is not an interval', () => {
  const table = /** @type {Array<[unknown, number|null]>} */ ([
    ['15m', 15], ['15', 15], [15, 15], ['15 minutes', 15], ['1h', 60], ['2 hours', 120], [' 30 min ', 30], ['90m', 90],
    ['', null], ['soon', null], ['1.5h', null], [15.5, null], ['-15', null], ['15m30s', null], ['1d', null], [null, null], [{}, null],
  ]);
  for (const [said, minutes] of table) assert.equal(minutesOf(said), minutes, JSON.stringify(said));
  // Read, and then held to the bounds a start is: two minutes is words that parse and is still refused.
  assert.equal(checkParams('start', { checkpointBranch: 'cloud-work', checkpointEvery: minutesOf('2m') }).ok, false);
});

test('what a machine reports about checkpoints is held to its shape, and what is not said stays unknown', () => {
  // A session's fields: each a known type in its bounds, or null. A phone
  // draws these, and a sentence from a machine is one bounded line.
  const full = checkpointSession({
    checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: true, checkpointRepo: 'acme/app', checkpointAt: 1_800_000_000_000,
    checkpointOk: false, checkpointPushedAt: 1_799_999_000_000, checkpointCommit: 'a'.repeat(40), checkpointWhy: 'public',
    checkpointText: 'acme/app is public,\nso nothing was pushed.\u001b[2J', checkpointWhere: '/etc', checkpointSecret: 'x',
  });
  assert.deepEqual(full, {
    checkpointBranch: 'cloud-work', checkpointEvery: 30, checkpointPublic: true, checkpointRepo: 'acme/app', checkpointAt: 1_800_000_000_000,
    checkpointOk: false, checkpointPushedAt: 1_799_999_000_000, checkpointCommit: 'a'.repeat(40), checkpointWhy: 'public',
    checkpointText: 'acme/app is public, so nothing was pushed. [2J',
  });
  // Nothing said, or said wrongly, is null: never false, never a guess.
  const bare = checkpointSession({ checkpointBranch: 'cloud-work', checkpointOk: 'yes', checkpointWhy: 'because', checkpointRepo: '../../etc', checkpointCommit: 'HEAD', checkpointAt: 'now', checkpointEvery: 1 });
  assert.deepEqual(bare, {
    checkpointBranch: 'cloud-work', checkpointEvery: 15, checkpointPublic: false, checkpointRepo: null, checkpointAt: null,
    checkpointOk: null, checkpointPushedAt: null, checkpointCommit: null, checkpointWhy: null, checkpointText: null,
  });
  // A session with no checkpoint branch, or one that is not a branch, has no checkpoint state at all.
  assert.equal(checkpointSession({ checkpointOk: true, checkpointText: 'Pushed.' }), null);
  assert.equal(checkpointSession({ checkpointBranch: 'main', checkpointOk: true }), null);
  // A machine: yes, no with a reason from the list, or not said.
  assert.deepEqual(checkpointHost({ checkpoints: true }), { checkpoints: true, checkpointsWhy: null });
  assert.deepEqual(checkpointHost({ checkpoints: false, checkpointsWhy: 'windows' }), { checkpoints: false, checkpointsWhy: 'windows' });
  assert.deepEqual(checkpointHost({ checkpoints: false, checkpointsWhy: 'it is a secret' }), { checkpoints: false, checkpointsWhy: null });
  for (const said of [{}, { checkpoints: 'yes' }, { checkpoints: 1 }, null]) assert.deepEqual(checkpointHost(said), { checkpoints: null, checkpointsWhy: null });
});
