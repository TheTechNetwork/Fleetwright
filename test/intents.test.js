// The intent protocol.
//
//   node --test test/
//
// Most of these are not "does the validator work" — they are the specific
// things a compromised coordinator would try, written down so that a later
// convenience (accept unknown params, allow a path, generate the idempotency
// key here) fails loudly instead of quietly widening the blast radius.

import test from 'node:test';
import assert from 'node:assert/strict';

import { VERBS, PROTOCOL_VERSION, PROTOCOL_MIN, validateIntent, buildIntent, isMutating, checkParams } from '../src/fleet/protocol/intents.js';
import { isValidName } from '../src/core/names.js';

/** @param {object} patch */
const intent = (patch) => ({
  v: PROTOCOL_VERSION,
  kind: 'intent',
  id: 'idem-0000001',
  verb: 'list',
  params: {},
  issuedAt: 1_755_000_000_000,
  ...patch,
});

// --- the verb set itself ----------------------------------------------------

test('the verb set is exactly what is documented', () => {
  // Pinned deliberately. Adding a verb should be a visible edit to this list,
  // not something that arrives with a feature — and this tripwire worked:
  // `answer` could not land without editing it here.
  //
  // The original comment also said "and a version bump", which turned out to
  // be wrong and is worth correcting rather than obeying. An older host
  // answers an unknown verb with `unknown_verb` — a named refusal that
  // strands nothing. It is adding a PARAMETER to an existing verb that
  // requires the bump, because `bad_params` arrives AFTER the version check
  // has already agreed: the handshake says "we understand each other" and
  // then the work fails. That is why title/brief cost a version and this does
  // not.
  assert.deepEqual(Object.keys(VERBS).sort(), [
    'answer',
    // Which engines and API providers a box turns off, read and set from the
    // app by the box's own admins (v25, docs/engines.md). A new verb,
    // versioned as enginesignin is, so an older box is refused by name.
    'boxengines',
    // Which releases this box installs, asked and set from the app — the point
    // being that changing an update channel was the last thing that still
    // needed somebody to SSH in and edit a file.
    'channel',
    'connect',
    // The workspace, five verbs, added together and named here on purpose:
    // this is the visible edit the comment above asks for. Adding them cost no
    // version bump — an older host answers `unknown_verb`, which strands
    // nothing — while the `path` parameter they carry is new on NEW verbs
    // rather than added to an existing one, which is the distinction that
    // decides whether a bump is needed.
    'copyfile',
    'deletefile',
    // v31: a site allowed from a phone, for the asker's sessions on one box
    // or everybody's there, taken only signed (docs/egress.md). Its four
    // parameters are required and new, so a box under 31 is never sent it.
    'egressallow',
    // v33: whether a box's sessions may reach the box's own network, one
    // switch only its admin may turn, signed (docs/egress.md). `to` is
    // required and new, so a box under 33 is never sent it.
    'egresslan',
    // A runner ended before its minutes run out, by cancelling its Actions run
    // with the owner's own GitHub connection (v23, docs/runner-central.md).
    // A new verb, versioned as enginesignin is, so an older box is refused by
    // name before anything is sent.
    'endrunner',
    // An engine signed in on the machine it runs on, for one member, with the
    // engine's own device code (v22, docs/engines.md). A new verb, and the
    // number with it is how the coordinator knows which boxes have it.
    'enginesignin',
    // The PKCE finish: the coordinator relays the callback's code to the host
    // that minted the verifier, and the host exchanges it. No version bump for
    // the verb itself — an older host never offers a challenge, so it is never
    // sent this — and the visible edit is here. docs/recommendations-review.md §4.
    'exchange',
    'files',
    'forget',
    // Sent by the coordinator to the fleet's own boxes when somebody is
    // removed, and refused from any caller. A new verb, so an older host
    // answers `unknown_verb`, which the coordinator keeps as owed.
    // v29: sent by the coordinator to a deleted fleet's own boxes, and
    // refused from any caller. Its one parameter is required and new, so a
    // box under 29 is never sent it.
    'forgetfleet',
    'forgetperson',
    'health',
    'labels',
    // v32: a lasting machine made on, or removed from, the person's own
    // hypervisor, taken only signed by them (docs/hypervisors.md). `op` and
    // `name` are required and new, so a box under 32 is never sent it.
    'lasting',
    'link',
    // v11: checks a repository for one role of a linked repository — archive,
    // runners or templates. A new verb, so an older host answers
    // `unknown_verb`; the version was spent on `start { archive }` beside it.
    'linkrepo',
    'list',
    'logs',
    // A repository token for a runner, sent by the coordinator and by nobody
    // else. See src/core/repo-tokens.js.
    'mint',
    'peek',
    // Who else a box takes reboot, upgrade, update and restoring somebody
    // else's work from, changed by an admin it already pins. A new verb, so an
    // older host answers `unknown_verb`. No version bump: the parameters are
    // new on the new verb.
    'pinadmin',
    // v3, and the FREE half of it: an old host answers `unknown_verb`, which
    // strands nothing. The costly half is `start { profile }` — a parameter on
    // an existing verb, which is what the version number was actually spent on.
    // They ship together because a profile you can only name by guessing is not
    // a feature.
    'profiles',
    // ASKS FOR A MACHINE THAT DOES NOT EXIST YET, which nothing else here
    // does. Named in this list rather than arriving with the feature, and it
    // cost no version bump for the reason above: an older host answers
    // `unknown_verb`, and its parameters are new on a NEW verb.
    'provision',
    'purge',
    'readfile',
    'reboot',
    // A machine following its fleet to a new address (v28, relocate.js): its
    // one parameter is the minter's signature over where, so it is new on a
    // new verb and required, and a box under 28 is never sent it.
    'relocate',
    'renew',
    'restore',
    'resume',
    // v6: checks the repository somebody wants their runners to come from,
    // with their own GitHub connection. A new verb, so an older host answers
    // `unknown_verb`; the version was spent on `provision { repo }` beside it.
    'runnerrepo',
    // WHICH IMAGE SESSIONS RUN IN — `channel`'s sibling, and a VERB for the
    // same reason: `start { variant }` would have been a flag day, and a new
    // verb costs an old host nothing but an `unknown_verb`.
    'sandbox',
    // What named secrets a box holds — `profiles`' sibling, and a new VERB for
    // the same reason `profiles` was: a reference (`start { secret }`) you can
    // only use by guessing is one nobody uses, and a new verb costs an old host
    // nothing but an `unknown_verb`. Names only; the value never crosses.
    'secrets',
    // A message typed into a running session (v34): words, from the session's
    // own person. A new verb, so an older box is refused by name.
    'send',
    // A Claude token for runners, made on a machine with the Claude command on
    // it. A new verb, so an older host answers `unknown_verb`.
    'setuptoken',
    'start',
    'status',
    'stop',
    'unlink',
    'update',
    // A READ, and a new VERB rather than a `check` param on `update` — which
    // would have been a flag day for every v3 host to add a question. It
    // answers both subjects at once, because the bug it exists for was two true
    // sentences about different things rendered next to each other.
    'updates',
    'upgrade',
    'verify',
    // v9: working a machine from your own hypervisor once it exists. A new
    // verb, so an older host answers `unknown_verb`; the version was spent on
    // `provision { network }` beside it. docs/hypervisors.md.
    'vmctl',
    // A machine's Claude login, handed by the box that made it once the
    // machine has joined, in place of its cloud-init drive (G14). Sent by the
    // coordinator and by nobody else; a new verb, so an older box answers
    // `unknown_verb` and the next is asked.
    'vmlogin',
    'writefile',
    // v13: a pool's page through a box holding its token, for a phone away
    // from the pool's network. New verbs. docs/manage.md, "From away".
    'xoact',
    'xolook',
    // Adding a hypervisor: can a machine reach it, and onboarding run on the
    // one that can. New verbs, so an older host answers `unknown_verb`.
    // docs/hypervisors.md.
    'xoprobe',
    'xosetup',
  ]);
});

