// What the coordinator does with a device's signature on the way to a box.
// docs/signed-intents.md.
//
//   node --test test/signed-carry.test.js
//
// The box checks a signature over the id, the person, the box and the
// parameters (intent-signature.js). The coordinator rewrites intents in several
// places of its own accord, and every one of those breaks that signature. Sent
// on, each would reach the box as a signature that does not hold, which is the
// count that means somebody tampered with it. So a signature travels only with
// what it was made over, and anything else goes unsigned.

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore } from '../src/fleet/coordinator/core.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { PROTOCOL_VERSION } from '../src/fleet/protocol/intents.js';
import { delegationSigningInput, intentSigningInput, keyId } from '../src/fleet/protocol/intent-signature.js';
import { validateIntent } from '../src/fleet/protocol/intents.js';
import { YOU_GITHUB_WORDS } from './helpers/key-listing-words.js';

const NINA = 'nina@example.test';
const QUIET = { info() {}, warn() {}, error() {}, debug() {} };

/** Nina's, on box-b: what the session verbs below name. */
const BUILD = { name: 'nightly', status: 'running', createdBy: `fleet:${NINA}`, prompt: { id: 'p-1', kind: 'permission', options: [{ index: 1, label: 'Yes' }, { index: 2, label: 'No' }] } };

/** @param {string} hostId @param {number} [protocol] */
const health = (hostId, protocol = PROTOCOL_VERSION) => ({
  hostId, protocol, labels: [], maxSessions: 5, running: 0, free: 5, resumable: [], sessions: hostId === 'box-b' ? [BUILD] : [],
  loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true,
  // box-strict runs with FLEETWRIGHT_REQUIRE_SIGNED=1, as its health says.
  ...(hostId === 'box-strict' ? { signatures: { keys: 1, keysAt: Date.now(), checked: {}, enforcing: true } } : {}),
  // box-signers enforces for the people it has seen a key for, which only it
  // knows, and refuses what reaches it unsigned as the sidecar does.
  ...(hostId === 'box-signers' ? { signatures: { keys: 1, keysAt: Date.now(), checked: {}, enforcing: 'signers' } } : {}),
});

/** What box-signers answers, the sidecar's words for each. @param {any} msg */
const signersAnswer = (msg) => (msg.sig || msg.delegation
  ? { ok: true, text: 'done' }
  : { ok: false, error: { code: 'signature_required' }, text: `box-signers takes only requests a person signed, and this ${msg.verb} from ${msg.actor} was not signed. Nothing was done.` });

