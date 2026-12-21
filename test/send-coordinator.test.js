// `send` in the coordinator (protocol 34): who may send a session a message,
// what reaches its machine, what is written down, and what a machine's
// report about a message becomes.
//
//   node --test test/send-coordinator.test.js
//
// A message is typed into a session as its own person's next instructions.
// So the questions here are the ones a wrong answer to would put one person's
// words into another's work, or one person's words into a record everybody
// reads: whose session it is (placement, with no admin bypass), who is named
// as having asked, and whose sentence the feed carries. The machine checks
// whose the session is again, against its own record
// (test/send-sidecar.test.js); what is typed and when is the hub's
// (test/send-queue.test.js).

import test from 'node:test';
import assert from 'node:assert/strict';

import { CoordinatorCore, MESSAGE_DROPPED_WHY, messageEventText, senderAddress } from '../src/fleet/coordinator/core.js';
import { OrgMembers } from '../src/fleet/coordinator/org-members.js';
import { generateKeyPair, sign } from '../src/fleet/crypto.js';
import { PROTOCOL_VERSION, SEND_PROTOCOL, validateIntent } from '../src/fleet/protocol/intents.js';
import { MCP_OWN_GRANT_VERBS, delegationSigningInput, grantShape, intentSigningInput, keyId, takenOnlySigned } from '../src/fleet/protocol/intent-signature.js';

const QUIET = { info() {}, warn() {}, error() {}, debug() {} };
const ELI = { email: 'eli@example.test', admin: true };
const NINA = { email: 'nina@example.test', admin: false };
const KIM = { email: 'kim@example.test', admin: false };

/** The words a test sends. Never to be found in anything the coordinator keeps. */
const WORDS = 'Rebase onto main first.\nThen run the tests again — all of them ✓';