test('a credential cannot be aimed at somebody else', () => {
  // This test used to assert `login` and `code` were absent, on the grounds
  // that a compromised Worker could point a box at an attacker's Claude
  // account. Half of that reasoning survives and half of it was answered.
  //
  // ANSWERED: the aiming. There is no email, account or user parameter
  // anywhere in the verb set, so `connect` can only ever mean "the verified
  // actor" — an identity the HOST derives from the actor string, and which no
  // caller can name. That is the property this test now pins, because it is
  // the one an innocent-looking convenience parameter would take away.
  //
  // STILL TRUE: a compromised coordinator can show somebody a different
  // authorization page. It cannot do that with more authority than `start`
  // already gives it on the same box. docs/trust.md says so plainly.
  for (const [verb, spec] of Object.entries(VERBS)) {
    for (const key of Object.keys(spec.params)) {
      // pinadmin names whose pin to change on the box, and the box takes it
      // only from an admin it already pins, signed by them; the first is set
      // on the box itself. It is not a credential row: connect and link still
      // have no parameter that names an account.
      if (verb === 'pinadmin' && key === 'email') continue;
      assert.ok(
        !/email|account|user|owner|as$/i.test(key),
        `${verb} exposes an identity-shaped parameter "${key}" — whose credential must never be a parameter`,
      );
    }
  }
});