async function fleet() {
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: QUIET });
  /** @type {Record<string, any[]>} */
  const sent = { 'box-a': [], 'box-b': [], 'box-old': [], 'box-strict': [], 'box-signers': [] };
  for (const id of Object.keys(sent)) {
    core.hostConnected(id, (/** @type {any} */ msg) => {
      sent[id].push(msg);
      // Every intent answered, so each dispatch settles.
      if (msg.kind === 'intent') {
        const answer = id === 'box-signers' ? signersAnswer(msg) : { ok: true, text: 'done' };
        queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ...answer }));
      }
    });
    await core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'health', hostId: id, health: health(id, id === 'box-old' ? 2 : PROTOCOL_VERSION) });
  }
  const { publicJwk, privateJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  /**
   * A request from Nina's phone, signed for `host` over the params it sends.
   * Unsigned, with `{ unsigned: true }`: MCP, or with `fromApp` too, the app
   * before its key is listed, as the Worker marks one (fleet-do.js).
   * Signed for a fleet, with `{ fleet }`: v2, and the fleet said beside it as the Worker passes it (protocol 27).
   * @param {string} verb @param {Record<string, unknown>} params @param {string} host @param {{ unsigned?: boolean, fromApp?: boolean, fleet?: string }} [opts]
   */
  const ask = async (verb, params, host, { unsigned = false, fromApp = false, fleet } = {}) => {
    const id = `signed-intent-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const sig = await sign(privateJwk, intentSigningInput({ actor: NINA, id, issuedAt, params, verb }, host, fleet));
    const before = Object.fromEntries(Object.entries(sent).map(([h, frames]) => [h, frames.length]));
    const r = await core.dispatch({
      verb, params, id, actor: NINA, requester: { email: NINA, admin: true }, ...(host ? { preferHost: host } : {}),
      ...(unsigned ? {} : { sig, kid, issuedAt, ...(fleet ? { signedFleet: fleet } : {}) }), ...(fromApp ? { fromApp: true } : {}),
    });
    /** The intents this request put on each socket. */
    const frames = Object.entries(sent).flatMap(([h, all]) => all.slice(before[h]).filter((m) => m.kind === 'intent').map((m) => ({ host: h, ...m })));
    return { r, frames, sig };
  };
  /** A box's report, which tells it the fleet once the fleet has an id (#tellFleet). @param {string} id */
  const tell = (id) => core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'health', hostId: id, health: health(id) });
  return { ask, core, sent, privateJwk, kid, tell };
}

test('a signature reaches the box with what it was made over, and goes nowhere else', async () => {
  const { ask } = await fleet();

  // TO THE BOX NAMED, AS SIGNED: carried, `boxSecrets` added by the
  // coordinator and all (it is the coordinator's word, setBy: 'fleet').
  const plain = await ask('start', { name: 'build' }, 'box-a');
  assert.equal(plain.r.ok, true, plain.r.text);
  assert.deepEqual(plain.frames.map((f) => [f.host, f.sig]), [['box-a', plain.sig]]);
  assert.ok('boxSecrets' in plain.frames[0].params);

  // A VALUE CHECKPARAMS CLEANS: what the box gets is not what was signed.
  const spaced = await ask('start', { name: 'tidy', title: 'two  spaces' }, 'box-a');
  assert.equal(spaced.frames[0].params.title, 'two spaces');
  assert.equal(spaced.frames[0].sig, undefined, 'a signature over a value the coordinator changed was sent on');

  // A PARAMETER DROPPED FOR A BOX TOO OLD FOR IT (`profile` is protocol 3).
  const old = await ask('start', { name: 'legacy', profile: 'ci' }, 'box-old');
  assert.equal(old.r.ok, true, old.r.text);
  assert.equal(old.frames[0].params.profile, undefined);
  assert.equal(old.frames[0].sig, undefined);

  // A FAN-OUT: every box under an id of the coordinator's, none of them the
  // box it was signed for.
  const all = await ask('verify', { provider: 'github' }, '');
  assert.ok(all.frames.length >= 2, `fanned out to ${all.frames.length}`);
  assert.deepEqual(all.frames.map((f) => f.sig), all.frames.map(() => undefined));
});

// A SESSION'S VERBS GO WHERE THE SESSION IS, whatever box the caller names: the
// coordinator ignores the name for routing them (scheduler.js, PINNED). So the
// phone names the box its list showed the session on and signs for that, and
// the signature travels when the session is still there. When it is not, the
// work still reaches the box that holds it, unsigned, as an intent the phone
// did not sign for that box.
test('a signed session verb is carried to the box holding the session, and sent unsigned when the phone named another', async () => {
  const { ask } = await fleet();
  for (const [verb, params] of /** @type {const} */ ([
    ['stop', { name: 'nightly' }],
    ['peek', { name: 'nightly' }],
    ['answer', { name: 'nightly', option: 1, promptId: 'p-1' }],
    ['forget', { name: 'nightly' }],
  ])) {
    const there = await ask(verb, params, 'box-b');
    assert.deepEqual(there.frames.map((f) => [f.host, f.sig]), [['box-b', there.sig]], `${verb} to the box holding it`);
    const elsewhere = await ask(verb, params, 'box-a');
    assert.deepEqual(elsewhere.frames.map((f) => [f.host, f.sig]), [['box-b', undefined]], `${verb} signed for another box`);
  }
});

// A BOX THAT TAKES ONLY SIGNED REQUESTS says so in its health, and the
// coordinator refuses there what the box would refuse, saying which of two
// things is true that the box cannot tell apart: nobody signed it, or somebody
// did and the fleet changed it. Nothing is sent either way, and what needs no
// signature still goes.
test('a box that enforces is sent what a person signed, and nothing unsigned that needs a signature', async () => {
  const { ask } = await fleet();

  const signed = await ask('start', { name: 'strict-ok' }, 'box-strict');
  assert.equal(signed.r.ok, true, signed.r.text);
  assert.deepEqual(signed.frames.map((f) => [f.host, f.sig]), [['box-strict', signed.sig]]);

  const bare = await ask('start', { name: 'strict-bare' }, 'box-strict', { unsigned: true });
  assert.equal(bare.r.error?.code, 'signature_required');
  assert.match(bare.r.text, /box-strict takes only requests a person signed, and nothing nina@example\.test signed covers this start/);
  assert.deepEqual(bare.frames, []);

  // Signed, then tidied here: checkParams collapses the two spaces.
  const changed = await ask('start', { name: 'strict-tidy', title: 'two  spaces' }, 'box-strict');
  assert.equal(changed.r.error?.code, 'signature_required');
  // The result and no action, because there is none a person can take; the
  // mechanism (the tidying) is the code's comment, not the sentence.
  assert.match(changed.r.text, /changed on its way there, so your signature no longer holds and nothing was sent\.$/);
  assert.deepEqual(changed.frames, []);

  // `list` needs no signature anywhere, so the fan-out still reaches it.
  const listed = await ask('list', {}, '', { unsigned: true });
  assert.ok(listed.frames.some((f) => f.host === 'box-strict'), 'list did not reach the enforcing box');

  // And a box that does not enforce still takes the unsigned request.
  const elsewhere = await ask('start', { name: 'relaxed' }, 'box-a', { unsigned: true });
  assert.equal(elsewhere.r.ok, true, elsewhere.r.text);
  assert.deepEqual(elsewhere.frames.map((f) => f.host), ['box-a']);
});

// WHAT THE FLEET SENDS IN A PERSON'S NAME WHILE THEY ARE NOT THERE carries what
// they signed earlier to allow it: a delegation, kept here and attached by
// `send` to whatever it covers. The box checks it; this side only chooses
// which to carry, so a box that enforces is sent the unsigned request with it,
// and refused here only when nothing the person signed covers it.
test('an unsigned request goes to a box that enforces with a delegation that covers it, and not without one', async () => {
  const { ask, core, privateJwk, kid } = await fleet();
  const now = Date.now();
  /** @param {Record<string, any>} over */
  const delegation = async (over = {}) => {
    const grant = { v: 1, id: `held-start-${Math.random().toString(36).slice(2, 12)}`, actor: NINA, verbs: ['start'], hosts: ['*'], match: { name: 'held' }, issuedAt: now, expires: now + 3_600_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };

  // Nothing kept: refused here, as before.
  assert.equal((await ask('start', { name: 'held' }, 'box-strict', { unsigned: true })).r.error?.code, 'signature_required');

  // Somebody else's is not kept for Nina, nor hers for somebody else.
  const ninas = await delegation();
  assert.equal(core.keepDelegation('kim@example.test', ninas).error?.code, 'not_yours');
  assert.equal(core.keepDelegation(NINA, { ...ninas, grant: { ...ninas.grant, hosts: ['*', 'box-a'] } }).error?.code, 'bad_params');

  // Kept: carried with the start it covers, whole, and in the shape the box
  // reads it in.
  assert.equal(core.keepDelegation(NINA, ninas).ok, true);
  const held = await ask('start', { name: 'held' }, 'box-strict', { unsigned: true });
  assert.equal(held.r.ok, true, held.r.text);
  assert.equal(held.frames.length, 1);
  assert.deepEqual(held.frames[0].delegation, ninas);
  const atBox = validateIntent(held.frames[0]);
  assert.equal(atBox.ok, true);
  assert.deepEqual(/** @type {any} */ (atBox).intent.delegation, ninas);

  // Not for another session name, which is what she signed it with.
  assert.equal((await ask('start', { name: 'other' }, 'box-strict', { unsigned: true })).r.error?.code, 'signature_required');

  // A request she signed herself travels with her signature, not the delegation.
  const signed = await ask('start', { name: 'held' }, 'box-strict');
  assert.equal(signed.frames[0].sig, signed.sig);
  assert.equal(signed.frames[0].delegation, undefined);

  // Withdrawn: no longer carried.
  assert.equal(core.dropDelegation({ email: NINA }, ninas.grant.id).ok, true);
  assert.deepEqual(core.delegationsFor({ email: NINA }), []);
  assert.equal((await ask('start', { name: 'held' }, 'box-strict', { unsigned: true })).r.error?.code, 'signature_required');

  // Carried inline with the request that needs it, as a phone sends one for a
  // request the fleet places, and kept for the person asking.
  const inline = await delegation({ match: { name: 'placed' } });
  const r = await core.dispatch({ verb: 'start', params: { name: 'placed' }, actor: NINA, requester: { email: NINA, admin: true }, preferHost: 'box-strict', delegation: inline });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(core.delegationsFor({ email: NINA }).map((g) => g.id), [inline.grant.id]);
});

test('a refusal for want of a signature says what would have carried it, from where it came and what it asked', async () => {
  // A holder's journal: an Apply update from the iPhone, refused a quarter of
  // a second before the phone's key was listed, was sent to delegate to an
  // MCP client, which is neither where it came from nor a thing that covers
  // update (MCP_UNDELEGATED_VERBS). Each refusal now says its own way out,
  // from the box's refusal and from the coordinator's own alike.
  const { ask, core } = await fleet();
  const steps = /open the Fleetwright app on your phone, go to You → Delegations/;
  // How a phone comes to sign, under You › GitHub where both phones draw the
  // sign-in and the button that lists the key: it said "under Runners", a
  // heading that is gone (test/helpers/key-listing-words.js).
  const listing = YOU_GITHUB_WORDS.appRemedy;
  const notDelegated = /An MCP client is never delegated update, which restarts a machine somebody may be working on\. Apply it from the Fleetwright app, on the machine’s page, or run fleetwright-sidecar update on the box\./;

  // FROM A PHONE before its key is listed, refused by the box: how a phone
  // comes to sign, and not the steps.
  const phone = await ask('start', { name: 'from-phone' }, 'box-signers', { unsigned: true, fromApp: true });
  assert.equal(phone.r.error?.code, 'signature_required');
  assert.ok(phone.r.text.includes(listing), phone.r.text);
  assert.doesNotMatch(phone.r.text, steps);
  // FROM AN MCP CLIENT, for the one verb no delegation to it covers: where to
  // do it instead.
  const update = await ask('update', { restart: 'yes' }, 'box-signers', { unsigned: true });
  assert.equal(update.r.error?.code, 'signature_required');
  assert.equal(update.frames.length, 1, 'sent to the box, which decides');
  assert.match(update.r.text, notDelegated);
  assert.doesNotMatch(update.r.text, steps);
  // AND FOR SIGNING AN ENGINE IN, which the delegation a phone makes for an
  // MCP client does not carry: sent to allow that delegation, a person would
  // allow it and be refused again.
  assert.equal(core.setMember(null, 'debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer' }).ok, true);
  const signin = await ask('enginesignin', { member: 'debbie', engine: 'codex', action: 'start' }, 'box-signers', { unsigned: true });
  assert.equal(signin.r.error?.code, 'signature_required');
  assert.match(signin.r.text, /The delegation a phone makes for an MCP client does not carry signing an engine in\. Do it from the Fleetwright app, on the member’s Credentials, with Sign in on a machine\./);
  assert.doesNotMatch(signin.r.text, steps);
  // THE COORDINATOR'S OWN REFUSAL, for a box that takes only signed requests,
  // by the same rule, with nothing sent.
  const own = await ask('start', { name: 'strict-phone' }, 'box-strict', { unsigned: true, fromApp: true });
  assert.equal(own.frames.length, 0);
  assert.ok(own.r.text.includes(listing), own.r.text);
  assert.doesNotMatch(own.r.text, steps);
  const ownUpdate = await ask('update', { restart: 'yes' }, 'box-strict', { unsigned: true });
  assert.equal(ownUpdate.frames.length, 0);
  assert.match(ownUpdate.r.text, notDelegated);
  // A SIGNED update from the phone is not this refusal at all.
  assert.equal((await ask('update', { restart: 'yes' }, 'box-signers', { fromApp: true })).r.ok, true);
});

test('a box that enforces for the people it knows says what would have carried a request it refused unsigned', async () => {
  const { ask, core, privateJwk, kid } = await fleet();

  // Sent, because only the box knows whether it has seen Nina's key, and
  // refused there. The box says it was not signed; the fleet says what Nina
  // can do about it, which is the MCP client's whole way out.
  const bare = await ask('start', { name: 'from-mcp' }, 'box-signers', { unsigned: true });
  assert.equal(bare.frames.length, 1, 'sent to the box, which decides');
  assert.equal(bare.r.error?.code, 'signature_required');
  assert.match(bare.r.text, /^box-signers takes only requests a person signed, and this start from nina@example\.test was not signed\. Nothing was done\. /);
  assert.match(bare.r.text, /To fix it, open the Fleetwright app on your phone, go to You → Delegations, and under An MCP client tap Allow for a day or Allow for a week\. Then ask again\./);

  // With the phone's MCP delegation kept, the same request carries it and is
  // taken.
  const now = Date.now();
  const grant = { v: 1, id: 'mcp-client-0123456789', actor: NINA, verbs: ['start', 'stop', 'resume'], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000 };
  assert.equal(core.keepDelegation(NINA, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid }).ok, true);
  const carried = await ask('start', { name: 'from-mcp' }, 'box-signers', { unsigned: true });
  assert.equal(carried.r.ok, true, carried.r.text);
  assert.equal(carried.frames[0].delegation.grant.id, grant.id);
});

test('a renewal replaces what it renews, and a person’s short delegations give way to new ones', async () => {
  const { Delegations, MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  const store = new Delegations();
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  const make = async (/** @type {Record<string, any>} */ over) => {
    const grant = { v: 1, id: `grant-${String(++n).padStart(12, '0')}`, actor: NINA, verbs: ['provision'], hosts: ['*'], match: { template: 't-1' }, issuedAt: Date.now(), expires: Date.now() + 20 * 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  // Keeping machines ready, renewed every day: one kept, the newest.
  for (let i = 0; i < 3; i++) assert.equal(store.put(NINA, await make({ expires: Date.now() + (20 + i) * 86_400_000 })).ok, true);
  assert.deepEqual(store.listFor(NINA).map((g) => g.id), [`grant-${String(3).padStart(12, '0')}`]);
  // A request the fleet places, signed for ten minutes each, more than the
  // allowance holds: the nearest its end gives way each time.
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON + 4; i++) {
    assert.equal(store.put(NINA, await make({ verbs: ['start'], match: { name: `job-${i}` }, expires: Date.now() + 600_000 + i })).ok, true, `placed request ${i}`);
  }
  assert.equal(store.listFor(NINA).length, MAX_DELEGATIONS_PER_PERSON);
  assert.ok(store.listFor(NINA).some((g) => g.verbs[0] === 'provision'), 'a standing delegation gave way to a short one');
  // Standing ones are never dropped to make room.
  const full = new Delegations();
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON; i++) assert.equal(full.put(NINA, await make({ match: { template: `t-${i}` } })).ok, true);
  assert.equal(full.put(NINA, await make({ match: { template: 'one-more' } })).error?.code, 'too_many');
});

test('allowing an MCP client again with fewer members narrows it: the newer list takes the older one’s place, and the grant that names nobody is kept beside it', async () => {
  // The third review's finding. The lists themselves were compared, so a
  // person who allowed Debbie and Loose, turned Loose off and allowed again
  // kept both grants, and a start as Loose was still carried under the
  // first. Before the lists were compared at all, the new grant replaced it.
  const { Delegations, MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  const store = new Delegations();
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  const allow = async (/** @type {string[]|undefined} */ members) => {
    const grant = { v: 1, id: `mcp-grant-${String(++n).padStart(8, '0')}`, actor: NINA, verbs: ['start', 'stop', 'peek'], hosts: ['*'], match: {}, issuedAt: Date.now(), expires: Date.now() + 5 * 86_400_000 + n, ...(members ? { members } : {}) };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  const asLoose = () => store.cover({ actor: NINA, verb: 'start', params: { member: 'loose', task: 'x' } }, 'box-a', { asMember: 'loose' })?.grant.members ?? null;
  assert.equal(store.put(NINA, await allow(['debbie', 'loose'])).ok, true);
  assert.deepEqual(asLoose(), ['debbie', 'loose']);
  assert.equal(store.put(NINA, await allow(['debbie'])).ok, true);
  assert.deepEqual(store.listFor(NINA).map((g) => g.members), [['debbie']], 'the grant that named Loose is still kept');
  assert.equal(asLoose(), null, 'a start as Loose is still carried under a grant');
  // One that names nobody is another cover, for a box from before the field.
  assert.equal(store.put(NINA, await allow(undefined)).ok, true);
  assert.deepEqual(store.listFor(NINA).map((g) => g.members ?? null).sort(), [['debbie'], null].sort());
  // And a different selection is not one more of the eight a person keeps.
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON + 2; i++) assert.equal(store.put(NINA, await allow([`m${i}`])).ok, true, `selection ${i}`);
  assert.equal(store.listFor(NINA).length, 2);
});

test('a delegation that names members goes only to a box that can read one, and an older box is named as the thing to update', async () => {
  // `members` is in the bytes a phone signs. A box from before the field
  // rebuilds them without it and finds the grant badly signed, for every
  // verb: sent one, it answered that the request "was changed after it was
  // signed", to a person who had just allowed exactly this on their phone.
  const { ask, core, sent, privateJwk, kid } = await fleet();
  const now = Date.now();
  let n = 0;
  /** @param {Record<string, any>} over */
  const delegation = async (over = {}) => {
    const grant = { v: 1, id: `mcp-grant-${String(++n).padStart(8, '0')}`, actor: NINA, verbs: ['start', 'stop', 'peek'], hosts: ['*'], match: {}, issuedAt: now, expires: now + (7 + n) * 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  // box-strict takes only signed requests and has not been updated: it speaks 21.
  await core.onHostMessage('box-strict', { v: 21, kind: 'health', hostId: 'box-strict', health: health('box-strict', 21) });
  const wide = await delegation();
  assert.equal(core.keepDelegation(NINA, wide).ok, true);
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [wide.grant.id]);

  // SHE PICKS A MEMBER and allows it again. The two are different grants,
  // so the one the old box can read is still there to carry.
  assert.equal(core.keepDelegation(NINA, await delegation({ members: ['debbie'] })).ok, true);
  assert.deepEqual(core.delegationsFor({ email: NINA }).map((g) => g.members ?? null), [null, ['debbie']]);
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [wide.grant.id]);
  // A box that speaks 22 is carried either; one with an empty list is a grant with a list.
  assert.equal((await ask('start', { name: 'job' }, 'box-a', { unsigned: true })).frames[0].delegation !== undefined, true);

  // ONLY THE ONE THAT NAMES MEMBERS COVERS IT: refused here, in words that
  // name the box as the thing to update, and nothing reaches it.
  assert.equal(core.dropDelegation({ email: NINA }, wide.grant.id).ok, true);
  const before = sent['box-strict'].length;
  const refused = await ask('start', { name: 'job' }, 'box-strict', { unsigned: true });
  assert.equal(refused.r.error?.code, 'host_outdated');
  assert.equal(
    refused.r.text,
    'box-strict is too old to read what nina@example.test allowed for this start: it speaks protocol 21, and a delegation that names members needs 22. ' +
      'It would answer that the delegation is badly signed, which it is not. Update box-strict, from its page in the app or with fleetwright-sidecar update on it, ' +
      'or use a machine that is up to date. Nothing was sent.',
  );
  assert.equal(sent['box-strict'].length, before, 'a grant the box cannot read was sent to it');
  assert.equal(core.keepDelegation(NINA, await delegation({ members: [] })).ok, true);
  assert.equal((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).r.error?.code, 'host_outdated', 'an empty list is signed as a list');
  // A list took the place of a list, so Debbie is allowed again to go on.
  assert.deepEqual(core.delegationsFor({ email: NINA }).map((g) => g.members ?? null), [[]]);
  const naming = await delegation({ members: ['debbie'] });
  assert.equal(core.keepDelegation(NINA, naming).ok, true);

  // A BOX THAT TAKES UNSIGNED WORK is sent the request without the grant,
  // which is how it takes it, and never with one it would call forged.
  await core.onHostMessage('box-a', { v: 21, kind: 'health', hostId: 'box-a', health: health('box-a', 21) });
  const plain = await ask('start', { name: 'job' }, 'box-a', { unsigned: true });
  assert.equal(plain.r.ok, true, plain.r.text);
  assert.deepEqual(plain.frames.map((f) => f.delegation), [undefined]);
  // Updated, the old box is carried the grant that names members.
  await core.onHostMessage('box-strict', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-strict', health: health('box-strict') });
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.members), [['debbie']]);

  // AT A SESSION THAT RUNS AS A MEMBER, the grant that names the member is
  // the one carried, though another covers the verb and runs out sooner:
  // a box that takes only signed requests refuses the other there.
  const sooner = await delegation({ expires: now + 86_400_000 });
  assert.equal(core.keepDelegation(NINA, sooner).ok, true);
  await core.onHostMessage('box-strict', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-strict', health: { ...health('box-strict'), sessions: [
    { name: 'debbies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: `fleet:${NINA}` },
    { name: 'ninas', status: 'running', createdBy: `fleet:${NINA}` },
  ] } });
  assert.deepEqual((await ask('stop', { name: 'debbies' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [naming.grant.id]);
  assert.deepEqual((await ask('stop', { name: 'ninas' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [sooner.grant.id]);
});

// THE FLEET IN EVERY SIGNATURE (protocol 27). Two fleets on one coordinator,
// as `fleet` on GET /api/me names them.
const FLEET_A = 'k3v9q2m7x4t8w1p6r5zc';
const FLEET_B = 'b7n2c9d4f1g6h3j8k5mq';

test('a signature made for this fleet goes to a box that can check it, and one made for another fleet, or for a box too old, goes unsigned', async () => {
  // Sent on, each of these would reach the box as a signature that does not
  // hold, which is the count that means somebody tampered with it: one for
  // another fleet holds at none of this one's boxes, and a box from before
  // 27 rebuilds the bytes without the fleet.
  const { ask, core, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-a');
  await core.onHostMessage('box-b', { v: 26, kind: 'health', hostId: 'box-b', health: health('box-b', 26) });
  const carried = async (/** @type {string} */ host, /** @type {string|undefined} */ fleetId) => {
    const { r, frames, sig } = await ask('start', { name: 'build' }, host, fleetId ? { fleet: fleetId } : {});
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(frames.map((f) => f.host), [host]);
    return frames[0].sig === sig;
  };
  assert.equal(await carried('box-a', FLEET_A), true, 'made for this fleet, to a box at 27');
  assert.equal(await carried('box-a', FLEET_B), false, 'made for another fleet');
  assert.equal(await carried('box-a', undefined), true, 'made before 27, as it always was');
  assert.equal(await carried('box-b', FLEET_A), false, 'made for this fleet, to a box at 26');
  assert.equal(await carried('box-b', undefined), true, 'made before 27, to a box at 26');
  // A fleet with no id has nothing such a signature could have been made for.
  core.fleetId = null;
  assert.equal(await carried('box-a', FLEET_A), false);
  assert.equal(await carried('box-a', undefined), true);
});

test('the list of machines says what each last said it speaks, for a signer choosing whether to sign for the fleet, and null before it has said', async () => {
  const { admit } = await import('./helpers/enrolled-hosts.js');
  const core = new CoordinatorCore({ logger: QUIET });
  await admit(core, 'pi');
  await admit(core, 'pi-quiet');
  await core.onHostMessage('pi', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'pi', health: health('pi', 26) });
  for (const requester of [{ email: NINA, admin: false }, { email: 'boss@example.test', admin: true }]) {
    // By name: the list's own order is newest enrolment first, which two
    // admitted in the same millisecond do not settle.
    const said = core.enrolledHostsFor(requester).map((h) => [h.hostId, h.protocol]).sort(([a], [b]) => String(a).localeCompare(String(b)));
    assert.deepEqual(said, [['pi', 26], ['pi-quiet', null]]);
  }
});

test('a delegation is kept only for this fleet, and one made for it goes only to a box that can read it', async () => {
  const { ask, core, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-strict');
  const now = Date.now();
  /** @param {string} id @param {Record<string, any>} [over] */
  const delegation = async (id, over = {}) => {
    const grant = { v: 1, id, actor: NINA, verbs: ['start', 'stop', 'peek'], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  const theirs = core.keepDelegation(NINA, await delegation('mcp-grant-theirs-0001', { fleet: FLEET_B }));
  assert.equal(theirs.ok, false);
  assert.equal(/** @type {any} */ (theirs).error.code, 'wrong_fleet');
  const ours = await delegation('mcp-grant-ours-00001', { fleet: FLEET_A });
  assert.equal(core.keepDelegation(NINA, ours).ok, true);
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.fleet), [FLEET_A]);

  // A box that takes only signed requests and speaks 26 is named as the thing to update, and sent nothing.
  await core.onHostMessage('box-strict', { v: 26, kind: 'health', hostId: 'box-strict', health: health('box-strict', 26) });
  const refused = await ask('start', { name: 'job' }, 'box-strict', { unsigned: true });
  assert.equal(refused.r.error?.code, 'host_outdated');
  assert.match(refused.r.text, /^box-strict is too old to read what nina@example\.test allowed for this start: it speaks protocol 26, and a delegation made for this fleet needs 27\./);
  assert.deepEqual(refused.frames, []);
  // One made before 27 is kept beside it, the other form of the same grant, and is the one carried there.
  const before = await delegation('mcp-grant-before-0001');
  assert.equal(core.keepDelegation(NINA, before).ok, true);
  assert.deepEqual(core.delegations.listFor(NINA).map((g) => g.fleet ?? null), [FLEET_A, null]);
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [before.grant.id]);

  // A fleet with no id keeps none made for one.
  core.fleetId = null;
  assert.equal(/** @type {any} */ (core.keepDelegation(NINA, ours)).error?.code, 'wrong_fleet');
});

// ONE GRANT MADE BOTH WAYS IS ONE DELEGATION. A phone that cannot tell that
// every box speaks 27 signs each grant for the fleet and without it, and the
// two were counted as two of a person's eight: an MCP client and machines
// kept ready took six, and a request the fleet placed, whose other form is
// kept a round trip ahead of it, pushed that other form out to make room for
// itself, or was refused. The list showed the two as identical rows.
test('one grant made both ways is one delegation: counted once, listed once and revoked together for a phone that asks in pairs, and never pushed out by its own other form', async () => {
  const { MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  const now = Date.now();
  let n = 0;
  /** A coordinator with this fleet's id, and Nina's phone to sign with. */
  const coordinator = async () => {
    const f = await fleet();
    f.core.fleetId = FLEET_A;
    /** Signed as a phone signs it, a few milliseconds after the last. @param {Record<string, any>} over */
    const signed = async (over) => {
      const at = now + ++n;
      const grant = { v: 1, id: `twin-grant-${String(n).padStart(8, '0')}`, actor: NINA, verbs: ['provision'], hosts: ['*'], match: {}, issuedAt: at, expires: at + 30 * 86_400_000, ...over };
      return { grant, sig: await sign(f.privateJwk, delegationSigningInput(grant)), kid: f.kid };
    };
    /** Both forms of one grant, the one without the fleet first, as a phone sends them. @param {Record<string, any>} over */
    const bothWays = async (over) => {
      const without = await signed(over);
      const lived = without.grant.expires - without.grant.issuedAt;
      const at = without.grant.issuedAt + 400;
      return { without, made: await signed({ ...over, fleet: FLEET_A, issuedAt: at, expires: at + lived }) };
    };
    /** A request the fleet places, for ten minutes, both ways. */
    const placed = () => bothWays({ verbs: ['start'], match: { title: 'nightly' }, issuedAt: now + n + 1, expires: now + n + 1 + 600_000 });
    const ids = () => f.core.delegations.listFor(NINA).map((g) => g.id);
    return { core: f.core, signed, bothWays, placed, ids };
  };

  // SEVEN STANDING, AND A REQUEST THE FLEET PLACES: the form it does not
  // carry is kept first, and the one it carries took its place.
  {
    const { core, signed, placed, ids } = await coordinator();
    for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON - 1; i++) assert.equal(core.keepDelegation(NINA, await signed({ match: { template: `t-${i}` } })).ok, true, `standing ${i}`);
    const request = await placed();
    assert.equal(core.keepDelegation(NINA, request.without).ok, true);
    assert.equal(core.keepDelegation(NINA, request.made).ok, true);
    assert.deepEqual([request.without, request.made].map((d) => ids().includes(d.grant.id)), [true, true], 'a grant pushed out its own other form');
    // LISTED ONCE, to a phone that asks in pairs: the form made for the fleet, with the other beside it for the phone to revoke at the minter.
    const rows = core.delegationsFor({ email: NINA }, { pairs: true });
    assert.equal(rows.length, MAX_DELEGATIONS_PER_PERSON);
    assert.deepEqual(rows.find((g) => g.id === request.made.grant.id)?.twin, { id: request.without.grant.id, expires: request.without.grant.expires });
    assert.equal(rows.some((g) => g.id === request.without.grant.id), false, 'the other form was listed as a row of its own');
  }

  // THREE MADE BOTH WAYS AND FOUR NOT: seven of the eight, and room for a placed request beside them.
  const { core, signed, bothWays, placed, ids } = await coordinator();
  const pairs = [];
  for (let i = 0; i < 3; i++) {
    const pair = await bothWays({ match: { template: `t-${i}` } });
    pairs.push(pair);
    for (const d of [pair.without, pair.made]) assert.equal(core.keepDelegation(NINA, d).ok, true, `both ways ${i}`);
  }
  for (let i = 3; i < MAX_DELEGATIONS_PER_PERSON - 1; i++) assert.equal(core.keepDelegation(NINA, await signed({ match: { template: `t-${i}` } })).ok, true, `standing ${i}`);
  const request = await placed();
  for (const d of [request.without, request.made]) assert.equal(core.keepDelegation(NINA, d).ok, true, 'a placed request had no room');
  assert.equal(core.delegationsFor({ email: NINA }, { pairs: true }).length, MAX_DELEGATIONS_PER_PERSON);

  // A NINTH: the short one gives way, both forms of it, and the standing ones stay.
  assert.equal(core.keepDelegation(NINA, await signed({ match: { template: 't-ninth' } })).ok, true);
  assert.deepEqual([request.without, request.made].map((d) => ids().includes(d.grant.id)), [false, false]);
  assert.equal(core.delegationsFor({ email: NINA }, { pairs: true }).length, MAX_DELEGATIONS_PER_PERSON);
  assert.equal(/** @type {any} */ (core.keepDelegation(NINA, await signed({ match: { template: 't-tenth' } }))).error?.code, 'too_many');

  // REVOKED TOGETHER, by either id, for a phone that asks in pairs.
  assert.equal(core.dropDelegation({ email: NINA }, pairs[0].without.grant.id, { pairs: true }).ok, true);
  assert.deepEqual([pairs[0].without, pairs[0].made].map((d) => ids().includes(d.grant.id)), [false, false]);
  assert.equal(core.dropDelegation({ email: NINA }, pairs[1].made.grant.id, { pairs: true }).ok, true);
  assert.deepEqual([pairs[1].without, pairs[1].made].map((d) => ids().includes(d.grant.id)), [false, false]);

  // NOT EVERY GRANT ALIKE BUT FOR THE FLEET IS THE OTHER FORM OF IT: two
  // signed a week apart are two delegations, each revoked by itself.
  const earlier = await signed({ match: { template: 't-week' }, issuedAt: now - 7 * 86_400_000, expires: now + 23 * 86_400_000 });
  const fresh = await signed({ match: { template: 't-week' }, fleet: FLEET_A });
  for (const d of [earlier, fresh]) assert.equal(core.keepDelegation(NINA, d).ok, true);
  assert.equal(core.delegationsFor({ email: NINA }, { pairs: true }).length, MAX_DELEGATIONS_PER_PERSON);
  assert.equal(core.dropDelegation({ email: NINA }, fresh.grant.id, { pairs: true }).ok, true);
  assert.equal(ids().includes(earlier.grant.id), true, 'a grant signed a week apart was revoked with it');
});

// AN APP FROM BEFORE PAIRS reads no `twin`. Listed one row for a grant made
// both ways, it revoked one id at the minter, the coordinator stopped
// carrying both, and the other form stayed good at every box for as long as
// it was signed for, with no row left to revoke it from.
test('to an app that does not ask in pairs, each form of a grant made both ways is a row of its own, and is withdrawn by itself', async () => {
  const f = await fleet();
  f.core.fleetId = FLEET_A;
  const at = Date.now();
  /** @param {string} id @param {Record<string, any>} over */
  const signed = async (id, over = {}) => {
    const grant = { v: 1, id, actor: NINA, verbs: ['provision'], hosts: ['*'], match: {}, issuedAt: at, expires: at + 30 * 86_400_000, ...over };
    return { grant, sig: await sign(f.privateJwk, delegationSigningInput(grant)), kid: f.kid };
  };
  const without = await signed('older-app-without-0001');
  const made = await signed('older-app-made-000001', { fleet: FLEET_A, issuedAt: at + 400, expires: at + 400 + 30 * 86_400_000 });
  for (const d of [without, made]) assert.equal(f.core.keepDelegation(NINA, d).ok, true);
  const rows = f.core.delegationsFor({ email: NINA });
  assert.deepEqual(rows.map((g) => [g.id, g.twin ?? null]).sort(), [[made.grant.id, null], [without.grant.id, null]]);
  // Revoking the first row withdraws that form alone; the second row is still there to revoke.
  assert.equal(f.core.dropDelegation({ email: NINA }, made.grant.id).ok, true);
  assert.deepEqual(f.core.delegationsFor({ email: NINA }).map((g) => g.id), [without.grant.id]);
  assert.equal(f.core.dropDelegation({ email: NINA }, without.grant.id).ok, true);
  assert.deepEqual(f.core.delegationsFor({ email: NINA }), []);
});

// RENEWING ONE FORM OF A PAIR. Renewed an hour after the pair was made, the
// fleet form was no longer the other form of anything left, so a person at
// eight had nine; and a restart re-ran every grant through the rules for
// taking one in, refused the ninth, the renewal itself, with nobody told, and
// kept the form a box pinned to its fleet refuses.
test('renewing one form of a grant made both ways takes the other form with it, and a restart keeps every grant it was holding', async () => {
  const { Delegations, MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  let clock = Date.now();
  const store = new Delegations({ now: () => clock });
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  /** @param {Record<string, any>} over */
  const signed = async (over) => {
    const at = clock + ++n;
    const grant = { v: 1, id: `renew-grant-${String(n).padStart(8, '0')}`, actor: NINA, verbs: ['provision'], hosts: ['*'], match: { template: 't-kept' }, issuedAt: at, expires: at + 30 * 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON - 1; i++) assert.equal(store.put(NINA, await signed({ match: { template: `t-${i}` } })).ok, true, `standing ${i}`);
  const without = await signed({});
  const made = await signed({ fleet: FLEET_A });
  for (const d of [without, made]) assert.equal(store.put(NINA, d).ok, true);
  assert.equal(store.listFor(NINA).length, MAX_DELEGATIONS_PER_PERSON + 1, 'the pair was not kept both ways');

  // An hour on, the fleet form alone is renewed.
  clock += 3_600_000;
  const renewed = await signed({ fleet: FLEET_A });
  assert.equal(store.put(NINA, renewed).ok, true);
  const held = store.listFor(NINA).map((g) => g.id);
  assert.equal(held.includes(renewed.grant.id), true);
  assert.equal(held.includes(without.grant.id), false, 'the form the renewal parted from its pair was kept, as one more of the eight');
  assert.equal(held.length, MAX_DELEGATIONS_PER_PERSON);
  // And a restart now keeps the renewal, and eight.
  const probe = new Delegations({ now: () => clock, log: { error: (line) => assert.fail(line) } });
  probe.restore(JSON.parse(JSON.stringify(store.serialise())));
  assert.deepEqual(probe.listFor(NINA).map((g) => g.id).sort(), [...held].sort());

  // Its other form renewed after it is its pair again, and needs no room.
  const renewedWithout = await signed({});
  assert.equal(store.put(NINA, renewedWithout).ok, true);
  assert.equal(store.listFor(NINA).length, MAX_DELEGATIONS_PER_PERSON + 1);

  // A restart keeps what was held, all of it.
  const errors = /** @type {string[]} */ ([]);
  const back = new Delegations({ now: () => clock, log: { error: (line) => errors.push(line) } });
  back.restore(JSON.parse(JSON.stringify(store.serialise())));
  assert.deepEqual(back.listFor(NINA).map((g) => g.id), store.listFor(NINA).map((g) => g.id));
  assert.deepEqual(errors, []);
});

// A RENEWAL MADE WITHOUT THE FLEET, from a second device on an app from
// before 27, took the form made for the fleet with it as the other form of
// what it renewed. What was left was the grant for every box, which a box
// pinned to its fleet refuses, and which of the two a person held turned on
// whichever device had renewed last.
test('a renewal made without the fleet leaves the form made for it, and needs room when the two are no longer a pair', async () => {
  const { Delegations, MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  let clock = Date.now();
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  /** @param {Record<string, any>} over */
  const signed = async (over) => {
    const at = clock + ++n;
    const grant = { v: 1, id: `older-renew-${String(n).padStart(8, '0')}`, actor: NINA, verbs: ['provision'], hosts: ['*'], match: { template: 't-kept' }, issuedAt: at, expires: at + 30 * 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  const want = { actor: NINA, verb: 'provision', params: { template: 't-kept' } };

  // The pair, from a phone that speaks 27; a day on, the form without the fleet alone, from one that does not.
  const store = new Delegations({ now: () => clock });
  const without = await signed({});
  const made = await signed({ fleet: FLEET_A });
  for (const d of [without, made]) assert.equal(store.put(NINA, d).ok, true);
  clock += 86_400_000;
  const renewal = await signed({});
  assert.equal(store.put(NINA, renewal).ok, true);
  assert.deepEqual(store.listFor(NINA).map((g) => g.id).sort(), [made.grant.id, renewal.grant.id].sort(), 'the form made for the fleet went with a renewal made without it');
  assert.equal(store.cover(want, 'box-a', { readsFleet: true })?.grant.id, made.grant.id);
  assert.equal(store.cover(want, 'box-a', { readsFleet: false })?.grant.id, renewal.grant.id);

  // At a full allowance the two would be nine, so the renewal is refused and the pair stays as it was.
  const full = new Delegations({ now: () => clock });
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON - 1; i++) assert.equal(full.put(NINA, await signed({ match: { template: `t-${i}` } })).ok, true, `standing ${i}`);
  const pair = [await signed({}), await signed({ fleet: FLEET_A })];
  for (const d of pair) assert.equal(full.put(NINA, d).ok, true);
  clock += 86_400_000;
  const late = await signed({});
  assert.equal(/** @type {any} */ (full.put(NINA, late)).error?.code, 'too_many');
  const held = full.listFor(NINA).map((g) => g.id);
  assert.deepEqual([...pair.map((d) => held.includes(d.grant.id)), held.includes(late.grant.id)], [true, true, false]);
});

test('a restart keeps a grant the rules for taking one in would refuse now, and says so when the byte bound drops one', async () => {
  const { Delegations, MAX_DELEGATIONS_PER_PERSON, MAX_DELEGATION_STORE_BYTES } = await import('../src/fleet/coordinator/delegations.js');
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  const now = Date.now();
  /** @param {string} actor @param {number} i @param {number} [lives] */
  const signed = async (actor, i, lives = 30 * 86_400_000) => {
    const grant = { v: 1, id: `restore-grant-${String(i).padStart(8, '0')}`, actor, verbs: ['provision'], hosts: ['*'], match: { template: `t-${i}` }, issuedAt: now, expires: now + lives };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  // Nine standing ones, as a store written before a rule tightened would hold.
  const nine = [];
  for (let i = 0; i < MAX_DELEGATIONS_PER_PERSON + 1; i++) nine.push(await signed(NINA, i));
  const errors = /** @type {string[]} */ ([]);
  const store = new Delegations({ log: { error: (line) => errors.push(line) } });
  store.restore([[NINA, nine]]);
  assert.equal(store.listFor(NINA).length, MAX_DELEGATIONS_PER_PERSON + 1, 'a grant that was held was dropped on restore');
  assert.deepEqual(errors, []);

  // Wider than the bound: the ones nearest their end go, each said.
  const rows = [];
  for (let i = 0; JSON.stringify(rows).length <= MAX_DELEGATION_STORE_BYTES; i++) rows.push([`${String(i).padStart(5, '0')}${'e'.repeat(50)}@example.test`, [await signed(`${String(i).padStart(5, '0')}${'e'.repeat(50)}@example.test`, 1000 + i, 86_400_000 + i)]]);
  store.restore(rows);
  assert.ok(JSON.stringify(store.serialise()).length <= MAX_DELEGATION_STORE_BYTES);
  assert.ok(errors.length >= 1, 'a grant was dropped on restore with nothing said');
  assert.match(errors[0], /^delegations: dropped 00000e+@example\.test's restore-grant-00001000 on restore: the store came back wider than 100000 bytes/);
});

test('a full delegation store still fits in one Durable Object value', async () => {
  const { Delegations, MAX_DELEGATION_STORE_BYTES } = await import('../src/fleet/coordinator/delegations.js');
  const store = new Delegations();
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let refused = false;
  for (let i = 0; i < 5000 && !refused; i++) {
    const actor = `${String(i).padStart(5, '0')}${'e'.repeat(50)}@example.test`;
    const grant = { v: 1, id: `g${String(i).padStart(20, '0')}`, actor, verbs: ['provision', 'vmctl'], hosts: ['*'], match: { template: '0'.repeat(36) }, issuedAt: Date.now(), expires: Date.now() + 86_400_000 };
    const r = store.put(actor, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid });
    if (r.ok === false) refused = true;
  }
  assert.ok(refused, 'the delegation store did not refuse');
  assert.ok(JSON.stringify(store.serialise()).length <= MAX_DELEGATION_STORE_BYTES);
});

// A SESSION'S GRANT TO START SESSIONS (protocol 26) is carried only with a
// request the fleet makes for its own tree, and is kept beside a person's
// other grants rather than among them. Chosen for an ordinary request, a
// person's MCP `stop` went under it and the box refused it as outside the
// tree; let in among the eight, a ninth standing grant pushed it out.
test('a grant to start sessions is carried only for its own tree, and has an allowance of its own that never gives way', async () => {
  const { Delegations, MAX_DELEGATIONS_PER_PERSON } = await import('../src/fleet/coordinator/delegations.js');
  const { MAX_SPAWN_GRANTS_PER_PERSON, SPAWN_GRANT_MAX_MS } = await import('../src/fleet/protocol/spawn.js');
  const store = new Delegations();
  const { privateJwk, publicJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  const signed = async (/** @type {Record<string, any>} */ over) => {
    const grant = { v: 1, id: `grant-${String(++n).padStart(12, '0')}`, actor: NINA, verbs: ['start', 'peek', 'stop'], hosts: ['*'], match: {}, issuedAt: Date.now(), expires: Date.now() + 86_400_000 + n, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  const tree = (/** @type {number} */ i) => `tree-${String(i).padStart(16, '0')}`;
  const spawnOf = (/** @type {number} */ i) => ({ spawn: { tree: tree(i), depth: 3, perDay: 20, mode: 'safe', engines: '' } });
  // An MCP client's grant, and a live spawn grant that runs out sooner.
  const mcp = await signed({ expires: Date.now() + 5 * 86_400_000 });
  const spawned = await signed(spawnOf(0));
  assert.equal(store.put(NINA, mcp).ok, true);
  assert.equal(store.put(NINA, spawned).ok, true);
  const stop = { actor: NINA, verb: 'stop', params: { name: 'nightly' } };
  assert.equal(store.cover(stop, 'box-a')?.grant.id, mcp.grant.id, 'an ordinary stop went under the spawn grant');
  assert.equal(store.cover(stop, 'box-a', { tree: tree(0) })?.grant.id, spawned.grant.id, 'the tree’s stop did not go under its grant');
  assert.equal(store.cover(stop, 'box-a', { tree: tree(9) }), null, 'a tree with no grant was carried under another');
  // A child start is covered by nothing but its tree's grant.
  const child = { actor: NINA, verb: 'start', params: { task: 'x', mode: 'safe', tree: tree(0), treeDepth: 1, treeParent: 'box-a/root' } };
  assert.equal(store.cover(child, 'box-a'), null, 'a child start was carried under an MCP grant');
  assert.equal(store.cover(child, 'box-a', { tree: tree(0) })?.grant.id, spawned.grant.id);

  // ITS OWN ALLOWANCE: eight of them beside eight standing others, and a
  // second session's grant is a second grant however alike the two look.
  for (let i = 1; i < MAX_SPAWN_GRANTS_PER_PERSON; i++) assert.equal(store.put(NINA, await signed(spawnOf(i))).ok, true, `spawn grant ${i}`);
  // Seven others, the MCP client's among them: one short of their eight.
  for (let i = 1; i < MAX_DELEGATIONS_PER_PERSON - 1; i++) assert.equal(store.put(NINA, await signed({ verbs: ['provision'], match: { template: `t-${i}` }, expires: Date.now() + 20 * 86_400_000 })).ok, true, `standing grant ${i}`);
  assert.equal(store.listFor(NINA).filter((g) => g.spawn).length, MAX_SPAWN_GRANTS_PER_PERSON);
  // The ninth is refused, in the words You › Delegations is named in, and no
  // live one gives way to it, not even to a short one for a placed request.
  const ninth = store.put(NINA, await signed(spawnOf(99)));
  assert.deepEqual([ninth.ok, ninth.ok === false && ninth.error.code, ninth.ok === false && ninth.text], [false, 'too_many', 'You have 8 sessions that may start others already. Revoke one under You › Delegations first.']);
  assert.equal(store.put(NINA, await signed({ verbs: ['start'], match: { name: 'job' }, expires: Date.now() + 600_000 })).ok, true, 'the eighth other grant was refused for spawn grants it does not share an allowance with');
  assert.equal(store.listFor(NINA).filter((g) => g.spawn).length, MAX_SPAWN_GRANTS_PER_PERSON, 'a spawn grant gave way to a short one');
  // Seven days at most, refused here before a box would.
  const week = await signed({ ...spawnOf(98), issuedAt: Date.now(), expires: Date.now() + SPAWN_GRANT_MAX_MS + 1 });
  const long = store.put(NINA, week);
  assert.deepEqual([long.ok === false && long.error.code, long.ok === false && long.text], ['bad_params', 'A grant to start sessions lasts seven days at most.']);
});

test('a box that has dialled again is sent nothing made for this fleet until it has been told the fleet again', async () => {
  // Its report from the last connection is still on the books after it
  // dials again, saying 27, and what it was told then it may not hold now:
  // a box whose pin was cleared by hand would check a v2 signature against
  // no fleet and call it forged. So nothing made for the fleet goes until it
  // has been told on this connection (#tellFleet). Asked of `send` itself:
  // a placement waits for the box's first report anyway, and that report is
  // when it is told; this is the rule every other way to a box relies on.
  const { core, sent, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-a');
  await tell('box-strict');
  assert.ok(sent['box-a'].some((m) => m.kind === 'config' && m.values?.fleet === FLEET_A), 'the box was never told its fleet');
  let n = 0;
  const signedTo = async (/** @type {string} */ hostId) => {
    const id = `redial-intent-${String(++n).padStart(4, '0')}`;
    const issuedAt = Date.now();
    const params = { name: 'build' };
    const sig = await sign(privateJwk, intentSigningInput({ actor: NINA, id, issuedAt, params, verb: 'stop' }, hostId, FLEET_A));
    const before = sent[hostId].length;
    await core.send(core.registry.hosts.get(hostId), { verb: 'stop', params, actor: NINA, id, sig, kid, issuedAt, signedOver: { id, actor: NINA, host: hostId, params, fleet: FLEET_A } });
    const frame = sent[hostId].slice(before).find((m) => m.kind === 'intent');
    return frame?.sig === sig;
  };
  assert.equal(await signedTo('box-a'), true, 'told on this connection, and still not carried');

  // It dials again: the same report on the books, and nothing said since.
  const answering = (/** @type {string} */ id) => (/** @type {any} */ msg) => {
    sent[id].push(msg);
    if (msg.kind === 'intent') queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ok: true, text: 'done' }));
  };
  core.hostConnected('box-a', answering('box-a'));
  assert.equal(core.registry.hosts.get('box-a')?.health?.protocol, PROTOCOL_VERSION, 'the last report was not kept, so this asks nothing');
  assert.equal(await signedTo('box-a'), false, 'a signature made for the fleet went to a box not told it since it dialled again');
  await tell('box-a');
  assert.equal(await signedTo('box-a'), true);

  // The same for a grant made for the fleet, at a box that takes only signed requests.
  const now = Date.now();
  const grant = { v: 1, id: 'mcp-grant-redial-0001', actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000, fleet: FLEET_A };
  assert.equal(core.keepDelegation(NINA, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid }).ok, true);
  core.hostConnected('box-strict', answering('box-strict'));
  const before = sent['box-strict'].length;
  const waiting = await core.send(core.registry.hosts.get('box-strict'), { verb: 'start', params: { name: 'job' }, actor: NINA, id: 'redial-start-0001' });
  assert.equal(waiting.error?.code, 'host_not_ready', waiting.text);
  assert.match(waiting.text, /^box-strict has just connected and has not yet been told which fleet it is in/);
  assert.deepEqual(sent['box-strict'].slice(before).filter((m) => m.kind === 'intent'), []);
});

test('a request signed for this fleet, at a box that takes only signed ones and has just dialled again, is to be asked again, and is not called changed', async () => {
  // Stripped of its signature until the box is told its fleet, it was then
  // refused here as a request "changed on its way there", which nobody did,
  // to a person who had only to ask again. Said as the grant path says it.
  const { core, sent, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-strict');
  core.hostConnected('box-strict', (/** @type {any} */ msg) => void sent['box-strict'].push(msg));
  const id = 'redial-strict-000001';
  const issuedAt = Date.now();
  const params = { name: 'build' };
  const sig = await sign(privateJwk, intentSigningInput({ actor: NINA, id, issuedAt, params, verb: 'stop' }, 'box-strict', FLEET_A));
  const before = sent['box-strict'].length;
  const r = await core.send(core.registry.hosts.get('box-strict'), { verb: 'stop', params, actor: NINA, id, sig, kid, issuedAt, signedOver: { id, actor: NINA, host: 'box-strict', params, fleet: FLEET_A } });
  assert.equal(r.error?.code, 'host_not_ready', r.text);
  assert.equal(r.text, 'box-strict has just connected and has not yet been told which fleet it is in, so it cannot check what nina@example.test allowed for this stop here. Ask again in a moment. Nothing was sent.');
  assert.deepEqual(sent['box-strict'].slice(before).filter((m) => m.kind === 'intent'), []);
});

test('while a box waits to be told its fleet, a request signed for it still goes under a grant made without the fleet, and one taken only signed is asked for again rather than sent bare', async () => {
  // Held at once, a request signed for the fleet was refused here as
  // host_not_ready before any grant was looked for, though a grant made
  // without the fleet, naming the box, carried it before it was held. And an
  // engine sign-in, which every box takes only signed, went stripped and
  // bare to a box that takes unsigned work, which then refused it.
  const { core, sent, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  const answering = (/** @type {string} */ id) => (/** @type {any} */ msg) => {
    sent[id].push(msg);
    if (msg.kind === 'intent') queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ok: true, text: 'done' }));
  };
  let n = 0;
  /** Signed for this fleet, to `hostId`, and sent; what reached the box. @param {string} hostId @param {string} verb @param {Record<string, unknown>} params */
  const signedTo = async (hostId, verb, params) => {
    const id = `untold-cover-${String(++n).padStart(6, '0')}`;
    const issuedAt = Date.now();
    const sig = await sign(privateJwk, intentSigningInput({ actor: NINA, id, issuedAt, params, verb }, hostId, FLEET_A));
    const before = sent[hostId].length;
    const r = await core.send(core.registry.hosts.get(hostId), { verb, params, actor: NINA, id, sig, kid, issuedAt, signedOver: { id, actor: NINA, host: hostId, params, fleet: FLEET_A } });
    return { r, frames: sent[hostId].slice(before).filter((m) => m.kind === 'intent') };
  };

  // A box that takes only signed requests, dialled again, and a grant Nina made without the fleet that names it.
  await tell('box-strict');
  core.hostConnected('box-strict', answering('box-strict'));
  const now = Date.now();
  const grant = { v: 1, id: 'v1-grant-untold-0001', actor: NINA, verbs: ['stop'], hosts: ['box-strict'], match: {}, issuedAt: now, expires: now + 86_400_000 };
  assert.equal(core.keepDelegation(NINA, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid }).ok, true);
  const stop = await signedTo('box-strict', 'stop', { name: 'build' });
  assert.equal(stop.r.ok, true, stop.r.text);
  assert.deepEqual(stop.frames.map((f) => [f.sig ?? null, f.delegation?.grant.id]), [[null, grant.id]]);

  // A box that takes unsigned work, dialled again: an engine sign-in is not sent to it bare.
  await tell('box-a');
  core.hostConnected('box-a', answering('box-a'));
  const signin = await signedTo('box-a', 'enginesignin', { engine: 'codex', action: 'start' });
  assert.equal(signin.r.error?.code, 'host_not_ready', signin.r.text);
  assert.deepEqual(signin.frames, []);
  // Anything else goes there unsigned, as it takes it.
  const plain = await signedTo('box-a', 'stop', { name: 'build' });
  assert.equal(plain.r.ok, true, plain.r.text);
  assert.deepEqual(plain.frames.map((f) => f.sig ?? null), [null]);
});

// A BOX PINNED TO ITS FLEET ON DISK dials again, and until its first report
// it has not been told the fleet on this connection. A request the person
// signed for the fleet was stripped and sent under a grant made without the
// fleet for every box, which such a box refuses as made without its fleet,
// though the person had signed for it. One that names the box it takes.
test('while a box waits to be told its fleet, a grant made without it for every box is not carried there, and the request is asked for again', async () => {
  const { core, sent, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-strict');
  core.hostConnected('box-strict', (/** @type {any} */ msg) => {
    sent['box-strict'].push(msg);
    if (msg.kind === 'intent') queueMicrotask(() => void core.onHostMessage('box-strict', { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ok: true, text: 'done' }));
  });
  const now = Date.now();
  /** @param {string} id @param {string[]} hosts */
  const keep = async (id, hosts) => {
    const grant = { v: 1, id, actor: NINA, verbs: ['stop'], hosts, match: {}, issuedAt: now, expires: now + 86_400_000 };
    assert.equal(core.keepDelegation(NINA, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid }).ok, true);
    return grant;
  };
  let n = 0;
  const stop = async () => {
    const id = `untold-every-${String(++n).padStart(6, '0')}`;
    const issuedAt = Date.now();
    const params = { name: 'build' };
    const sig = await sign(privateJwk, intentSigningInput({ actor: NINA, id, issuedAt, params, verb: 'stop' }, 'box-strict', FLEET_A));
    const before = sent['box-strict'].length;
    const r = await core.send(core.registry.hosts.get('box-strict'), { verb: 'stop', params, actor: NINA, id, sig, kid, issuedAt, signedOver: { id, actor: NINA, host: 'box-strict', params, fleet: FLEET_A } });
    return { r, frames: sent['box-strict'].slice(before).filter((m) => m.kind === 'intent') };
  };

  await keep('v1-every-box-untold-01', ['*']);
  const held = await stop();
  assert.equal(held.r.error?.code, 'host_not_ready', held.r.text);
  assert.deepEqual(held.frames, [], 'a grant for every box went to a box that may be pinned to its fleet');
  // An unsigned one the same way, said as the box not yet told.
  const unsigned = await core.send(core.registry.hosts.get('box-strict'), { verb: 'stop', params: { name: 'build' }, actor: NINA, id: 'untold-every-bare-0001' });
  assert.equal(unsigned.error?.code, 'host_not_ready', unsigned.text);

  // One that names the box is carried.
  const named = await keep('v1-named-box-untold-01', ['box-strict']);
  const carried = await stop();
  assert.equal(carried.r.ok, true, carried.r.text);
  assert.deepEqual(carried.frames.map((f) => f.delegation?.grant.id), [named.id]);

  // Told, the request goes signed as it was made.
  await tell('box-strict');
  const told = await stop();
  assert.equal(told.frames[0]?.sig !== undefined, true);
});

test('a box whose own report names another fleet is sent nothing made for this one, and a refusal says which fleet is the trouble', async () => {
  const { ask, core, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-a');
  await tell('box-strict');
  // Pinned to fleet b on the box, and refusing this fleet's word for it.
  const elsewhere = { id: FLEET_B, pinnedIn: 'state', refused: { id: FLEET_A, at: Date.now(), code: 'fleet_changed' } };
  for (const id of ['box-a', 'box-strict']) {
    await core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'health', hostId: id, health: { ...health(id), fleet: elsewhere } });
  }
  const a = await ask('start', { name: 'build' }, 'box-a', { fleet: FLEET_A });
  assert.equal(a.r.ok, true, a.r.text);
  assert.equal(a.frames[0].sig, undefined, 'a signature made for this fleet went to a box pinned to another');

  // At a box that takes only signed requests, the refusal names it: signing
  // again will not change the fleet a box is pinned to.
  const strict = await ask('start', { name: 'build' }, 'box-strict', { fleet: FLEET_A });
  assert.equal(strict.r.error?.code, 'signature_required');
  assert.match(strict.r.text, /box-strict says it belongs to another fleet, and only whoever runs it can change that/);
  assert.deepEqual(strict.frames, []);

  // A grant made for this fleet is not carried there either, and is said as the fleet.
  const now = Date.now();
  const grant = { v: 1, id: 'mcp-grant-pinned-0001', actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000, fleet: FLEET_A };
  assert.equal(core.keepDelegation(NINA, { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid }).ok, true);
  const granted = await ask('start', { name: 'job' }, 'box-strict', { unsigned: true });
  assert.equal(granted.r.error?.code, 'fleet_mismatch', granted.r.text);
  assert.deepEqual(granted.frames, []);

  // Its report naming this fleet again, without the refusal, it is this fleet's box once more.
  await core.onHostMessage('box-a', { v: PROTOCOL_VERSION, kind: 'health', hostId: 'box-a', health: { ...health('box-a'), fleet: { id: FLEET_A, pinnedIn: 'state' } } });
  const back = await ask('start', { name: 'build' }, 'box-a', { fleet: FLEET_A });
  assert.equal(back.frames[0].sig, back.sig);
});

test('to a box that can check it, the grant made for the fleet is carried before one made without, whichever was kept first', async () => {
  // A phone that still sees a box below 27 sends a grant both ways, and the
  // one without the fleet is for those boxes alone: carried to a box pinned
  // to the fleet, it is the one such a box may refuse (host/intent-keys.js).
  const { ask, core, privateJwk, kid, tell } = await fleet();
  core.fleetId = FLEET_A;
  await tell('box-strict');
  const now = Date.now();
  /** @param {string} id @param {Record<string, any>} [over] */
  const delegation = async (id, over = {}) => {
    const grant = { v: 1, id, actor: NINA, verbs: ['start'], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000, ...over };
    return { grant, sig: await sign(privateJwk, delegationSigningInput(grant)), kid };
  };
  const without = await delegation('mcp-grant-v1-first-001');
  const made = await delegation('mcp-grant-v2-second-01', { fleet: FLEET_A });
  assert.equal(core.keepDelegation(NINA, without).ok, true);
  assert.equal(core.keepDelegation(NINA, made).ok, true);
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [made.grant.id]);
  await core.onHostMessage('box-strict', { v: 26, kind: 'health', hostId: 'box-strict', health: health('box-strict', 26) });
  assert.deepEqual((await ask('start', { name: 'job' }, 'box-strict', { unsigned: true })).frames.map((f) => f.delegation?.grant.id), [without.grant.id]);
});