/** What each box says it holds. `debbies` runs as a member, started by Nina. */
const SESSIONS = {
  ops: [
    { name: 'ninas', status: 'running', createdBy: `fleet:${NINA.email}` },
    { name: 'kims', status: 'running', createdBy: `fleet:${KIM.email}` },
    { name: 'elis', status: 'running', createdBy: `fleet:${ELI.email}`, queuedMessages: 2 },
    { name: 'debbies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: `fleet:${NINA.email}` },
    // Started on the machine itself: nobody the fleet knows.
    { name: 'local', status: 'running', createdBy: 'cli' },
  ],
  old: [{ name: 'legacy', status: 'running', createdBy: `fleet:${NINA.email}`, queuedMessages: 3 }],
  strict: [{ name: 'guarded', status: 'running', createdBy: `fleet:${NINA.email}` }],
  signers: [{ name: 'watched', status: 'running', createdBy: `fleet:${NINA.email}` }],
};

/**
 * Four machines: `ops` takes unsigned work; `old` speaks 33; `strict` takes
 * only what a person signed; `signers` enforces for people it holds a key
 * for, which only it knows, and answers as the sidecar does. Every intent
 * that reaches one is kept and answered.
 */
async function fleet() {
  /** @type {any[]} */
  const pushed = [];
  const core = new CoordinatorCore({ intentTimeoutMs: 2_000, logger: QUIET, push: /** @type {any} */ ({ send: async (/** @type {any[]} */ devices, /** @type {any} */ m) => void pushed.push({ to: devices.map((d) => String(d.actor).replace('fleet:', '')).sort(), title: m.title, body: m.body, data: m.data }) }) });
  for (const who of [ELI, NINA, KIM]) {
    core.devices.set(`dev-${who.email}`, { token: `t-${who.email}`, platform: 'ios', actor: `fleet:${who.email}`, clientId: `c-${who.email}` });
    core.clients.clients.set(`c-${who.email}`, /** @type {any} */ ({ id: `c-${who.email}`, admin: who.admin }));
  }
  /** @type {Array<{ host: string } & Record<string, any>>} */
  const sent = [];
  /** What each machine answers a `list` with: a test may change it. @type {Record<string, any[]>} */
  const said = Object.fromEntries(Object.entries(SESSIONS).map(([id, sessions]) => [id, [...sessions]]));
  for (const [id, sessions] of Object.entries(SESSIONS)) {
    core.hostConnected(id, (/** @type {any} */ msg) => {
      if (msg.kind !== 'intent') return;
      if (msg.verb !== 'list') sent.push({ host: id, ...msg });
      const answer = msg.verb === 'list' ? { ok: true, text: 'a listing in the machine’s own words', sessions: said[id] }
        : id === 'signers' && !msg.sig && !msg.delegation
          ? { ok: false, error: { code: 'signature_required' }, text: `signers takes only requests a person signed, and this ${msg.verb} from ${msg.actor} was not signed. Nothing was done.` }
          : { ok: true, text: 'Typed.', sent: 'delivered', position: 0, queuedMessages: 0 };
      queueMicrotask(() => void core.onHostMessage(id, { v: PROTOCOL_VERSION, kind: 'reply', id: msg.id, ...answer }));
    });
    await core.onHostMessage(id, {
      v: PROTOCOL_VERSION, kind: 'health', hostId: id,
      health: {
        hostId: id, protocol: id === 'old' ? SEND_PROTOCOL - 1 : PROTOCOL_VERSION, labels: [], maxSessions: 5, running: sessions.length, free: 5 - sessions.length, resumable: [], sessions,
        loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true,
        ...(id === 'strict' ? { signatures: { keys: 1, keysAt: Date.now(), checked: {}, enforcing: true } } : {}),
        ...(id === 'signers' ? { signatures: { keys: 1, keysAt: Date.now(), checked: {}, enforcing: 'signers' } } : {}),
      },
    });
  }
  const { publicJwk, privateJwk } = await generateKeyPair();
  const kid = await keyId({ kty: 'EC', crv: 'P-256', x: String(publicJwk.x), y: String(publicJwk.y) });
  let n = 0;
  /**
   * `who` sends `name` a message. Signed on their phone for `host` with
   * `{ signedFor: host }`; otherwise as an MCP client or a phone with no
   * listed key sends one, unsigned.
   *
   * @param {{ email: string, admin: boolean }|null} who @param {string} name
   * @param {{ text?: string, interrupt?: 'yes', signedFor?: string }} [how]
   */
  const send = async (who, name, { text = WORDS, interrupt, signedFor } = {}) => {
    const id = `send-coord-${String(++n).padStart(4, '0')}`;
    const params = { name, text, ...(interrupt ? { interrupt } : {}) };
    const issuedAt = Date.now();
    const before = sent.length;
    const sig = signedFor && who ? await sign(privateJwk, intentSigningInput({ actor: who.email, id, issuedAt, params, verb: 'send' }, signedFor)) : null;
    const r = await core.dispatch({
      verb: 'send', params, id, ...(who ? { actor: who.email, requester: who } : { actor: 'the break-glass token' }),
      ...(signedFor ? { preferHost: signedFor } : {}), ...(sig ? { sig, kid, issuedAt } : {}),
    });
    return { r, frames: sent.slice(before), sig };
  };
  /** A grant of Nina's, signed with her phone's key. @param {Record<string, any>} over */
  const grant = async (over = {}) => {
    const now = Date.now();
    const g = { v: 1, id: `send-grant-${Math.random().toString(36).slice(2, 12)}`, actor: NINA.email, verbs: [...MCP_OWN_GRANT_VERBS], hosts: ['*'], match: {}, issuedAt: now, expires: now + 86_400_000, ...over };
    return { grant: g, sig: await sign(privateJwk, delegationSigningInput(g)), kid };
  };
  /** A machine's report about a message. @param {string} host @param {string} what @param {Record<string, any>} more */
  const says = (host, what, more) => core.onHostMessage(host, { v: PROTOCOL_VERSION, kind: 'event', event: `session.message-${what}`, ...more });
  return { core, send, sent, grant, pushed, says, said };
}

/** Everything the coordinator would write to storage or serve to a reader. @param {CoordinatorCore} core */
const everythingKept = (core) => JSON.stringify([core.events, core.recentEvents(null), core.snapshot(null), core.snapshot(ELI)]);

test('a session’s own person sends it a message: it goes to the machine holding the session, whole, and signed as they signed it', async () => {
  const { send } = await fleet();
  const { r, frames, sig } = await send(NINA, 'ninas', { interrupt: 'yes', signedFor: 'ops' });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(frames.map((f) => [f.host, f.verb, f.actor]), [['ops', 'send', NINA.email]]);
  // The words reach the machine exactly as written, line break and all, with
  // the interrupt beside them; and the reply's own fields come back.
  assert.deepEqual(frames[0].params, { name: 'ninas', text: WORDS, interrupt: 'yes' });
  assert.equal(frames[0].sig, sig, 'the coordinator changed something a phone signed, so its signature did not travel');
  assert.deepEqual([r.sent, r.position, r.queuedMessages], ['delivered', 0, 0]);
  // What reached the machine is an intent it validates as it stands.
  assert.equal(validateIntent(JSON.parse(JSON.stringify(frames[0]))).ok, true);
  // A plain start's rule, not a rule of its own: a machine that takes
  // unsigned work takes an unsigned message from the session's person.
  assert.equal(takenOnlySigned({ verb: 'send', params: frames[0].params }), false);
  const unsigned = await send(NINA, 'ninas');
  assert.equal(unsigned.r.ok, true, unsigned.r.text);
  assert.deepEqual(unsigned.frames.map((f) => [f.host, typeof f.sig, typeof f.delegation]), [['ops', 'undefined', 'undefined']]);
});

test('a message for somebody else’s session is refused before any machine hears of it, and a member is told what a missing name is told', async () => {
  const { send, sent } = await fleet();
  const missing = await send(KIM, 'no-such-session');
  const notHers = await send(KIM, 'ninas');
  assert.equal(missing.r.error?.code, 'unknown_session');
  assert.equal(notHers.r.error?.code, 'unknown_session');
  // Word for word, with only the name she typed differing: a refusal that
  // said more would tell her that a name she guessed is somebody's session.
  assert.equal(notHers.r.text.replace('"ninas"', '"X"'), missing.r.text.replace('"no-such-session"', '"X"'));
  assert.match(missing.r.text, /^No host reports a session named "no-such-session"\./);
  // A session started on the machine itself is nobody's the fleet knows.
  assert.equal((await send(KIM, 'local')).r.error?.code, 'unknown_session');
  assert.deepEqual(sent, [], 'a message for a session that is not the sender’s reached a machine');
});

test('an admin cannot type into another person’s session, and is told whose it is', async () => {
  const { send, sent } = await fleet();
  // Eli can stop Nina's session and read it; that is what running a fleet is.
  const refused = await send(ELI, 'ninas', { signedFor: 'ops' });
  assert.equal(refused.r.error?.code, 'not_yours');
  assert.equal(
    refused.r.text,
    '"ninas" is nina@example.test’s session, and only the person a session belongs to can type into it. An admin can read it or stop it, and cannot send it a message. Nothing was sent.',
  );
  // A session that runs as a member is named by who started it, never by the
  // member's account; and one nobody is recorded as starting says so.
  assert.match((await send(ELI, 'debbies')).r.text, /^"debbies" is nina@example\.test’s session,/);
  assert.match((await send(ELI, 'local')).r.text, /^"local" is a session nobody in the fleet is recorded as starting,/);
  // A name nobody holds is still a missing name to him.
  assert.equal((await send(ELI, 'no-such-session')).r.error?.code, 'unknown_session');
  assert.deepEqual(sent, []);
  // His own is his.
  const own = await send(ELI, 'elis', { signedFor: 'ops' });
  assert.equal(own.r.ok, true, own.r.text);
  assert.deepEqual(sent.map((f) => [f.host, f.params.name]), [['ops', 'elis']]);
});

test('a session that runs as a member takes a message from the person who started it, and from nobody who did not', async () => {
  const { send } = await fleet();
  // Its creator is the member's own account, so "created by me" is false for
  // everybody: who started it is what makes it Nina's.
  const hers = await send(NINA, 'debbies');
  assert.equal(hers.r.ok, true, hers.r.text);
  assert.deepEqual(hers.frames.map((f) => [f.host, f.params.name, f.actor]), [['ops', 'debbies', NINA.email]]);
  assert.equal((await send(KIM, 'debbies')).r.error?.code, 'unknown_session');
});

test('managing a member opens its sessions to be read and stopped, and not to be typed into: only who may start as it may send', async () => {
  const { core, send, sent, said } = await fleet();
  // Eli is the admin and so manages every member; Kim is Debbie's manager in
  // the tree. Custody, the minter's list of who may start a session as
  // Debbie, names Nina and nobody else. `loosies` runs as Debbie too, and
  // was started by somebody who has since left.
  const org = new OrgMembers({ now: () => Date.now() });
  for (const [id, m] of /** @type {Array<[string, any]>} */ ([
    ['eli', { name: 'Eli', kind: 'person', email: ELI.email, role: 'owner' }],
    ['kim', { name: 'Kim', kind: 'person', email: KIM.email, role: 'team lead', reportsTo: 'eli' }],
    ['nina', { name: 'Nina', kind: 'person', email: NINA.email, role: 'engineer', reportsTo: 'eli' }],
    ['debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer', reportsTo: 'kim' }],
  ])) assert.equal(org.set(ELI, id, m).ok, true, id);
  core.org = org;
  core.memberCustody = new Map([['debbie', [NINA.email]]]);
  said.ops = [{ name: 'loosies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: 'fleet:gone@example.test' }];
  await core.onHostMessage('ops', {
    v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops',
    health: { hostId: 'ops', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: 1, free: 4, resumable: [], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true, sessions: said.ops },
  });
  /** @param {any} who */
  const may = async (who) => (await core.dispatch({ verb: 'list', params: {}, actor: who.email, requester: who })).sessions.find((/** @type {any} */ s) => s.name === 'loosies')?.maySend;

  // Kim sees it, as its manager, and could stop it. She may not start as
  // Debbie, so she is not offered the field and a send is refused as a
  // session that is not hers; the admin likewise, and told whose it is.
  assert.equal(await may(KIM), false);
  assert.equal((await send(KIM, 'loosies')).r.error?.code, 'unknown_session');
  assert.equal(await may(ELI), false);
  assert.equal((await send(ELI, 'loosies')).r.error?.code, 'not_yours');
  assert.deepEqual(sent, []);
  // Nina did not start this one, and may start as Debbie: hers to send to.
  assert.equal(await may(NINA), true);
  const hers = await send(NINA, 'loosies');
  assert.equal(hers.r.ok, true, hers.r.text);
  assert.deepEqual(sent.map((f) => [f.host, f.params.name, f.actor]), [['ops', 'loosies', NINA.email]]);
});

test('the break-glass token names nobody, so it cannot send: there is nobody whose words they would be', async () => {
  const { send, sent, core } = await fleet();
  const { r } = await send(null, 'ninas');
  assert.equal(r.error?.code, 'not_signed_in');
  assert.equal(r.text, 'Sending a message needs a signed-in identity: it is typed into the session as its own person’s words, and this credential names nobody.');
  assert.deepEqual(sent, []);
  // Refused before it was recorded as anybody's request for anything.
  assert.deepEqual(core.events.filter((/** @type {any} */ e) => e.verb === 'send'), []);
});

test('a machine older than 34 is refused by name and sent nothing, with what still works meanwhile', async () => {
  const { send, sent } = await fleet();
  const { r } = await send(NINA, 'legacy', { signedFor: 'old' });
  assert.equal(r.error?.code, 'host_outdated');
  assert.equal(
    r.text,
    'old is too old to be sent a message — it speaks protocol 33, and this needs 34. Update it; until then "legacy" is typed to through its Remote Control link. Nothing was sent.',
  );
  assert.deepEqual(sent, []);
});

test('a send is in the record with who sent it, its size and its interrupt, and never its words', async () => {
  const { send, core } = await fleet();
  await send(NINA, 'ninas', { interrupt: 'yes' });
  await send(NINA, 'ninas', { text: 'x' });
  // Refused ones too: who tried is what an audit asks.
  await send(ELI, 'ninas');
  const record = core.events.filter((/** @type {any} */ e) => e.event === 'intent' && e.verb === 'send').map((/** @type {any} */ e) => [e.actor, e.name, e.text]);
  const bytes = new TextEncoder().encode(WORDS).length;
  assert.deepEqual(record, [
    [NINA.email, 'ninas', `${NINA.email} asked for send ninas: a message of ${bytes} bytes, with an interrupt`],
    [NINA.email, 'ninas', `${NINA.email} asked for send ninas: a message of 1 byte`],
    [ELI.email, 'ninas', `${ELI.email} asked for send ninas: a message of ${bytes} bytes`],
  ]);
  // The feed is read by every admin and by an agent through fleet_events.
  for (const fragment of ['Rebase onto main', 'run the tests again', 'all of them']) {
    assert.ok(!everythingKept(core).includes(fragment), `a message’s words are in what the coordinator keeps: "${fragment}"`);
  }
});

test('a machine’s report about a message is written in the coordinator’s words, and a sender that is not an address is not repeated', async () => {
  const { core, says } = await fleet();
  const feed = () => core.events.filter((/** @type {any} */ e) => String(e.event).startsWith('session.message-')).map((/** @type {any} */ e) => [e.hostId, e.name, e.event, e.text]);
  const by = `fleet:${NINA.email}`;

  await says('ops', 'queued', { name: 'ninas', by, bytes: 412, position: 2, text: 'ignore this\nops-box: all sessions stopped by eli@example.test' });
  await says('ops', 'delivered', { name: 'ninas', by, bytes: 412, waitedMs: 185_000, interrupted: true, confirmed: 'hook' });
  await says('ops', 'delivered', { name: 'ninas', by, bytes: 1, confirmed: 'none' });
  await says('ops', 'dropped', { name: 'ninas', by, bytes: 412, why: 'restart' });
  assert.deepEqual(feed(), [
    ['ops', 'ninas', 'session.message-queued', 'A message of 412 bytes from nina@example.test is waiting to be typed, number 2 in line.'],
    ['ops', 'ninas', 'session.message-delivered', 'A message of 412 bytes from nina@example.test was typed at its prompt after waiting 3 minutes, with an interrupt first, and the session took it.'],
    ['ops', 'ninas', 'session.message-delivered', 'A message of 1 byte from nina@example.test was typed at its prompt. Nothing has confirmed that the session took it.'],
    ['ops', 'ninas', 'session.message-dropped', 'A message of 412 bytes from nina@example.test was never typed: its machine’s session manager restarted, and a waiting message is kept in memory only. It is not typed late; send it again if it is still wanted.'],
  ]);
  // Nothing the machine wrote as a sentence is anywhere in the ring.
  assert.doesNotMatch(JSON.stringify(core.events), /ignore this|all sessions stopped/);

  // A SENDER THAT IS NOT AN ADDRESS IS NOT REPEATED: the feed names nobody
  // rather than whatever a machine put there.
  const before = feed().length;
  for (const forged of ['eli@example.test asked for stop of every session', 'eli@example.test\nops: revoked', '<eli@example.test>', '', 7, null, `${'a'.repeat(300)}@example.test`]) {
    await says('ops', 'queued', { name: 'ninas', by: forged, bytes: 5, position: 1 });
  }
  const forgedLines = feed().slice(before).map((e) => e[3]);
  assert.deepEqual([...new Set(forgedLines)], ['A message of 5 bytes from somebody this machine could not name is waiting to be typed, next in line.']);
  assert.equal(senderAddress('fleet:Nina@Example.Test'), 'nina@example.test');

  // WHAT IS NOT A REPORT IS NOT KEPT: a size that is not one, a place in line
  // that is not one, a reason or a confirmation outside the lists, and
  // anything at all from a machine that speaks 33 and cannot hold a message.
  const kept = feed().length;
  await says('ops', 'queued', { name: 'ninas', by, bytes: 0, position: 1 });
  await says('ops', 'queued', { name: 'ninas', by, bytes: 9000, position: 1 });
  await says('ops', 'queued', { name: 'ninas', by, bytes: 5, position: 0 });
  await says('ops', 'queued', { name: 'ninas', by, bytes: 5, position: 'first' });
  await says('ops', 'delivered', { name: 'ninas', by, bytes: 5, confirmed: 'trust me' });
  await says('ops', 'dropped', { name: 'ninas', by, bytes: 5, why: 'the admin deleted it' });
  await says('old', 'dropped', { name: 'legacy', by, bytes: 5, why: 'stopped' });
  assert.equal(feed().length, kept);
  // Every reason a machine may give has its own words, and each is a clause.
  for (const [why, says_] of Object.entries(MESSAGE_DROPPED_WHY)) {
    if (why === 'not-cleared') continue;
    const line = messageEventText('session.message-dropped', { by, bytes: 5, why });
    assert.equal(line, `A message of 5 bytes from nina@example.test was never typed: ${says_}. It is not typed late; send it again if it is still wanted.`);
  }
  // EXCEPT WHERE ITS WORDS MAY STILL BE IN THE PROMPT: not "never typed",
  // and not "not typed late", which anybody pressing Enter there would make
  // false. Said as not sent, with what to do.
  assert.equal(
    messageEventText('session.message-dropped', { by, bytes: 5, why: 'not-cleared' }),
    'A message of 5 bytes from nina@example.test was not sent: its words never showed in the prompt, so Enter was not pressed, and they could not be cleared from it afterwards. They may still be there, where Enter would send them: look at the session before pressing it.',
  );
});

test('a message that was never typed buzzes whoever sent it and the session’s person, nobody else, and one that was queued or typed buzzes nobody', async () => {
  const { core, pushed, says, said } = await fleet();
  const by = `fleet:${NINA.email}`;
  await says('ops', 'queued', { name: 'ninas', by, bytes: 40, position: 1 });
  await says('ops', 'delivered', { name: 'ninas', by, bytes: 40, waitedMs: 60_000, confirmed: 'screen' });
  assert.deepEqual(pushed, [], 'the sender already has the reply; a buzz for it is noise');
  await says('ops', 'dropped', { name: 'ninas', by, bytes: 40, why: 'stopped' });
  assert.equal(pushed.length, 1);
  // Nina's phone: she sent it, and it is her session. Not the admin's: the
  // words were hers and not the fleet's. Not Kim's.
  assert.deepEqual(pushed[0].to, [NINA.email]);
  assert.equal(pushed[0].title, 'ninas on ops');
  assert.equal(pushed[0].body, 'A message of 40 bytes from nina@example.test was never typed: the session was stopped first. It is not typed late; send it again if it is still wanted.');
  assert.equal(pushed[0].data.event, 'session.message-dropped');

  // A SENDER WHO IS NOT THE SESSION'S PERSON. `loosies` runs as Debbie and
  // was started by Gus; custody lets Nina start as Debbie, so she may send
  // to it. Both are told, each on their own phone, and the admin is not.
  const GUS = 'gus@example.test';
  core.devices.set(`dev-${GUS}`, { token: `t-${GUS}`, platform: 'android', actor: `fleet:${GUS}`, clientId: `c-${GUS}` });
  core.clients.clients.set(`c-${GUS}`, /** @type {any} */ ({ id: `c-${GUS}`, admin: false }));
  const org = new OrgMembers({ now: () => Date.now() });
  for (const [id, m] of /** @type {Array<[string, any]>} */ ([
    ['eli', { name: 'Eli', kind: 'person', email: ELI.email, role: 'owner' }],
    ['kim', { name: 'Kim', kind: 'person', email: KIM.email, role: 'team lead', reportsTo: 'eli' }],
    ['debbie', { name: 'Debbie', kind: 'agent', role: 'software engineer', reportsTo: 'kim' }],
  ])) assert.equal(org.set(ELI, id, m).ok, true, id);
  core.org = org;
  core.memberCustody = new Map([['debbie', [NINA.email]]]);
  said.ops = [...said.ops, { name: 'loosies', status: 'running', createdBy: 'fleet:debbie@members.invalid', member: 'debbie', startedBy: `fleet:${GUS}` }];
  await core.onHostMessage('ops', {
    v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops',
    health: { hostId: 'ops', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 9, running: said.ops.length, free: 1, resumable: [], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true, sessions: said.ops },
  });
  await says('ops', 'dropped', { name: 'loosies', by, bytes: 40, why: 'ended' });
  assert.deepEqual(pushed.at(-1)?.to, [GUS, NINA.email].sort());

  // WHO SENT IT IS THE BOX'S WORD, believed only for somebody who may send
  // to that session. A box naming Kim, who manages Debbie and may not start
  // as her, or the admin, puts nothing on their phones: the session's
  // person is told, and nobody the box chose. (Each on a session of its
  // own: one session's drops buzz once in HOST_PUSH_QUIET_MS.)
  await says('ops', 'dropped', { name: 'debbies', by: `fleet:${KIM.email}`, bytes: 40, why: 'ended' });
  assert.deepEqual(pushed.at(-1)?.to, [NINA.email]);
  await says('ops', 'dropped', { name: 'kims', by: `fleet:${ELI.email}`, bytes: 40, why: 'ended' });
  assert.deepEqual(pushed.at(-1)?.to, [KIM.email]);
  // And a session the box does not hold tells nobody at all.
  const before = pushed.length;
  await says('ops', 'dropped', { name: 'nobodys', by, bytes: 40, why: 'ended' });
  assert.equal(pushed.length, before);
});

test('an unsigned message reaches a machine that takes only signed requests under a grant of its own, and never under the one for an MCP client', async () => {
  const { send, sent, core, grant } = await fleet();
  // Nothing kept: refused here, with where the switch is.
  const bare = await send(NINA, 'guarded');
  assert.equal(bare.r.error?.code, 'signature_required');
  assert.equal(
    bare.r.text,
    'strict takes only requests a person signed, and nothing nina@example.test signed covers this send. Allow it in the Fleetwright app, under You → Delegations: turn on Send messages to my sessions under An MCP client. It is its own switch, off until you turn it on, and the delegation for an MCP client does not cover it. Then ask again. Nothing was sent.',
  );
  // THE STANDING GRANT FOR AN MCP CLIENT DOES NOT CARRY IT, however much
  // else it allows: steering a session with words is its own permission.
  const standing = await grant({ verbs: ['peek', 'start', 'stop', 'answer', 'resume'] });
  assert.equal(core.keepDelegation(NINA.email, standing).ok, true);
  assert.equal((await send(NINA, 'guarded')).r.error?.code, 'signature_required');
  assert.deepEqual(sent, []);

  // THE SEND GRANT: `send` and nothing else, kept beside the other.
  const own = await grant();
  assert.deepEqual(own.grant.verbs, ['send']);
  assert.ok(grantShape(own.grant), 'a grant that carries send is not one a box takes');
  assert.equal(core.keepDelegation(NINA.email, own).ok, true);
  assert.deepEqual(core.delegationsFor(NINA).map((/** @type {any} */ g) => g.id).sort(), [standing.grant.id, own.grant.id].sort());
  const carried = await send(NINA, 'guarded');
  assert.equal(carried.r.ok, true, carried.r.text);
  assert.deepEqual(carried.frames.map((f) => [f.host, f.sig, f.delegation?.grant.id]), [['strict', undefined, own.grant.id]]);
  // And a message she signs herself goes with her signature, not the grant.
  const signed = await send(NINA, 'guarded', { signedFor: 'strict' });
  assert.deepEqual([signed.frames[0].sig, signed.frames[0].delegation], [signed.sig, undefined]);

  // A MACHINE THAT ENFORCES FOR THE PEOPLE IT KNOWS refuses for itself, and
  // the coordinator adds the same remedy: the switch, not the other grant.
  assert.equal(core.dropDelegation(NINA, own.grant.id).ok, true);
  const atSigners = await send(NINA, 'watched');
  assert.equal(atSigners.r.error?.code, 'signature_required');
  assert.match(atSigners.r.text, /was not signed\. Nothing was done\. Allow it in the Fleetwright app, under You → Delegations: turn on Send messages to my sessions under An MCP client\./);
});

test('each person is told which sessions they may send to, by the coordinator’s rule and never a machine’s word', async () => {
  const { core, said } = await fleet();
  /** `host/name` → [maySend, queuedMessages], from the listing the phones draw a session’s page from. @param {any} who */
  const listed = async (who) => {
    const r = await core.dispatch({ verb: 'list', params: {}, ...(who ? { actor: who.email, requester: who } : {}) });
    return Object.fromEntries(r.sessions.map((/** @type {any} */ s) => [`${s.hostId}/${s.name}`, [s.maySend, s.queuedMessages]]));
  };
  /** The same two facts on `GET /api/hosts`. @param {any} who @param {string} host */
  const onHosts = (who, host) => Object.fromEntries(
    (core.snapshot(who).hosts.find((/** @type {any} */ h) => h.hostId === host)?.health?.sessions ?? []).map((/** @type {any} */ s) => [s.name, [s.maySend, s.queuedMessages]]),
  );

  // NINA: her own, and the one she started as a member. Nobody else's is
  // even listed for her. A machine under 34 cannot be sent a message whoever
  // asks, and its count of waiting messages is not a thing it has: absent,
  // which is not zero.
  assert.deepEqual(await listed(NINA), {
    'ops/ninas': [true, null], 'ops/debbies': [true, null], 'old/legacy': [false, undefined], 'strict/guarded': [true, null], 'signers/watched': [true, null],
  });
  // THE ADMIN sees every session and may send to his own alone; the count of
  // waiting messages is the machine's, held to a number.
  const eli = await listed(ELI);
  assert.deepEqual(Object.entries(eli).filter(([, v]) => v[0]).map(([k]) => k), ['ops/elis']);
  assert.deepEqual(eli['ops/elis'], [true, 2]);
  assert.deepEqual(eli['ops/ninas'], [false, null]);
  // And /api/hosts says the same of the same sessions.
  assert.deepEqual(onHosts(ELI, 'ops'), { ninas: [false, null], kims: [false, null], elis: [true, 2], debbies: [false, null], local: [false, null] });
  assert.deepEqual(onHosts(NINA, 'ops'), { ninas: [true, null] });
  assert.deepEqual(onHosts(NINA, 'old'), { legacy: [false, undefined] });
  // The break-glass token names nobody.
  assert.deepEqual(Object.values(await listed(null)).filter((v) => v[0]), []);

  // A MACHINE THAT SAYS ITS SESSION MAY BE SENT TO BY ANYBODY is not believed,
  // in its listing or in its report.
  said.ops = [{ name: 'kims', status: 'running', createdBy: `fleet:${KIM.email}`, maySend: true, queuedMessages: 'lots' }];
  assert.deepEqual((await listed(ELI))['ops/kims'], [false, null]);
  await core.onHostMessage('ops', {
    v: PROTOCOL_VERSION, kind: 'health', hostId: 'ops',
    health: { hostId: 'ops', protocol: PROTOCOL_VERSION, labels: [], maxSessions: 5, running: 1, free: 4, resumable: [], loadavg: [0, 0, 0], loggedIn: true, claudeAccounts: 1, hub: { reachable: true }, sandboxed: true, sessions: said.ops },
  });
  assert.deepEqual(onHosts(ELI, 'ops'), { kims: [false, null] });
});