test('the credential parameter is not text, and refusals never quote it', () => {
  const link = (secret) => validateIntent(intent({ verb: 'link', params: { provider: 'github', secret } }));

  // cleanText would collapse whitespace and strip control characters, which
  // silently hands a MODIFIED credential to a provider — turning "your token
  // is wrong" into a mystery. A credential is exactly what was minted or it
  // is refused.
  assert.equal(link('ghp_aB3.xY-_~9/z=Q:1').ok, true);
  for (const bad of ['tok en', "tok'en", 'tok"en', 'tok\\en', '', 'x'.repeat(5000), 42, null]) {
    const r = link(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    // The error travels back to the caller and past every log line on the way.
    if (typeof bad === 'string' && bad.length > 4) {
      assert.equal(r.error.includes(bad.slice(0, 5)), false, 'a refusal quoted the credential back');
    }
  }
});

test('no verb accepts a path into the HOST', () => {
  // This used to say "no verb accepts a path", full stop, and the reasoning was
  // about fleetwright's `/new <name> <path>`: it takes any path with no
  // validation, a sandboxed session's workdir is a fixed /work mount anyway, so
  // the parameter simply did not exist and no validator had to be correct.
  //
  // THAT PROPERTY IS UNCHANGED AND STILL WORTH ASSERTING. What changed is that
  // the workspace verbs exist, and their `path` is a different animal: relative
  // by construction, confined to ONE podman volume that holds nothing but a
  // session's own work, checked in JS and then re-resolved inside the container
  // where a symlink cannot lie about where it lands (src/core/files.js).
  //
  // So the rule is narrowed rather than dropped. A path may exist only on the
  // verbs whose whole subject is the workspace, and `start` — the one the
  // original note was about — still takes none.
  //
  // MATCHED ON WORDS, NOT SUBSTRINGS, and that is a correction rather than a
  // relaxation. The old test was `/path|dir|cwd|file/i`, which flags `profile`
  // — for the "file" inside it, and for nothing else. A substring test that
  // fires on an unrelated word is a test people learn to argue with, which is
  // worse than one that is slightly narrower.
  //
  // `profile` is allowed on its own merits, and they are not the same merits as
  // the workspace paths': it never becomes a path the CALLER chose. It is a
  // bounded name, in one fixed directory on the host, with no dot in its
  // charset so `..` cannot be spelled — and the words it selects were put there
  // by somebody with a shell on that box. See src/core/profiles.js.
  const words = (/** @type {string} */ key) =>
    key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const PATHY = new Set(['path', 'dir', 'directory', 'cwd', 'file', 'filename', 'folder']);
  const WORKSPACE = new Set(['files', 'readfile', 'writefile', 'copyfile', 'deletefile']);
  for (const [verb, spec] of Object.entries(VERBS)) {
    for (const key of Object.keys(spec.params)) {
      if (WORKSPACE.has(verb) && (key === 'path' || key === 'to')) continue;
      assert.ok(!words(key).some((w) => PATHY.has(w)), `${verb} exposes a path-shaped parameter "${key}"`);
    }
  }
  // The original case, named so it cannot come back by accident.
  for (const key of Object.keys(VERBS.start.params)) {
    assert.ok(!words(key).some((w) => w === 'path' || w === 'dir' || w === 'cwd'),
      `start exposes "${key}" — a session's workdir is not the caller's to choose`);
  }
  // And a workspace path is never optional about being relative: every one of
  // them is declared `text`, so cleanText bounds it before anything resolves it.
  for (const verb of WORKSPACE) {
    for (const key of ['path', 'to']) {
      const spec = VERBS[verb].params[key];
      if (spec) assert.equal(spec.type, 'text', `${verb}.${key} should be text so it is bounded and cleaned`);
    }
  }
});

test('only state-changing verbs are marked mutating', () => {
  assert.deepEqual(
    Object.keys(VERBS).filter(isMutating).sort(),
    // answer sends a keystroke into a live session: as mutating as it gets.
    // update/upgrade/reboot change the box itself, which is as mutating as a
    // verb gets — a reboot ends every session on it.
    // connect/link/unlink write a credential to disk on that box, which is
    // state-changing by any reading — and being mutating is what gets their
    // idempotency key honoured, so a retried paste cannot start two logins.
    // restore and purge both change what exists on the box, and being mutating
    // is what gets their idempotency key honoured — a retried purge must not
    // report "no session named that" for work it deleted a moment ago.
    // renew writes the renewal material to disk, and the idempotency key
    // matters more here than anywhere: GitHub ROTATES a refresh token on every
    // exchange, so a deposit applied twice from one retry is a way to store
    // material that has already been spent.
    // writefile/copyfile/deletefile change what is in a session's workspace,
    // which is state by any reading — and being mutating is what gets their
    // idempotency key honoured, so a retried write cannot half-apply and a
    // retried delete does not report "no such file" for what it just removed.
    // channel writes a file in the state directory that decides what the next
    // update is allowed to be. Asking with no `to` reads — but a verb is
    // mutating or it is not, and the idempotency key is what stops a retried
    // change being applied twice against a box that has moved on since.
    // labels writes a file in the state directory that decides what `tag`
    // matches on this box, which is what the scheduler filters on — as
    // state-changing as anything here, and the idempotency key is what stops a
    // retried add being applied against a box that has moved on since.
    // sandbox is channel's sibling in every way, including this one: it writes
    // a file in the state directory that decides which image the next session
    // runs in, and it changes what `tag: browser` finds, because the browser
    // label is derived from it.
    // provision starts a machine and spends somebody's Actions minutes, and
    // the idempotency key is what stops a retried request paying for a second
    // one — the reply comes back long before the runner does, so a caller that
    // retries on a slow answer is exactly the case.
    // vmctl reboots, resizes or removes a machine, and the idempotency key is
    // what stops a retried stop reporting "not found" for one it just removed.
    // xoact deletes, stops and resizes VMs on a pool; a retried delete must
    // not come back as "no such VM" for the one it just removed.
    // forgetperson bins a removed person's sessions and deletes their
    // sign-ins; a retry must not report nothing done for what it just did.
    // enginesignin starts and ends a sign-in on the box and writes how it
    // ended; its `status` reads, and a verb is mutating or it is not. The key
    // is what stops a retried start beginning a second attempt.
    // send types words into a session's prompt, and the idempotency key is
    // the whole of why a retry is safe: the box answers a repeated id from
    // its replay cache and does not type the message twice.
    // endrunner cancels a runner's run; a retry must not come back as "the run
    // had already ended" for the one it just cancelled.
    // boxengines is sandbox's sibling: it writes which engines the next
    // session on the box may run, and with no params it reads.
    // relocate moves the box to another address; a retry must not answer
    // "already there" for the move it just made.
    // forgetfleet writes down that the box's fleet was deleted; a retry must
    // not answer "already forgotten" for what it just did.
    // files/readfile are reads and are deliberately absent.
    // egressallow changes what a box's proxies let through; a retry must not
    // answer "already allowed" for the change it just made.
    // lasting makes or removes a VM; a retry must not make a second one.
    // egresslan the same, for the machine's own network.
    ['answer', 'boxengines', 'channel', 'connect', 'copyfile', 'deletefile', 'egressallow', 'egresslan', 'endrunner', 'enginesignin', 'exchange', 'forget', 'forgetfleet', 'forgetperson', 'labels', 'lasting', 'link', 'pinadmin', 'provision', 'purge', 'reboot', 'relocate', 'renew', 'restore', 'resume', 'sandbox', 'send', 'setuptoken', 'start', 'stop', 'unlink', 'update', 'upgrade', 'vmctl', 'writefile', 'xoact', 'xosetup'],
  );
  for (const readOnly of ['list', 'status', 'peek', 'health', 'files', 'readfile']) {
    assert.equal(isMutating(readOnly), false, `${readOnly} must not be mutating`);
  }
});

// --- envelope ---------------------------------------------------------------

test('a well-formed intent validates and is returned normalised', () => {
  const r = validateIntent(intent({ verb: 'resume', params: { name: 'bigjob', choice: 'summary' }, actor: 'telegram:12345' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.intent.params, { name: 'bigjob', choice: 'summary' });
  assert.equal(r.intent.actor, 'telegram:12345');
});

test('a version outside the accepted range is refused, not guessed at', () => {
  // Every value here must be OUTSIDE [PROTOCOL_MIN, PROTOCOL_VERSION] — negotiation
  // widened the check from a point to a range, so a version one back is now
  // ACCEPTED (see the negotiation test below) and only a version below the floor
  // or above the ceiling is refused. Derived from the constants so a bump to
  // either end cannot quietly turn a rejected value into an accepted one.
  for (const v of [PROTOCOL_MIN - 1, PROTOCOL_VERSION + 1, String(PROTOCOL_VERSION), null, undefined]) {
    const r = validateIntent(intent({ v }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'unsupported_version');
  }
});

test('a version inside the accepted range is honoured, and kept', () => {
  // The negotiation itself: an envelope one version back is understood, because a
  // bump only ever adds (see PROTOCOL_MIN), and it is returned STAMPED WITH THE
  // VERSION IT ARRIVED IN rather than relabelled to today's number.
  for (let v = PROTOCOL_MIN; v <= PROTOCOL_VERSION; v++) {
    const r = validateIntent(intent({ v, verb: 'list', params: {} }));
    assert.equal(r.ok, true, `v${v} is inside the range and must be accepted`);
    assert.equal(r.intent.v, v, `v${v} is preserved, not relabelled`);
  }
});

// --- the rescue envelope ----------------------------------------------------
//
// Finding D2 (#323): a host on the wrong protocol refuses every command before
// reading the verb, INCLUDING the one that repairs it, so a drifted box could
// only be fixed by somebody walking to it. These pin the way out and, more
// importantly, pin how narrow it is — an escape hatch that widens is a second
// protocol.

test('a rescue update is accepted whatever version it claims', () => {
  // The point of the whole exercise. `update` has taken one parameter since it
  // shipped and means the same thing at every version, so the number on the
  // envelope has nothing to disagree about and is not consulted.
  for (const v of [1, 2, PROTOCOL_VERSION, PROTOCOL_VERSION + 1, 99]) {
    const r = validateIntent(intent({ v, verb: 'update', params: { restart: 'yes' } }));
    assert.equal(r.ok, true, `v=${v} should have been rescued`);
  }
  // And with no params at all, which is the pull-without-restart shape.
  assert.equal(validateIntent(intent({ v: 1, verb: 'update', params: {} })).ok, true);
  assert.equal(validateIntent(intent({ v: 1, verb: 'update', params: undefined })).ok, true);
});

test('the rescue is an exemption from the version and from nothing else', () => {
  // Everything after the version check still runs. A rescue envelope is not a
  // way to smuggle a malformed intent past a validator — it is one field being
  // ignored, on one shape, for one reason.
  const bad = [
    { v: 1, verb: 'update', params: { restart: 'maybe' } },
    { v: 1, verb: 'update', params: { restart: 'yes' }, id: 'short' },
    { v: 1, verb: 'update', params: { restart: 'yes' }, issuedAt: 'now' },
    { v: 1, verb: 'update', params: { restart: 'yes' }, kind: 'reply' },
    { v: 1, verb: 'update', params: { restart: 'yes' }, actor: 'no spaces allowed' },
  ];
  for (const patch of bad) {
    const r = validateIntent(intent(patch));
    assert.equal(r.ok, false, `${JSON.stringify(patch)} should still be refused`);
    assert.notEqual(r.code, 'unsupported_version', 'refused for the real reason, not the version');
  }
});

test('no other verb gets the exemption', () => {
  // `update` is the escape hatch because it is the verb that ENDS the drift.
  // Every other verb aimed at a box on the wrong version is a command whose
  // meaning the two sides have not agreed on, which is what the version check
  // is for.
  // BELOW THE FLOOR, so the version is genuinely out of range (one version back
  // is now negotiated, not refused). Only the frozen rescue `update` is exempt
  // there; every other verb is refused on the number, as the check intends.
  for (const verb of ['upgrade', 'reboot', 'start', 'stop', 'list', 'connect']) {
    const r = validateIntent(intent({ v: PROTOCOL_MIN - 1, verb, params: {} }));
    assert.equal(r.ok, false, `${verb} should not be rescued`);
    assert.equal(r.code, 'unsupported_version', verb);
  }
});

test('a parameter outside the frozen list is not a rescue envelope', () => {
  // THE FREEZE IS A RULE, NOT A COMMENT. `update` may gain a parameter one day;
  // a rescue `update` may not, because the guarantee is that this envelope is
  // understood by a host built at any version, and a host built five versions
  // ago has never heard of the new one. So an unknown param drops the envelope
  // back through the version check rather than travelling on a number the
  // recipient cannot interpret.
  // BELOW THE FLOOR, where the exemption is the only way through: an `update`
  // carrying anything beyond `restart` is not the frozen shape, so it drops back
  // through the version check and is refused there rather than travelling on a
  // number the recipient cannot interpret.
  const r = validateIntent(intent({ v: PROTOCOL_MIN - 1, verb: 'update', params: { restart: 'yes', force: 'yes' } }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unsupported_version');
  // At the current version the same envelope is refused too, by the ordinary
  // rule — which is what makes the pair above a narrowing and not a hole.
  const now = validateIntent(intent({ v: PROTOCOL_VERSION, verb: 'update', params: { restart: 'yes', force: 'yes' } }));
  assert.equal(now.ok, false);
  assert.equal(now.code, 'bad_params');
});

test('the coordinator speaks each in-range host its own version, for EVERY verb', () => {
  // The heart of negotiation, and what makes a bump strand no host: a box one
  // version back is not drifted — it is spoken its own version for everything,
  // the way a new VERB already lit up per host, now a whole version does. This is
  // the line that used to say "for that ONE verb": under negotiation it is all of
  // them, and the degraded window is gone.
  for (const verb of ['upgrade', 'reboot', 'list', 'update', 'stop']) {
    const built = buildIntent({
      id: 'idem-0000001',
      verb,
      params: verb === 'stop' ? { name: 'x' } : {},
      speaks: PROTOCOL_VERSION - 1,
    });
    assert.equal(built.v, PROTOCOL_VERSION - 1, `${verb} goes out in the host's own version`);
  }
});

test('ahead gets the max; below the floor only the rescue update, in its own version', () => {
  // AHEAD does not need pulling — the coordinator is the thing that is behind, so
  // speak our own max and never a downgrade.
  const ahead = buildIntent({ id: 'idem-0000001', verb: 'list', params: {}, speaks: PROTOCOL_VERSION + 1 });
  assert.equal(ahead.v, PROTOCOL_VERSION, 'a host ahead is spoken the coordinator max, not downgraded');

  // BELOW THE FLOOR is the one place the old rule still holds: only the frozen
  // rescue `update` may travel on a number this coordinator cannot otherwise
  // vouch for, and it goes in that box's own version so the repair reaches a box
  // running code from before any of this. Every other verb is built at the floor
  // — which that box will refuse until it updates — rather than counterfeited
  // into its version.
  const rescue = buildIntent({ id: 'idem-0000001', verb: 'update', params: { restart: 'yes' }, speaks: PROTOCOL_MIN - 1 });
  assert.equal(rescue.v, PROTOCOL_MIN - 1, 'the rescue update reaches a below-floor box in its own version');
  assert.equal(rescue.verb, 'update');
  const other = buildIntent({ id: 'idem-0000001', verb: 'list', params: {}, speaks: PROTOCOL_MIN - 1 });
  assert.equal(other.v, PROTOCOL_MIN, 'no other verb is counterfeited below the floor');

  // A non-integer `speaks` is unknown; assume the max rather than a downgrade.
  for (const speaks of [null, undefined, 'two', 2.5, NaN]) {
    const built = buildIntent({ id: 'idem-0000001', verb: 'update', params: {}, speaks });
    assert.equal(built.v, PROTOCOL_VERSION, `speaks=${String(speaks)} is not a version`);
  }
});

test('a param newer than the version spoken is omitted, keeping the verb', () => {
  // `profile` arrived in v3 (since: 3). Speaking v2 to an older host, the
  // coordinator drops it and the host still runs `start` — without the new
  // capability, not refused wholesale. Speaking v3, it is carried.
  const old = buildIntent({ id: 'idem-0000001', verb: 'start', params: { profile: 'ci' }, speaks: 2 });
  assert.equal(old.v, 2);
  assert.equal(old.params.profile, undefined, 'a v3 param is not sent to a v2 host');
  const now = buildIntent({ id: 'idem-0000001', verb: 'start', params: { profile: 'ci' }, speaks: PROTOCOL_VERSION });
  assert.equal(now.params.profile, 'ci', 'and it is carried to a host that speaks its version');
});

test('an unknown verb is refused', () => {
  for (const verb of ['exec', 'shell', 'login', 'code', '', 'LIST', '__proto__', 'constructor']) {
    const r = validateIntent(intent({ verb }));
    assert.equal(r.ok, false, `verb ${JSON.stringify(verb)} should be refused`);
    assert.equal(r.code, 'unknown_verb');
  }
});

test('a prototype-polluting verb cannot borrow Object.prototype', () => {
  // hasOwnProperty rather than `verb in VERBS` — "toString" is on every object.
  const r = validateIntent(intent({ verb: 'toString' }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unknown_verb');
});

test('an idempotency key is mandatory and bounded', () => {
  for (const id of [undefined, '', 'short', 'x'.repeat(129), 'has space', 'semi;colon', 42]) {
    const r = validateIntent(intent({ id }));
    assert.equal(r.ok, false, `id ${JSON.stringify(id)} should be refused`);
  }
  assert.equal(validateIntent(intent({ id: 'a'.repeat(128) })).ok, true);
});

test('non-intent envelopes are refused', () => {
  for (const raw of [null, undefined, 'a string', 42, [], intent({ kind: 'reply' }), intent({ kind: undefined })]) {
    assert.equal(validateIntent(raw).ok, false, `${JSON.stringify(raw)} should be refused`);
  }
});

test('issuedAt outside the skew window is stale', () => {
  const now = 1_755_000_000_000;
  const fresh = validateIntent(intent({ issuedAt: now - 1000 }), { now, maxSkewMs: 30_000 });
  assert.equal(fresh.ok, true);

  for (const at of [now - 60_000, now + 60_000]) {
    const r = validateIntent(intent({ issuedAt: at }), { now, maxSkewMs: 30_000 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'stale');
  }
});

test('skew is not checked when the caller does not ask for it', () => {
  assert.equal(validateIntent(intent({ issuedAt: 1 })).ok, true);
});

// --- parameters -------------------------------------------------------------

test('an unknown parameter is refused rather than ignored', () => {
  // Silently dropping it is a coordinator and a host that disagree about what
  // the command means, which is exactly what a fixed verb set is for.
  const r = validateIntent(intent({ verb: 'stop', params: { name: 'bigjob', force: true } }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bad_params');
  assert.match(r.error, /takes no parameter "force"/);
});

test('a required parameter cannot be omitted', () => {
  for (const verb of ['resume', 'stop', 'forget', 'peek']) {
    const r = validateIntent(intent({ verb, params: {} }));
    assert.equal(r.ok, false, `${verb} should require a name`);
    assert.match(r.error, /requires "name"/);
  }
});

test('an optional parameter may be omitted', () => {
  assert.equal(validateIntent(intent({ verb: 'status', params: {} })).ok, true);
  assert.equal(validateIntent(intent({ verb: 'start', params: {} })).ok, true);
  assert.equal(validateIntent(intent({ verb: 'list' })).ok, true, 'params may be absent entirely');
});

test('start --secret is a NAME, not a value, and refuses a name it could not resolve', () => {
  // trust.md step 2: the coordinator names a secret the host holds; the value
  // never crosses this protocol. The type is the guarantee — a `name` cannot
  // carry a token the way a `secret`-typed param (link/connect) deliberately
  // does, which is what keeps a value off the wire and out of the audit ring.
  assert.equal(VERBS.start.params.secret.type, 'name',
    'start.secret must be a reference (name), never a value (secret) — see docs/trust.md');

  assert.equal(validateIntent(intent({ verb: 'start', params: { secret: 'github-deploy' } })).ok, true);

  // Same charset guard as every other name: no shell shape, no `..`, no leading
  // dash that a command line would read as a flag.
  for (const bad of ['../etc/passwd', 'has space', '$(id)', '--dangerous', 'x'.repeat(41), '']) {
    const r = validateIntent(intent({ verb: 'start', params: { secret: bad } }));
    assert.equal(r.ok, false, `start.secret ${JSON.stringify(bad)} should be refused`);
  }
});

test('the secrets verb lists by name, takes no params, and changes nothing', () => {
  // The sibling of `profiles`, and the argument for it is identical: a reference
  // you can only use by guessing is one nobody uses. It is a READ — a picker
  // asking what a box holds — so it must never be mutating.
  assert.ok(VERBS.secrets, 'secrets verb exists');
  assert.deepEqual(VERBS.secrets.params, {}, 'secrets takes no parameters');
  assert.equal(isMutating('secrets'), false, 'listing what exists changes nothing');
});

test('a session name can never become a shell fragment', () => {
  const hostile = [
    'bad;name',
    'has space',
    '$(whoami)',
    '`id`',
    'a|b',
    'a&&b',
    "quote'd",
    'new\nline',
    '../escape',
    '/absolute',
    'x'.repeat(41),
    '',
  ];
  for (const name of hostile) {
    const r = validateIntent(intent({ verb: 'stop', params: { name } }));
    assert.equal(r.ok, false, `name ${JSON.stringify(name)} should be refused`);
  }
});

// --- agreement with the session manager -------------------------------------

test('every name the protocol accepts, the session manager also accepts', () => {
  // The protocol carries its own charset because it is a wire contract that has
  // to hold whatever the session manager does. What must never happen is the
  // protocol being LOOSER: a name that validates here and is then rejected
  // downstream is an intent that passes every check and fails at the far end.
  for (const name of ['a', 'api', 'api-staging_2', 'cc-1a2b3c', 'X9', 'a'.repeat(40)]) {
    const r = validateIntent(intent({ verb: 'stop', params: { name } }));
    assert.equal(r.ok, true, `protocol should accept ${JSON.stringify(name)}`);
    assert.ok(isValidName(name), `core/names.js should also accept ${JSON.stringify(name)}`);
  }
});

test('the protocol is deliberately STRICTER about the first character', () => {
  // core/names.js is /^[A-Za-z0-9_-]{1,40}$/, which accepts a leading dash — so
  // "--dangerous" is a legal session name as far as the session manager is
  // concerned. That is fine inside it, where names travel as argv entries, and
  // not fine over a wire whose other end re-parses a command LINE: parse() in
  // adapters/commands.js reads any token starting with "--" as a flag, so
  // `/new --dangerous` becomes a permission override with no name at all.
  //
  // So the extra anchor here is not redundancy with core/names.js. It is the
  // thing that closes a gap core/names.js leaves open, and removing it because
  // "the session manager already validates names" would reopen it.
  for (const name of ['--dangerous', '-x', '_leading', '-']) {
    assert.ok(isValidName(name), `core/names.js accepts ${JSON.stringify(name)} — that is the point`);
    const r = validateIntent(intent({ verb: 'start', params: { name } }));
    assert.equal(r.ok, false, `the protocol must refuse ${JSON.stringify(name)}`);
  }
});

test('a session name can never become a command-line FLAG', () => {
  // The subtle one. fleetwright's parser treats any token starting with "--" as a
  // flag, so a session called "--dangerous" would turn `/stop --dangerous` into
  // a flag with no argument — and on /start, into a permission override. The
  // name charset is anchored at the first character precisely to make this
  // impossible by construction rather than by quoting downstream.
  for (const name of ['--dangerous', '--safe', '--yolo', '-x', '--']) {
    const r = validateIntent(intent({ verb: 'start', params: { name } }));
    assert.equal(r.ok, false, `name ${JSON.stringify(name)} should be refused`);
  }
});

test('enum parameters accept only their listed values', () => {
  assert.equal(validateIntent(intent({ verb: 'resume', params: { name: 'a', choice: 'summary' } })).ok, true);
  assert.equal(validateIntent(intent({ verb: 'resume', params: { name: 'a', choice: 'full' } })).ok, true);
  for (const choice of ['1', '2', 'SUMMARY', 'partial', '', 3, null]) {
    const r = validateIntent(intent({ verb: 'resume', params: { name: 'a', choice } }));
    assert.equal(r.ok, false, `choice ${JSON.stringify(choice)} should be refused`);
  }
});

test('"Don\'t ask me again" is not expressible as a resume choice', () => {
  // Option 3 flips a global preference for every future session, interactive
  // ones included. fleetwright refuses to offer it; the protocol cannot name it.
  assert.deepEqual(VERBS.resume.params.choice.values, ['summary', 'full']);
});

test('integer parameters are range-checked', () => {
  assert.equal(validateIntent(intent({ verb: 'peek', params: { name: 'a', lines: 60 } })).ok, true);
  for (const lines of [0, -1, 501, 1.5, '60', NaN, Infinity]) {
    const r = validateIntent(intent({ verb: 'peek', params: { name: 'a', lines } }));
    assert.equal(r.ok, false, `lines ${JSON.stringify(lines)} should be refused`);
  }
});

test('params must be an object, not an array or a string', () => {
  for (const params of ['name=bigjob', ['bigjob'], 42]) {
    const r = validateIntent(intent({ verb: 'stop', params }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'bad_params');
  }
});

test('an actor id is charset-bounded because it is recorded and logged', () => {
  assert.equal(validateIntent(intent({ actor: 'telegram:12345' })).ok, true);
  assert.equal(validateIntent(intent({ actor: 'app:device-7f3a' })).ok, true);
  for (const actor of ['has space', 'x'.repeat(129), '', 42, 'new\nline']) {
    assert.equal(validateIntent(intent({ actor })).ok, false, `actor ${JSON.stringify(actor)} should be refused`);
  }
});

// --- building ---------------------------------------------------------------

test('buildIntent refuses to produce something the host would reject', () => {
  assert.throws(() => buildIntent({ id: 'idem-0000001', verb: 'exec', params: {} }), /malformed intent/);
  assert.throws(() => buildIntent({ id: 'short', verb: 'list' }), /malformed intent/);
  assert.throws(() => buildIntent({ id: 'idem-0000001', verb: 'stop', params: { name: '--yolo' } }), /malformed intent/);
});

test('buildIntent output round-trips through validateIntent', () => {
  const built = buildIntent({
    id: 'idem-0000002',
    verb: 'resume',
    params: { name: 'bigjob', choice: 'full' },
    actor: 'telegram:12345',
    issuedAt: 1_755_000_000_000,
  });
  const r = validateIntent(JSON.parse(JSON.stringify(built)));
  assert.equal(r.ok, true);
  assert.deepEqual(r.intent, built);
});

test('the idempotency key is the callers, not generated per attempt', () => {
  // A key minted inside buildIntent would be a new key on every retry, which
  // makes it decoration: the whole point is that the retry of a `start` carries
  // the key the first attempt did.
  const a = buildIntent({ id: 'idem-0000003', verb: 'stop', params: { name: 'x' }, issuedAt: 1 });
  const b = buildIntent({ id: 'idem-0000003', verb: 'stop', params: { name: 'x' }, issuedAt: 2 });
  assert.equal(a.id, b.id);
});

test('a caller\'s typo is refused, not thrown, and the refusal names the fix', async () => {
  // REPORTED FROM PRODUCTION, and it is the beta tester's 1101.
  //
  //   Error: refusing to send a malformed intent: status takes no parameter "session"
  //     buildIntent → CoordinatorCore.send → Array.map → dispatch → Fleet.fetch
  //
  // `buildIntent` throws, which is right for a programming error inside the
  // coordinator and wrong for the case that actually happens: somebody posting
  // `params: {session: "x"}`. It is called inside `send`, inside a `.map` over
  // the fan-out, so the throw left dispatch synchronously and became a
  // Cloudflare error page. The tester read that as the fleet being down and
  // retried — and the coordinator had told them retrying was reasonable.
  //
  // It was their typo. Retrying could never have worked.
  const { CoordinatorCore } = await import('../src/fleet/coordinator/core.js');
  const core = new CoordinatorCore({ log: { info() {}, warn() {}, error() {} } });

  const reply = await core.dispatch({ verb: 'status', params: { session: 'cc-brave-otter' } });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'bad_params');
  assert.match(reply.text, /status takes no parameter "session"/);

  // AND WHAT IT DOES TAKE. The old message named the mistake and not the fix,
  // so the tester went and read a schema to learn the word is `name` — which
  // they wrote up as the thing that cost them the most.
  assert.match(reply.text, /it takes: name/);

  // Refused BEFORE placement, so a scheduler never decides anything on the
  // strength of a params object that was never valid. With no hosts connected,
  // a well-formed status would have been refused with `no_hosts` instead —
  // which is what proves this check ran first.
  assert.equal((await core.dispatch({ verb: 'status', params: {} })).error.code, 'no_hosts');
});

test('a verb with no parameters says so rather than listing nothing', () => {
  // "list takes no parameter \"nope\" — it takes:" trailing off is worse than
  // no suggestion at all.
  const r = checkParams('list', { nope: 1 });
  assert.equal(r.ok, false);
  assert.match(r.error, /it takes none/);
});

test('checkParams is the same rules validateIntent applies, not a second copy', () => {
  // The whole reason the params check could be factored out is that there is
  // one implementation. Two would be a coordinator that accepts what a host
  // then refuses — the disagreement the fixed verb set exists to prevent.
  for (const params of [{ session: 'x' }, { name: 'has space' }, { name: 'ok', mode: 'sideways' }, { option: 'x' }]) {
    const direct = checkParams('answer', params);
    const viaEnvelope = validateIntent({
      v: PROTOCOL_VERSION, kind: 'intent', id: 'abcd1234', verb: 'answer', params, issuedAt: Date.now(),
    });
    assert.equal(direct.ok, viaEnvelope.ok, `disagreed about ${JSON.stringify(params)}`);
    if (direct.ok === false && viaEnvelope.ok === false) assert.equal(direct.error, viaEnvelope.error);
  }
});
